// Live, read-only: finds a wallet that really has something in its ARC-59 inbox and simulates the claim group for it.
import * as C from "../src/chain.js";
const { algosdk } = C;
const net = C.NETS.mainnet, algod = C.algodClient(net);
const boxes = await C.getJson(`${net.idx}/v2/applications/${net.router}/boxes?limit=400`);
let done = false, tried = 0;
for (const b of boxes.boxes) {
  const raw = Uint8Array.from(atob(b.name), (c) => c.charCodeAt(0));
  if (raw.length !== 32 || raw.every((x) => x === 0)) continue;
  const who = algosdk.encodeAddress(raw);
  const ib = await C.loadInbox(net, algod, who); tried++;
  if (!ib.inbox || !ib.assets.length) continue;
  const w = await C.loadWallet(net, who);
  const asset = ib.assets[0].id, optedIn = w.assets.some((a) => a.id === asset);
  if (w.rekeyed || w.algo - w.min < 200000n) continue;
  const sp = await algod.getTransactionParams().do();
  const s = await C.simulate(algod, C.claimTxns(net, who, sp, asset, { inbox: ib.inbox, optedIn }));
  console.log(`${s.ok ? "ok  " : "FAIL"} claim of asset ${asset} for ${who.slice(0, 8)}… (opted in: ${optedIn}, inbox ${ib.inbox.slice(0, 8)}…, ${ib.assets.length} assets waiting)${s.ok ? "" : ": " + s.error}`);
  done = true; process.exit(s.ok ? 0 : 1);
}
console.log(`no claimable inbox found among ${tried} wallets`); process.exit(done ? 0 : 2);
