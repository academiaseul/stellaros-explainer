/**
 * Static, fully client-side build of the Explainer for hosting on Vercel (or any static host).
 *   npm run build:static -w @stellaros/explain-web   → apps/explain-web/static-dist/
 */
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';

const OUT = 'static-dist';
mkdirSync(OUT, { recursive: true });

await build({
  entryPoints: ['src/client.ts'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  inject: ['src/buffer-shim.ts'],
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' },
  outfile: `${OUT}/app.js`,
  logLevel: 'warning',
});
const js = readFileSync(`${OUT}/app.js`);
const sri = `sha384-${createHash('sha384').update(js).digest('base64')}`;

// A deterministic example: a testnet USDC payment from a 2-signer setup, valid until 2030.
const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const example = new TransactionBuilder(new Account(kp(1).publicKey(), '1000'), { fee: '1000', networkPassphrase: Networks.TESTNET, memo: Memo.text('INV-2026-0042') })
  .addOperation(Operation.payment({ destination: kp(8).publicKey(), asset: new Asset('USDC', kp(4).publicKey()), amount: '2500' }))
  .setTimebounds(0, 1_893_456_000) // 2030-01-01
  .build()
  .toXDR();

let html = readFileSync('public/index.html', 'utf8');
html = html
  .replace('<script src="/app.js" defer></script>', `<script src="/app.js" integrity="${sri}" crossorigin="anonymous" defer></script>`)
  .replace('Nothing is signed, submitted or stored. No wallet connection.', 'Decoded entirely in your browser. Nothing is sent anywhere, signed or stored.')
  .replace(
    '<p id="error" class="error" role="alert" hidden></p>',
    `<p class="hint" style="margin:10px 0 0">No transaction handy? <a href="#" id="example" data-xdr="${example}">Try an example</a> (a USDC payment between made-up accounts).</p>\n    <p id="error" class="error" role="alert" hidden></p>`,
  );
if (!html.includes(sri) || !html.includes('id="example"')) throw new Error('index.html template changed; update build-static.ts');
writeFileSync(`${OUT}/index.html`, html);

const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
writeFileSync(
  `${OUT}/vercel.json`,
  JSON.stringify(
    {
      cleanUrls: true,
      headers: [
        {
          source: '/(.*)',
          headers: [
            { key: 'Content-Security-Policy', value: csp },
            { key: 'X-Content-Type-Options', value: 'nosniff' },
            { key: 'Referrer-Policy', value: 'no-referrer' },
            { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), usb=(), hid=()' },
            { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          ],
        },
      ],
    },
    null,
    2,
  ),
);
writeFileSync(`${OUT}/build.json`, JSON.stringify({ sri, sha256: createHash('sha256').update(js).digest('hex'), bytes: js.length }, null, 2));
console.log(`static explainer built in ${OUT}/ (${(js.length / 1024).toFixed(0)} KiB, ${sri})`);
