# StellarOS Explainer

**Read exactly what a Stellar transaction does before you sign it.**

Paste a transaction (its XDR) or a `web+stellar:tx` link. The Explainer turns it into plain sentences: who pays whom, how much of which asset, which signer changes it makes, which threshold each part needs, and what could go wrong. Anything it cannot fully explain is marked, so you know not to sign blind.

The website version runs entirely in your browser. There is no login and no wallet connection. It never signs, submits or stores anything, and it sends your transaction nowhere.

> **Independent project.** StellarOS is not affiliated with, sponsored or endorsed by the Stellar Development Foundation. Stellar is a trademark of the Stellar Development Foundation.

## Why

On Stellar, a wallet asks you to approve a transaction it shows as a block of encoded data. People approve what they cannot read, and a payment cannot be undone. The Explainer works from the exact bytes that will be signed. It never paraphrases an intent, so what you read is what you sign.

## What it explains

On the website, from the transaction alone:

- **Payments** in XLM and issued assets, including path payments with conversions, with exact decimal amounts and the full asset code and issuer.
- **Account changes:** signers added, removed or reweighted, thresholds, master key weight and flags. Account merges are flagged as dangerous.
- **Fee bumps, time bounds, sequence numbers and memos.**
- **Claimable balances.** Balances with time conditions are marked as only partly explained.
- **Calls to the Stellar Asset Contract for XLM:** transfers, approvals and admin functions. Approvals are flagged as dangerous.
- **Which threshold each part needs** (low, medium or high), for every account whose authority the transaction uses.

The library (`packages/explainer`) does more when a program passes it account details it has looked up on the network:

- the signature weight each account needs and the weight already signed;
- a warning when a payment to an exchange that requires a memo (SEP-29) has none, or when the destination does not exist or has no trustline for the asset;
- Stellar Asset Contract calls for issued assets such as USDC.

The website has no network access, so it shows none of these.

The output is regression-tested against a **golden corpus** of 13 transactions in `packages/explainer/corpus/`. Any change in an explanation fails the tests until it is reviewed.

## Try it

- Live: https://stellaros.org (going live in December 2026)
- Locally (Node 22):

```bash
npm ci
npm run build     # the static site, in apps/explain-web/static-dist/
npm run preview   # serves it at http://127.0.0.1:8790 with the same security headers
```

There is also a small Node server version: `npm start`, then open http://127.0.0.1:8787. In that version your transaction is sent to that local server to be decoded. It has an `/api/explain` endpoint, limited to 30 requests a minute per address.

## How it is built

| Folder | What it is |
| --- | --- |
| `packages/explainer` | The decoder: XDR in, a structured explanation out. Pure and offline. Built on `@stellar/stellar-sdk`. |
| `packages/money` | Exact amounts as integers and decimal strings. Floating-point numbers are never used for money. |
| `apps/explain-web` | The web page and the optional Node server. Strict Content Security Policy; every value from a transaction is shown as text, never as HTML. |

Checks: `npm run check` (TypeScript strict type check plus all tests, including property-based tests with fast-check).

## Build Your Bridge hackathon

This project is entered in **Build Your Bridge** (Stellar Chile, Stellar Türkiye and Rise In, 8 to 20 December 2026), in the **Open / Builder Tools** track.

**What existed before 8 December 2026.** Everything in the first commit of this repository: the decoder for classic operations and Stellar Asset Contract calls, the golden corpus, the money library, the web page and the Node server. It was written as part of a larger private project. On 7 December 2026 it was prepared for publication here: the StellarOS name and notices on the page, the root build files and this README.

**What we are building during the hackathon** (every commit after the first one):

- Explanations for escrow contracts built with [Trustless Work](https://docs.trustlesswork.com): what an escrow call funds, releases or disputes, and who can approve it.
- US dollar values for amounts, from the [Reflector](https://reflector.network/docs) on-chain price oracle, shown next to the exact amounts and never instead of them. This will be opt-in: the page will ask a public Stellar server for prices, sending only which assets to price, never your transaction.

**AI assistance.** Most of this code was written by an AI coding assistant (Claude, by Anthropic), directed and reviewed by the team.

## License

[Apache-2.0](LICENSE).
