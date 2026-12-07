/**
 * explain-web — the public "paste a transaction → explain" tool.
 *
 * Hard rules:
 * - No login, no wallet connection, no keys, no signing, no submission. It never follows a
 *   SEP-7 callback URL and never contacts the Stellar network.
 * - Pasted data is processed in memory and not stored or logged.
 * - Strict CSP: only our own script and styles; no third-party code, no cookies.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { explain, explanationHash, ExplainError, type NetworkName } from '@stellaros/explainer';
import { RateLimiter } from './rate-limit.js';
import { parseInput, InputError } from './input.js';

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '127.0.0.1';
const MAX_BODY_BYTES = 64 * 1024;

const page = readFileSync(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
const script = readFileSync(fileURLToPath(new URL('../public/app.js', import.meta.url)), 'utf8');
const limiter = new RateLimiter({ capacity: 30, refillPerMinute: 30 });

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), hid=()',
  'Cache-Control': 'no-store',
};

function send(res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, ...extra });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}) =>
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), extra);

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new InputError('BODY_TOO_LARGE', `request body exceeds ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/') return send(res, 200, 'text/html; charset=utf-8', page);
  if (req.method === 'GET' && url.pathname === '/app.js') return send(res, 200, 'text/javascript; charset=utf-8', script);
  if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true });

  if (url.pathname === '/api/explain') {
    if (req.method !== 'POST') return json(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'use POST' } }, { Allow: 'POST' });
    const client = req.socket.remoteAddress ?? 'unknown';
    if (!limiter.take(client)) return json(res, 429, { error: { code: 'RATE_LIMITED', message: 'too many requests; try again in a minute' } }, { 'Retry-After': '60' });
    try {
      const body = await readBody(req);
      const { xdr, network } = parseInput(body);
      const explanation = explain({ xdr, network: network as NetworkName });
      return json(res, 200, { explanation, explanationHash: explanationHash(explanation) });
    } catch (e) {
      if (e instanceof InputError) return json(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { error: { code: e.code, message: e.message } });
      if (e instanceof ExplainError) return json(res, 422, { error: { code: e.code, message: e.message } });
      // Never echo internals or the pasted payload.
      return json(res, 500, { error: { code: 'INTERNAL', message: 'could not explain this input' } });
    }
  }
  return json(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  createServer((req, res) => {
    handle(req, res).catch(() => json(res, 500, { error: { code: 'INTERNAL', message: 'unexpected error' } }));
  }).listen(PORT, HOST, () => {
    console.log(`explain-web listening on http://${HOST}:${PORT} (local only; nothing is stored)`);
  });
}
