// Build-time download of the Xray binary (ZevCloud recipe, untested).
// Runs as a Dockerfile RUN step during ZevCloud's own image build, where
// build logs are visible. The binary is baked into the image, so the
// container does not need curl/wget at runtime. Source: the existing
// GitHub Release asset on fjssmsyxx-design/eurobase-xray.
// Follows up to 5 redirects (github.com 302s to release-assets).
const https = require('https');
const fs = require('fs');

const URL = 'https://github.com/fjssmsyxx-design/eurobase-xray/releases/download/xray-v26.10.31/xray';
const OUT = './xray';
const MIN_BYTES = 30 * 1024 * 1024;

function fetch(url, hops) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'zevcloud-xray-build' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        if (hops <= 0) return reject(new Error('too many redirects'));
        res.resume();
        return resolve(fetch(res.headers.location, hops - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('download failed, HTTP ' + res.statusCode));
      }
      const file = fs.createWriteStream(OUT, { mode: 0o755 });
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', reject);
      res.on('error', reject);
    }).on('error', reject);
  });
}

(async () => {
  if (fs.existsSync(OUT) && fs.statSync(OUT).size >= MIN_BYTES) {
    console.log('xray already present, skipping download');
    return;
  }
  console.log('downloading xray from release...');
  await fetch(URL, 5);
  const size = fs.statSync(OUT).size;
  console.log('downloaded xray, bytes=' + size);
  if (size < MIN_BYTES) throw new Error('downloaded xray too small: ' + size + ' bytes');
  fs.chmodSync(OUT, 0o755);
  console.log('xray ready');
})().catch((e) => { console.error(e); process.exit(1); });
