/** Preview the static build locally with the same headers vercel.json declares. */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('./static-dist', import.meta.url));
const cfg = JSON.parse(readFileSync(`${DIR}/vercel.json`, 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] };
const headers = Object.fromEntries(cfg.headers[0]!.headers.map((h) => [h.key, h.value]));
const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' };

createServer((req, res) => {
  let path = new URL(req.url ?? '/', 'http://x').pathname;
  if (path === '/') path = '/index.html';
  const file = `${DIR}${path}`;
  if (path.includes('..') || !existsSync(file) || path === '/vercel.json') return void res.writeHead(404).end('not found');
  res.writeHead(200, { ...headers, 'Content-Type': types[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
}).listen(8790, '127.0.0.1', () => console.log('static explainer preview on http://127.0.0.1:8790'));
