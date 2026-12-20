// Live check against MainNet, read-only: builds real drop groups and runs them through the node's simulate endpoint.
// Nothing is signed, nothing is sent, no key is involved. Needs NODE_USE_ENV_PROXY=1 in a sandbox with a proxy.
//   node test/sim.mjs [assetId]
import * as C from "../src/chain.js";
import { networkCost, newDropId, readReceipt } from "../src/core.js";
const { algosdk } = C;
const net = C.NETS.mainnet, algod = C.algodClient(net);
const ASSET = Number(process.argv[2] || 31566704); // USDC: every kind of receiver exists for it
let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

// a sender that really holds the asset and some ALGO (only its address is used)
const big = await C.getJson(`${net.idx}/v2/assets/${ASSET}/balances?currency-greater-than=50000000000&limit=40`);
let sender = null;
for (const b of big.balances) {
  const w = await C.loadWallet(net, b.address);
  if (w.algo - w.min > 20_000_000n && !w.rekeyed) { sender = b.address; break; }
}
ok(!!sender, "found a sender wallet " + sender);

const opted = big.balances.map((b) => b.address).filter((a) => a !== sender).slice(0, 3);
const fresh = Array.from({ length: 9 }, () => algosdk.generateAccount().addr.toString());
const receivers = [...opted, ...fresh];

const { infos, routerOptedIn } = await C.sendInfo(net, algod, ASSET, receivers);
ok(infos.size === receivers.length, `router answered for ${infos.size} receivers, routerOptedIn=${routerOptedIn}`);
ok(opted.every((a) => infos.get(a).optedIn), "opted-in wallets are seen as opted in");
ok(fresh.every((a) => !infos.get(a).optedIn && !infos.get(a).inbox && infos.get(a).mbr > 200000), "new wallets need an inbox: " + JSON.stringify(infos.get(fresh[0])));
console.log("cost", networkCost([...infos.values()], routerOptedIn));

const sp = await algod.getTransactionParams().do();
const id = newDropId();
const row = (a) => ({ address: a, amount: 1n });

// 1) direct group
let g = C.groupUp(C.directGroup(sender, sp, ASSET, opted.map(row), id));
let s = await C.simulate(algod, g);
ok(s.ok, "direct group simulates" + (s.ok ? "" : ": " + s.error));

// 2) inbox group with 7 brand-new receivers (inbox creation for each)
const seven = fresh.slice(0, 7);
g = C.groupUp(C.inboxGroup(net, sender, sp, ASSET, seven.map(row), infos, id));
ok(g.length === 15, "inbox group has 15 transactions");
s = await C.simulate(algod, g);
ok(s.ok, "inbox group (7 new inboxes) simulates with declared resources only" + (s.ok ? "" : ": " + s.error));
if (s.ok) {
  // the router call returns the address that got the asset
  const ret = s.results[2].txnResult.logs.at(-1);
  const inbox = algosdk.encodeAddress(ret.slice(4));
  ok(inbox !== seven[0], "asset went to an inbox, not the wallet: " + inbox);
  const fees = C.feesOf(g), mbr = seven.reduce((x, a) => x + infos.get(a).mbr, 0);
  console.log(`     7 inbox sends: fees ${fees / 1e6} ALGO + minimum balances ${mbr / 1e6} ALGO = ${(fees + mbr) / 1e6} ALGO`);
}

// 3) underpaying the fee must fail (so the fee maths above is not just generous)
const low = C.inboxGroup(net, sender, sp, ASSET, [row(fresh[7])], infos, id);
low[2].fee = 1000n;
s = await C.simulate(algod, C.groupUp(low));
ok(!s.ok, "a router call with too little fee is rejected");

// 4) one mixed case: receiver from the opted-in list through the router still works (router forwards directly)
const mixInfos = new Map([[opted[0], { ...infos.get(opted[0]), mbr: 0 }]]);
s = await C.simulate(algod, C.groupUp(C.inboxGroup(net, sender, sp, ASSET, [row(opted[0])], mixInfos, id)));
ok(s.ok, "router forwards directly when the receiver opted in meanwhile" + (s.ok ? "" : ": " + s.error));

// 5) manifest
s = await C.simulate(algod, [C.manifestTxn(sender, sp, id, { v: 1, asset: ASSET, n: 12 })]);
ok(s.ok, "manifest transaction simulates");

// 6) burn path (ARC-54) with the same asset standing in for FLOOP
const bt = await C.burnTxns(net, algod, sender, sp, ASSET, 1n, id);
s = await C.simulate(algod, C.groupUp(bt));
ok(s.ok, `burn group simulates (${bt.length} txns, burn app ${bt.length === 1 ? "already" : "not yet"} opted in)` + (s.ok ? "" : ": " + s.error));

// 6b) burn path for FLOOP itself: the burn app is not opted in yet, so the opt-in call must be part of the group
const FLOOP = 3810642789;
const bf = await C.burnTxns(net, algod, sender, sp, FLOOP, 0n, id);
ok(bf.length === 3, "FLOOP burn needs the one-time opt-in of the burn app (3 txns)");
s = await C.simulate(algod, C.groupUp(bf.slice(0, 2)));
ok(s.ok, "burn app opt-in for FLOOP simulates" + (s.ok ? "" : ": " + s.error));

// 7) router opt-in for an asset the router does not hold yet (FLOOP while it is on the curve)
const ri = await C.sendInfo(net, algod, FLOOP, [fresh[0]]);
console.log("     FLOOP router info", ri.routerOptedIn, JSON.stringify(ri.infos.get(fresh[0])));
if (!ri.routerOptedIn) { s = await C.simulate(algod, C.groupUp(C.routerOptInTxns(net, sender, sp, FLOOP, id))); ok(s.ok, "router opt-in for FLOOP simulates" + (s.ok ? "" : ": " + s.error)); }

// 8) pools and snapshot
ok(C.tinymanPool(net, 31566704) === "2PIFZW53RHCSFSYMCFUBW4XOCXOMB7XOYQSQ6KGT3KVGJTL4HM6COZRNMM", "Tinyman pool address for USDC/ALGO is derived correctly");
const pool = await C.loadPool(net, 31566704);
ok(pool && pool.algo > 0n, "USDC pool reserves load, ALGO per USDC = " + C.poolPrice(pool, 6));
const snap = await C.loadSnapshot(net, FLOOP);
ok(snap.source === "qwoop" && snap.holders.length > 5, `FLOOP snapshot from the qwoop curve: ${snap.holders.length} holders`);
console.log("     facts", C.safetyFacts(snap).facts.map((f) => (f.bad ? "! " : "") + f.text));

// 9) claim group for a wallet with a real inbox, if we can find one quickly
console.log(fail ? `\n${fail} FAILED` : "\nall live checks passed");
process.exit(fail ? 1 : 0);
