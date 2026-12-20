// floop drop: everything that talks to Algorand. Reads go to a public node (Nodely), writes are built here and signed
// by the user's own wallet. No key ever touches this code. Standards used: ARC-59 (asset inbox router), ARC-54 (burn app), ARC-2 (notes).
import algosdk from "algosdk";
import { MAX_GROUP, MIN_FEE, noteFor, manifestNote, manifestPrefix, readReceipt, isAddress } from "./core.js";

export const NETS = {
  mainnet: {
    key: "mainnet", name: "MainNet", genesisID: "mainnet-v1.0", chainId: 416001,
    algod: "https://mainnet-api.4160.nodely.dev", idx: "https://mainnet-idx.4160.nodely.dev",
    router: 2449590623,   // ARC-59 asset inbox router (canonical deployment)
    burnApp: 1257620981,  // ARC-54 burn app
    tinyman: 1002541853,  // Tinyman v2 validator app
    feeSink: "Y76M3MSY6DKBRHBL7C3NNDXGS5IIMQVQVUAB6MP4XEMMGVF2QWNPL226CA", // only used as the "sender" of read-only simulations
    qwoop: "https://api.qwoop.fun/v1", qwoopCurve: "JDZGAZL644WP7MPSE3377YPFRSHKFTLOZF66KVHBCNFQE7NB4BV4AQCIW4",
    explorer: "https://allo.info",
  },
  testnet: {
    key: "testnet", name: "TestNet", genesisID: "testnet-v1.0", chainId: 416002,
    algod: "https://testnet-api.4160.nodely.dev", idx: "https://testnet-idx.4160.nodely.dev",
    router: 643020148, burnApp: 497806551, tinyman: 148607000,
    feeSink: "A7NMWS3NT3IUDMLVO26ULGXGIIOUQ3ND2TXSER6EBGRZNOBOUIQXHIBGDE",
    qwoop: null, qwoopCurve: null,
    explorer: "https://lora.algokit.io/testnet",
  },
};
export const txUrl = (net, id) => (net.key === "mainnet" ? `${net.explorer}/tx/${id}` : `${net.explorer}/transaction/${id}`);
export const addrUrl = (net, a) => `${net.explorer}/account/${a}`;
export const assetUrl = (net, id) => `${net.explorer}/asset/${id}`;

const ZERO = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ";
const TM_TEMPLATE = "BoAYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgQBbNQA0ADEYEkQxGYEBEkSBAUM=";
const enc = new TextEncoder();
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (u8) => btoa(String.fromCharCode(...u8));
const b64str = (s) => { try { return atob(s); } catch (e) { return ""; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const appAddress = (id) => algosdk.getApplicationAddress(id).toString();
export const algodClient = (net) => new algosdk.Algodv2("", net.algod, "");

const M = {
  info: new algosdk.ABIMethod({ name: "arc59_getSendAssetInfo", args: [{ type: "address" }, { type: "uint64" }], returns: { type: "(uint64,uint64,bool,bool,uint64,uint64)" } }),
  inbox: new algosdk.ABIMethod({ name: "arc59_getInbox", args: [{ type: "address" }], returns: { type: "address" } }),
  send: new algosdk.ABIMethod({ name: "arc59_sendAsset", args: [{ type: "axfer" }, { type: "address" }, { type: "uint64" }], returns: { type: "address" } }),
  optRouter: new algosdk.ABIMethod({ name: "arc59_optRouterIn", args: [{ type: "uint64" }], returns: { type: "void" } }),
  claim: new algosdk.ABIMethod({ name: "arc59_claim", args: [{ type: "uint64" }], returns: { type: "void" } }),
  claimAlgo: new algosdk.ABIMethod({ name: "arc59_claimAlgo", args: [], returns: { type: "void" } }),
  burnOpt: new algosdk.ABIMethod({ name: "arc54_optIntoASA", args: [{ type: "asset" }], returns: { type: "void" } }),
};
const T_ADDR = algosdk.ABIType.from("address"), T_U64 = algosdk.ABIType.from("uint64");
const RETURN_PREFIX = [0x15, 0x1f, 0x7c, 0x75];

// ---------------------------------------------------------------- plain reads (indexer / node / qwoop)

/** GET JSON. Big integers in "amount"/"total" stay exact (they are turned into strings before parsing). */
export async function getJson(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { accept: "application/json" } });
      if (r.status === 404) return null;
      if (r.status === 429 || r.status >= 500) throw new Error("HTTP " + r.status);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const text = await r.text();
      return JSON.parse(text.replace(/"(amount|total|uint)":\s*(\d{15,})/g, '"$1":"$2"'));
    } catch (e) { last = e; await sleep(400 * (i + 1)); }
  }
  throw last;
}

const role = (a) => (a && a !== ZERO ? a : null);

export async function loadAsset(net, id) {
  const d = await getJson(`${net.idx}/v2/assets/${id}?include-all=true`);
  if (!d || !d.asset) return null;
  const p = d.asset.params || {};
  return {
    id: Number(id), name: p.name || "", unit: p["unit-name"] || "", decimals: Number(p.decimals) || 0, total: BigInt(p.total || 0),
    creator: p.creator || "", reserve: role(p.reserve), manager: role(p.manager), freeze: role(p.freeze), clawback: role(p.clawback),
    defaultFrozen: !!p["default-frozen"], deleted: !!d.asset.deleted, url: p.url || "", round: d["current-round"] || 0,
  };
}

/** Address of the Tinyman v2 pool for asset / ALGO (a logic signature account, derived from the asset ID). */
export function tinymanPool(net, assetId) {
  const p = b64(TM_TEMPLATE);
  p.set(algosdk.encodeUint64(net.tinyman), 3); p.set(algosdk.encodeUint64(assetId), 11); p.set(algosdk.encodeUint64(0), 19);
  return new algosdk.LogicSigAccount(p).address().toString();
}

/** Reserves of the Tinyman v2 asset/ALGO pool, or null when there is none. */
export async function loadPool(net, assetId) {
  const addr = tinymanPool(net, assetId);
  const d = await getJson(`${net.idx}/v2/accounts/${addr}?exclude=assets,created-assets,created-apps`).catch(() => null);
  const st = d && d.account && (d.account["apps-local-state"] || []).find((s) => s.id === net.tinyman && !s.deleted);
  if (!st) return null;
  const kv = {};
  for (const x of st["key-value"] || []) kv[b64str(x.key)] = x.value && x.value.type === 2 ? BigInt(x.value.uint) : 0n;
  if (!kv.asset_1_reserves || !kv.asset_2_reserves || !kv.issued_pool_tokens) return null;
  return { addr, tokens: kv.asset_1_reserves, algo: kv.asset_2_reserves, lpAsset: Number(kv.pool_token_asset_id || 0n), issued: kv.issued_pool_tokens };
}

/** ALGO per 1 whole token from the Tinyman pool (null without a pool). */
export function poolPrice(pool, decimals) {
  if (!pool || !pool.tokens) return null;
  return (Number(pool.algo) / 1e6) / (Number(pool.tokens) / 10 ** decimals);
}

async function balancesOf(net, assetId, { min = 0n, maxPages = 40, onProgress } = {}) {
  const out = []; let next = null, pages = 0, round = 0;
  do {
    const d = await getJson(`${net.idx}/v2/assets/${assetId}/balances?currency-greater-than=${min}&limit=1000` + (next ? "&next=" + encodeURIComponent(next) : ""));
    if (!d) break;
    round = d["current-round"] || round;
    const got = d.balances || [];
    for (const b of got) if (!b.deleted && BigInt(b.amount) > 0n) out.push({ address: b.address, amount: BigInt(b.amount), frozen: !!b["is-frozen"] });
    next = got.length >= 1000 ? d["next-token"] : null; pages++;
    if (onProgress) onProgress(out.length);
  } while (next && pages < maxPages);
  return { list: out, capped: !!next, round };
}

/**
 * Holder snapshot of any ASA. Tokens still on the qwoop.fun curve live inside the qwoop contract, so their holders come
 * from the public qwoop API (top 100). Everything else is read from the chain.
 * Returns {asset, holders: [{address, amount, lp, tags}], source, capped, round, at, pool, qwoop}.
 */
export async function loadSnapshot(net, assetId, opts = {}) {
  const asset = await loadAsset(net, assetId);
  if (!asset) throw new Error("Asset not found on " + net.name);
  if (asset.deleted) throw new Error("This asset was deleted");
  const snap = { asset, holders: [], source: "chain", capped: false, round: asset.round, at: Math.floor(Date.now() / 1000), pool: null, qwoop: null, lpLoaded: false };
  let q = null;
  const onQwoop = !!net.qwoop && asset.creator === net.qwoopCurve; // qwoop.fun mints every token from its curve contract
  if (onQwoop) {
    const ref = await getJson(`${net.qwoop}/assets/${assetId}`, 1).catch(() => null);
    if (ref && ref.launchId != null) {
      const l = await getJson(`${net.qwoop}/launches/${ref.launchId}`, 1).catch(() => null);
      const launch = l && (l.launch || l);
      q = { launchId: String(ref.launchId), status: launch && launch.status ? String(launch.status) : "", price: launch && launch.price ? Number(launch.price) : null, holders: launch ? Number(launch.holders) || 0 : 0 };
      snap.qwoop = q;
    }
  }
  const tag = new Map();
  const add = (a, t) => { if (!a) return; if (!tag.has(a)) tag.set(a, new Set()); tag.get(a).add(t); };
  if (!onQwoop) add(asset.creator, "creator");
  add(asset.reserve, "reserve");
  for (const a of [asset.manager, asset.freeze, asset.clawback]) add(a, "role");
  add(appAddress(net.burnApp), "burn"); add(appAddress(net.router), "router");
  if (net.qwoopCurve) add(net.qwoopCurve, "curve");

  if (q && q.status && q.status !== "graduated" && q.status !== "pool") {
    // on the curve: balances are booked inside the qwoop contract
    const h = await getJson(`${net.qwoop}/launches/${q.launchId}/holders?limit=100`);
    snap.source = "qwoop";
    const list = (h && h.holders) || [];
    snap.capped = list.length >= 100 && q.holders > list.length;
    for (const x of list) {
      const amount = BigInt(x.total || 0);
      if (amount <= 0n) continue;
      if (x.kind && x.kind !== "wallet") add(x.address, "contract");
      if (x.isCreator) add(x.address, "creator");
      snap.holders.push({ address: x.address, amount, lp: 0n, tags: [] });
    }
  } else {
    const pool = await loadPool(net, assetId).catch(() => null);
    snap.pool = pool;
    if (pool) add(pool.addr, "pool");
    const b = await balancesOf(net, assetId, { maxPages: opts.maxPages || 40, onProgress: opts.onProgress });
    snap.capped = b.capped; snap.round = b.round || snap.round;
    for (const x of b.list) { if (x.frozen) add(x.address, "frozen"); snap.holders.push({ address: x.address, amount: x.amount, lp: 0n, tags: [] }); }
    // biggest wallets: a rekeyed account is very often a pool or another contract
    const top = [...snap.holders].sort((a, b2) => (a.amount < b2.amount ? 1 : -1)).slice(0, opts.checkTop ?? 30).filter((x) => !tag.has(x.address) || !["pool", "curve", "burn", "router"].some((t) => tag.get(x.address).has(t)));
    await pool4(top, async (x) => {
      const d = await getJson(`${net.idx}/v2/accounts/${x.address}?exclude=all`, 2).catch(() => null);
      if (d && d.account && d.account["auth-addr"]) add(x.address, "rekeyed");
    });
  }
  for (const h of snap.holders) h.tags = tag.has(h.address) ? [...tag.get(h.address)] : [];
  return snap;
}

/** Optional: credit liquidity providers of the Tinyman pool with their share of the tokens in the pool. */
export async function addLiquidityProviders(net, snap) {
  if (!snap.pool || !snap.pool.lpAsset || snap.lpLoaded) return snap;
  const b = await balancesOf(net, snap.pool.lpAsset, { maxPages: 10 });
  const by = new Map(snap.holders.map((h) => [h.address, h]));
  for (const x of b.list) {
    if (x.address === snap.pool.addr) continue;
    const share = (x.amount * snap.pool.tokens) / snap.pool.issued;
    if (share <= 0n) continue;
    let h = by.get(x.address);
    if (!h) { h = { address: x.address, amount: 0n, lp: 0n, tags: [] }; by.set(x.address, h); snap.holders.push(h); }
    h.lp = share; if (!h.tags.includes("lp")) h.tags.push("lp");
  }
  snap.lpLoaded = true;
  return snap;
}

async function pool4(items, fn, size = 4) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (i < items.length) { const x = items[i++]; await fn(x); } }));
}

// ---------------------------------------------------------------- safety facts (same rules as floop terminal /check)

/** Facts about a token before you send or snapshot it. Flags are facts, not a verdict. */
export function safetyFacts(snap) {
  const a = snap.asset, total = a.total;
  const facts = [];
  const f = (bad, key, text) => facts.push({ bad: !!bad, key, text });
  f(a.clawback, "clawback", a.clawback ? "Clawback is set: tokens can be taken back from any wallet" : "No clawback");
  f(a.freeze, "freeze", a.freeze ? "Freeze is set: wallets can be frozen" : "No freeze");
  f(a.manager, "manager", a.manager ? "Manager is set: asset settings can still be changed" : "No manager: asset settings are locked");
  if (a.defaultFrozen) f(true, "frozen", "Default frozen: new holders cannot move this token until they are unfrozen");
  const skip = new Set(["pool", "curve", "burn", "router", "contract"]);
  const people = snap.holders.filter((h) => !h.tags.some((t) => skip.has(t)));
  const pct = (x) => (total > 0n ? Number((x * 100000n) / total) / 1000 : 0);
  const creator = snap.holders.filter((h) => h.tags.includes("creator")).reduce((s, h) => s + h.amount, 0n);
  f(pct(creator) >= 10, "creator", `Creator wallet holds ${pct(creator).toFixed(1)}%`);
  const top10 = people.filter((h) => !h.tags.includes("creator")).sort((x, y) => (x.amount < y.amount ? 1 : -1)).slice(0, 10).reduce((s, h) => s + h.amount, 0n);
  f(pct(top10) >= 50, "top10", `Top 10 wallets hold ${pct(top10).toFixed(1)}% (pools, contracts and creator excluded)`);
  if (snap.source === "qwoop") f(false, "lp", "On the qwoop.fun curve: balances are held inside the qwoop contract until graduation");
  else if (snap.pool) f(Number(snap.pool.algo) * 2 / 1e6 < 2000, "liq", `Tinyman pool liquidity ${Math.round(Number(snap.pool.algo) * 2 / 1e6).toLocaleString("en-US")} ALGO`);
  else f(false, "liq", "No Tinyman ALGO pool found for this token");
  return { facts, flags: facts.filter((x) => x.bad).length, holders: people.length };
}

// ---------------------------------------------------------------- simulation (read-only, nothing is signed or sent)

const unsigned = (txn) => algosdk.decodeMsgpack(algosdk.encodeUnsignedSimulateTransaction(txn), algosdk.SignedTransaction);

export async function simulate(algod, txns, { unnamed = false } = {}) {
  const req = new algosdk.modelsv2.SimulateRequest({
    txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: txns.map(unsigned) })],
    allowEmptySignatures: true, allowUnnamedResources: unnamed, fixSigners: true,
  });
  const res = await algod.simulateTransactions(req).do();
  const g = res.txnGroups[0];
  return { ok: !g.failureMessage, error: g.failureMessage || "", failedAt: g.failedAt || null, results: g.txnResults, group: g };
}

function abiReturn(result, type) {
  const logs = (result.txnResult && result.txnResult.logs) || [];
  const last = logs[logs.length - 1];
  if (!last || last.length < 4 || RETURN_PREFIX.some((b, i) => last[i] !== b)) return null;
  return type.decode(last.slice(4));
}

const call = (net, sender, sp, method, args, extra = {}) => algosdk.makeApplicationNoOpTxnFromObject({
  sender, appIndex: extra.app || net.router, appArgs: [method.getSelector(), ...args], suggestedParams: sp, ...extra.fields,
});

/**
 * Asks the ARC-59 router how each receiver would get the asset right now.
 * Returns Map(address -> {optedIn, itxns, mbr, inbox, needForClaim}) and routerOptedIn. mbr/itxns never include the router's own opt-in.
 */
export async function sendInfo(net, algod, assetId, receivers, { sender, onProgress } = {}) {
  const from = sender || net.feeSink;
  const sp = await algod.getTransactionParams().do();
  const out = new Map(); let routerOptedIn = true, done = 0;
  const chunks = [];
  for (let i = 0; i < receivers.length; i += 8) chunks.push(receivers.slice(i, i + 8));
  const infoType = M.info.returns.type, addrType = M.inbox.returns.type;
  await pool4(chunks, async (chunk) => {
    const txns = [];
    chunk.forEach((r, i) => {
      const a = T_ADDR.encode(r);
      txns.push(call(net, from, sp, M.info, [a, T_U64.encode(assetId)], { fields: { note: enc.encode("i" + i + ":" + Math.random()) } }));
      txns.push(call(net, from, sp, M.inbox, [a], { fields: { note: enc.encode("b" + i + ":" + Math.random()) } }));
    });
    if (txns.length > 1) algosdk.assignGroupID(txns);
    let sim;
    for (let t = 0; t < 3; t++) { try { sim = await simulate(algod, txns, { unnamed: true }); break; } catch (e) { if (t === 2) throw e; await sleep(600 * (t + 1)); } }
    if (!sim.ok) throw new Error("Router check failed: " + sim.error);
    chunk.forEach((r, i) => {
      const v = abiReturn(sim.results[i * 2], infoType), ib = abiReturn(sim.results[i * 2 + 1], addrType);
      if (!v) throw new Error("Router gave no answer for " + r);
      let itxns = Number(v[0]), mbr = Number(v[1]);
      const rOpt = !!v[2], optedIn = !!v[3];
      if (!rOpt) { routerOptedIn = false; if (!optedIn) { itxns -= 1; mbr -= 100000; } }
      const inbox = ib ? String(ib) : ZERO;
      out.set(r, { optedIn, itxns, mbr: Math.max(mbr, 0), inbox: inbox === ZERO ? null : inbox, needForClaim: Number(v[4]) });
    });
    done += chunk.length; if (onProgress) onProgress(done, receivers.length);
  });
  return { infos: out, routerOptedIn };
}

// ---------------------------------------------------------------- building the groups the user signs

const txt = (s) => enc.encode(s);

/** Opt the router into the asset (once per asset, ever). 0.1 ALGO stays with the router as its minimum balance. */
export function routerOptInTxns(net, sender, sp, assetId, dropId) {
  const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender, receiver: appAddress(net.router), amount: 100000, suggestedParams: flat(sp, MIN_FEE), note: txt(noteFor(dropId, "router")) });
  const opt = call(net, sender, flat(sp, 2 * MIN_FEE), M.optRouter, [T_U64.encode(assetId)], { fields: { foreignAssets: [assetId], note: txt(noteFor(dropId, "router")) } });
  return [pay, opt];
}

const flat = (sp, fee) => ({ ...sp, flatFee: true, fee: BigInt(fee) });

/** 0 ALGO from the sender to the sender: the public record of what this drop is. */
export function manifestTxn(sender, sp, dropId, manifest) {
  return algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender, receiver: sender, amount: 0, suggestedParams: flat(sp, MIN_FEE), note: txt(manifestNote(dropId, manifest)) });
}

/** FLOOP burn: straight from the user's wallet to the ARC-54 burn app. Adds the app's one-time opt-in when it is missing. */
export async function burnTxns(net, algod, sender, sp, floopId, amount, dropId) {
  const burnAddr = appAddress(net.burnApp);
  const txns = [];
  const held = await algod.accountAssetInformation(burnAddr, floopId).do().then((r) => !!r.assetHolding).catch(() => false);
  if (!held) {
    txns.push(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender, receiver: burnAddr, amount: 100000, suggestedParams: flat(sp, MIN_FEE), note: txt(noteFor(dropId, "burn-optin")) }));
    txns.push(call(net, sender, flat(sp, 2 * MIN_FEE), M.burnOpt, [new Uint8Array([0])], { app: net.burnApp, fields: { foreignAssets: [floopId], note: txt(noteFor(dropId, "burn-optin")) } }));
  }
  txns.push(algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender, receiver: burnAddr, assetIndex: floopId, amount, suggestedParams: flat(sp, MIN_FEE), note: txt(noteFor(dropId, "burn")) }));
  return txns;
}

/** Up to 16 plain transfers to wallets that already opted in. */
export function directGroup(sender, sp, assetId, rows, dropId) {
  if (rows.length > MAX_GROUP) throw new Error("too many rows for one group");
  return rows.map((r) => algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender, receiver: r.address, assetIndex: assetId, amount: r.amount, suggestedParams: flat(sp, MIN_FEE), note: txt(noteFor(dropId)) }));
}

/**
 * Up to 7 sends through the ARC-59 router: one payment that covers the minimum balances, then per receiver
 * an asset transfer to the router and the router call that forwards it to the receiver or their inbox.
 * infos: Map(address -> {itxns, mbr, inbox}) from sendInfo(), taken right before building.
 */
export function inboxGroup(net, sender, sp, assetId, rows, infos, dropId) {
  if (rows.length > 7) throw new Error("too many rows for one group");
  const router = appAddress(net.router);
  const txns = [];
  const mbr = rows.reduce((s, r) => s + infos.get(r.address).mbr, 0);
  if (mbr > 0) txns.push(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender, receiver: router, amount: mbr, suggestedParams: flat(sp, MIN_FEE), note: txt(noteFor(dropId)) }));
  rows.forEach((r, i) => {
    const x = infos.get(r.address);
    // the index keeps equal amounts from becoming identical transactions inside one group
    txns.push(algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender, receiver: router, assetIndex: assetId, amount: r.amount, suggestedParams: flat(sp, MIN_FEE), note: txt(noteFor(dropId, "hop" + i)) }));
    const pk = algosdk.decodeAddress(r.address).publicKey;
    txns.push(call(net, sender, flat(sp, MIN_FEE * (1 + x.itxns)), M.send, [T_ADDR.encode(r.address), T_U64.encode(0)], {
      fields: { accounts: x.inbox ? [r.address, x.inbox] : [r.address], foreignAssets: [assetId], boxes: [{ appIndex: net.router, name: pk }], note: txt(noteFor(dropId)) },
    }));
  });
  return txns;
}

export const groupUp = (txns) => (txns.length > 1 ? algosdk.assignGroupID(txns) : txns);
export const feesOf = (txns) => txns.reduce((s, t) => s + Number(t.fee), 0);
export const txId = (t) => t.txID();

/** Sends one signed group and waits until the node reports it in a block. Throws when the node drops it. */
export async function sendGroup(net, algod, signed) {
  const r = await algod.sendRawTransaction(signed).do();
  const id = r.txid || r.txId;
  for (let i = 0; i < 30; i++) {
    await sleep(i < 3 ? 1500 : 2500);
    const d = await getJson(`${net.algod}/v2/transactions/pending/${id}?format=json`, 2).catch(() => null);
    if (d && d["confirmed-round"] > 0) return id;
    if (d && d["pool-error"]) throw new Error("The network dropped the transaction: " + d["pool-error"]);
  }
  throw new Error("No confirmation after a minute");
}

/** What the wallet holds: ALGO, minimum balance and every asset with a balance. */
export async function loadWallet(net, address) {
  const d = await getJson(`${net.algod}/v2/accounts/${address}`);
  if (!d) return { address, algo: 0n, min: 100000n, assets: [] };
  return {
    address, algo: BigInt(d.amount || 0), min: BigInt(d["min-balance"] || 100000), rekeyed: !!d["auth-addr"],
    assets: (d.assets || []).map((a) => ({ id: a["asset-id"], amount: BigInt(a.amount || 0), frozen: !!a["is-frozen"] })),
  };
}

// ---------------------------------------------------------------- claim (for receivers whose wallet has no inbox screen)

/** What waits in a wallet's ARC-59 inbox. Returns {inbox, assets: [{id, amount}], algo}. */
export async function loadInbox(net, algod, address) {
  const sp = await algod.getTransactionParams().do();
  const sim = await simulate(algod, [call(net, net.feeSink, sp, M.inbox, [T_ADDR.encode(address)])], { unnamed: true });
  const ib = sim.ok ? abiReturn(sim.results[0], M.inbox.returns.type) : null;
  const inbox = ib ? String(ib) : ZERO;
  if (inbox === ZERO) return { inbox: null, assets: [], algo: 0n };
  const d = await getJson(`${net.algod}/v2/accounts/${inbox}`);
  return {
    inbox, algo: d ? BigInt(d.amount || 0) - BigInt(d["min-balance"] || 0) : 0n,
    assets: ((d && d.assets) || []).filter((a) => BigInt(a.amount || 0) > 0n).map((a) => ({ id: a["asset-id"], amount: BigInt(a.amount) })),
  };
}

/** Claim one asset from the inbox: opt in if needed, then the router hands it over. */
export function claimTxns(net, sender, sp, assetId, { inbox, optedIn }) {
  const txns = [];
  if (!optedIn) txns.push(algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender, receiver: sender, assetIndex: assetId, amount: 0, suggestedParams: flat(sp, MIN_FEE) }));
  const pk = algosdk.decodeAddress(sender).publicKey;
  txns.push(call(net, sender, flat(sp, 3 * MIN_FEE), M.claim, [T_U64.encode(assetId)], { fields: { accounts: [inbox], foreignAssets: [assetId], boxes: [{ appIndex: net.router, name: pk }] } }));
  return groupUp(txns);
}

// ---------------------------------------------------------------- receipts

/** Reads a drop back from the chain: every transaction of the sender that carries the drop's note. */
export async function loadReceipt(net, sender, dropId) {
  if (!isAddress(sender) || !/^[a-z0-9]{6,16}$/.test(dropId)) throw new Error("bad drop link");
  const all = [];
  for (const prefix of [noteFor(dropId), manifestPrefix(dropId)]) {
    let next = null, pages = 0;
    do {
      const d = await getJson(`${net.idx}/v2/accounts/${sender}/transactions?note-prefix=${encodeURIComponent(toB64(enc.encode(prefix)))}&limit=500` + (next ? "&next=" + encodeURIComponent(next) : ""));
      if (!d) break;
      all.push(...(d.transactions || []));
      next = (d.transactions || []).length >= 500 ? d["next-token"] : null; pages++;
    } while (next && pages < 40);
  }
  return readReceipt(all.filter((t) => t.sender === sender), dropId, { routerAddr: appAddress(net.router), burnAddr: appAddress(net.burnApp), encodeAddress: (raw) => algosdk.encodeAddress(raw) });
}

export { algosdk };
