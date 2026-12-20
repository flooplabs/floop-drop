# floop drop

Airdrops for any Algorand token. Find the holders of a token, filter them, send them tokens.
Wallets that have not opted in are covered: their tokens wait in the ARC-59 asset inbox.

A free community tool by $FLOOP. Not affiliated with qwoop, Pera, Defly, Tinyman or any token.

## What it does

- **Snapshot** the holders of any ASA straight from the chain. Tags creator, reserve, role addresses, the Tinyman pool, the burn address and rekeyed accounts so you can leave them out. Minimum and maximum balance, top N, your own exclusion list, optional credit for liquidity providers. CSV export.
- **Preview** a distribution (same amount each, total split equally, total split by balance) with the exact network cost, asked from the ARC-59 router for every receiver.
- **Send** in atomic groups: plain transfers to opted-in wallets (16 per group), ARC-59 router sends to everyone else (7 per group). Every group is simulated before the wallet is asked to sign.
- **Public record**: every transaction carries an ARC-2 note. The drop page reads the whole drop back from the chain. There is no database.
- **Claim** page for receivers whose wallet has no asset inbox screen.

## What it never does

- It never holds tokens and never sees a key. Transactions are built in the browser and signed in the user's wallet (Pera, Defly, Lute).
- It takes no fee and has no treasury. Network costs go to Algorand.
- Optional rule, off by default: drops to more than 50 wallets burn some $FLOOP from the sender's wallet, straight to the ARC-54 burn app, in the same signed step.

## Standards and deployments used

| | MainNet | TestNet |
|---|---|---|
| ARC-59 asset inbox router | app 2449590623 | app 643020148 |
| ARC-54 burn app | app 1257620981 | app 497806551 |

No contract of its own.

## Build and run

```
npm install
node build.mjs                      # bundles src/ into worker.js
SEND=both TESTNET=1 node test/dev.mjs   # local preview on http://localhost:8787
```

`worker.js` is a single Cloudflare Worker without bindings. Deploy with `npx wrangler deploy` or paste it into the dashboard editor. Settings are listed at the top of `src/server.js`.

## Tests

```
node test/test.mjs      # offline: logic and worker switches
node test/sim.mjs       # live, read-only: real groups through MainNet simulate (nothing signed or sent)
node test/claim.mjs     # live, read-only: claim of a real inbox, simulated
node test/browser.mjs   # page in a browser (needs Playwright and the dev server)
node test/e2e.mjs       # whole send flow in a browser with a stand-in wallet (dev server with SEND=mainnet)
```

## License

MIT. Meme token. No intrinsic value. Not financial advice. DYOR.
