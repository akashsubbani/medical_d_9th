// Local test server: serves the site and runs the /api functions against an
// in-memory database (or a real one if KV_REST_API_URL is set).
//   node tests/dev_server.js [port]
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');
const { createFakeRedis } = require('./fake_redis');
if (!process.env.KV_REST_API_URL) {
  process.env.KV_REST_API_URL = 'http://fake-redis';
  process.env.KV_REST_API_TOKEN = 'test-token';
  global.fetch = createFakeRedis().fetchImpl;
}
const root = path.join(__dirname, '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const port = Number(process.argv[2]) || 8080;
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const m = url.pathname.match(/^\/api\/(health|patients|doses)$/);
  if (m) { delete require.cache[require.resolve('../api/' + m[1])]; return require('../api/' + m[1])(req, res); }
  let file = path.normalize(path.join(root, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end('not found'); }
  res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
}).listen(port, () => console.log('MediDispense test server on http://localhost:' + port + (process.env.APP_PIN ? ' (PIN on)' : '')));
