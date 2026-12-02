// ZevCloud（zevcloud.net）部署前置层（未实测）。
// 由 Dockerfile 打进镜像，容器启动时 node server.js。
// 零依赖，只用 Node.js 内置 http / net / https / fs / child_process。
// 职责：
//   ① 读 UUID / WSPATH（环境变量优先，其次本地 local.env；缺 UUID 即退出报错）；
//   ② 若本地无 xray，从 Release 附件下载裸二进制（跟随重定向，chmod 755，
//      小于 30MB 即报错退出；正常情况下 Dockerfile 已在构建时下载并打进镜像，
//      此步直接跳过；仓库里不放二进制，避开 GitHub 网页上传 25MB 上限）；
//   ③ 用 config.json.template 生成 config.json（内部端口固定 10000）；
//   ④ 后台拉起 ./xray run -c config.json，输出接到本进程 stdout/stderr
//      （ZevCloud 控制台 Logs 可见）；xray 退出即本进程一并退出，让平台重启并留下日志；
//   ⑤ 当前置 HTTP 层监听 0.0.0.0:$PORT（默认 3000；面板 Settings → Build & Deploy → Port 须一致，平台把同一数字写进 PORT）：
//      GET / 返回 200（覆盖平台健康检查若为 HTTP 检查）；/health 返回 200；
//      $WSPATH 上的 WebSocket Upgrade 按原始请求字节原样转发到本机 Xray
//      （127.0.0.1:10000），由 Xray 自己完成 WS 握手；其他普通 HTTP 返回 404。
// 凭据只用环境变量或本地 local.env（本文件不含任何真实 UUID、路径、主机名）。
'use strict';
const http = require('http');
const net = require('net');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const XRAY_PORT = 10000;
const XRAY_BIN = path.join(__dirname, 'xray');
const CONFIG_PATH = path.join(__dirname, 'config.json');
const TEMPLATE_PATH = path.join(__dirname, 'config.json.template');
const LOCAL_ENV_PATH = path.join(__dirname, 'local.env');
// 默认下载源：本轮询 Eurobase 仓库的 Release 附件（裸二进制，无需 unzip）。
// 部署前须核实该附件存在；可用环境变量 XRAY_URL 覆盖。
const XRAY_URL = process.env.XRAY_URL ||
  'https://github.com/fjssmsyxx-design/eurobase-xray/releases/download/xray-v26.10.31/xray';

// 读本地 local.env（key=value，每行一个；# 开头为注释），只补环境变量里没有的项。
// local.env 由 .gitignore 排除，绝不提交进仓库。
function loadLocalEnv() {
  if (!fs.existsSync(LOCAL_ENV_PATH)) return;
  const lines = fs.readFileSync(LOCAL_ENV_PATH, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (k && !(k in process.env)) process.env[k] = v;
  }
}
loadLocalEnv();

const UUID = process.env.UUID || '';
let WSPATH = process.env.WSPATH || '/ws';
if (!WSPATH.startsWith('/')) WSPATH = '/' + WSPATH;
if (!UUID) {
  console.error('missing UUID: set it in the service environment variables');
  process.exit(1);
}

// 跟随重定向下载（GitHub Release 附件会 302 到对象存储），最多 5 跳。
function download(url, dest) {
  return new Promise((resolve, reject) => {
    const step = (u, hops) => {
      if (hops > 5) return reject(new Error('too many redirects downloading xray'));
      https.get(u, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          step(res.headers.location, hops + 1);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('xray download HTTP ' + res.statusCode + ' from ' + u));
        }
        const out = fs.createWriteStream(dest, { mode: 0o755 });
        res.pipe(out);
        out.on('finish', () => out.close(resolve));
        out.on('error', reject);
        res.on('error', reject);
      }).on('error', reject);
    };
    step(url, 0);
  });
}

async function ensureXray() {
  if (fs.existsSync(XRAY_BIN)) {
    const size = fs.statSync(XRAY_BIN).size;
    if (size > 30 * 1024 * 1024) {
      console.log('xray already present, bytes=' + size + ', skip download');
      return;
    }
    console.log('existing xray too small (' + size + ' bytes), re-downloading');
  }
  console.log('downloading xray from ' + XRAY_URL);
  await download(XRAY_URL, XRAY_BIN);
  const size = fs.statSync(XRAY_BIN).size;
  console.log('xray downloaded, bytes=' + size);
  if (size < 30 * 1024 * 1024) throw new Error('downloaded xray too small: ' + size + ' bytes');
}

function writeConfig() {
  const tpl = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const out = tpl
    .replace('${PORT}', String(XRAY_PORT))
    .replace(/<UUID>/g, UUID)
    .replace(/<WSPATH>/g, WSPATH);
  fs.writeFileSync(CONFIG_PATH, out);
  console.log('config.json written, xray internal port=' + XRAY_PORT + ' wspath=' + WSPATH);
}

function startXray() {
  const child = spawn(XRAY_BIN, ['run', '-c', CONFIG_PATH], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.on('exit', (code, signal) => {
    console.error('xray exited code=' + code + ' signal=' + signal);
    process.exit(1);
  });
  child.on('error', (err) => {
    console.error('failed to spawn xray: ' + err.message);
    process.exit(1);
  });
  return child;
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok\n');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found\n');
});

server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  } catch (e) {
    socket.destroy();
    return;
  }
  if (pathname !== WSPATH) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(XRAY_PORT, '127.0.0.1', () => {
    // 把客户端的 Upgrade 请求按原样（请求行 + 原始请求头 + head）发给 Xray，
    // Xray 自己回 101；此后双向透传字节。
    let raw = req.method + ' ' + req.url + ' HTTP/' + req.httpVersion + '\r\n';
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      raw += req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1] + '\r\n';
    }
    raw += '\r\n';
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

(async () => {
  try {
    await ensureXray();
    writeConfig();
    startXray();
    server.listen(PORT, '0.0.0.0', () => {
      console.log('front listening on 0.0.0.0:' + PORT + ' wspath=' + WSPATH);
    });
  } catch (e) {
    console.error('startup failed: ' + (e && e.message ? e.message : e));
    process.exit(1);
  }
})();
