# ZevCloud 部署镜像（未实测）：Node.js 前置层 + Xray，VLESS+WS+TLS。
# ZevCloud 直接拉 GitHub 仓库，仓库里有 Dockerfile 就直接用它构建（不需要 GHCR）。
# 构建时用 download-xray.js（纯 Node 内置 https）从 Release 附件下载
# xray 二进制并打进镜像（仓库里不放二进制，避开 GitHub 网页上传 25MB 上限）；
# 运行期只读环境变量 UUID / WSPATH / PORT。
# 平台在边缘终结 TLS，容器内只需明文 HTTP/WS：server.js 监听 $PORT（平台在
# Settings → Build & Deploy → Port 里配置，并把同一数字写进 PORT 环境变量；
# 默认 3000），/ 回 200（覆盖平台健康检查），$WSPATH 的 WS Upgrade 透传给本机 Xray。
FROM node:22-alpine
WORKDIR /app
COPY package.json download-xray.js ./
RUN node download-xray.js
COPY server.js config.json.template ./
EXPOSE 3000
CMD ["node", "server.js"]
