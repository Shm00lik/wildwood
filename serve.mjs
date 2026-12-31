// Local preview only (node serve.mjs): file previews cannot load the art from the CDNs.
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {basename, extname} from 'node:path';
const types = {'.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.jpg': 'image/jpeg'};
createServer((q, r) => {
  const name = basename(q.url.split('?')[0]) || 'index.html';
  try { const body = readFileSync(name); r.writeHead(200, {'content-type': types[extname(name)] ?? 'application/octet-stream'}).end(body); }
  catch { r.writeHead(404).end(); }
}).listen(+(process.argv[2] ?? 8765), '127.0.0.1');
