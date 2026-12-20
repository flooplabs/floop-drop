// Offline tests: node test/test.mjs   (pure logic + the worker's switches, no network)
import * as K from "../src/core.js";
import { pageConfig } from "../src/server.js";
let fail = 0, n = 0;
const ok = (c, m) => { n++; if (!c) { fail++; console.log("FAIL " + m); } };
const eq = (a, b, m) => ok(JSON.stringify(a, (_, x) => (typeof x === "bigint" ? x + "n" : x)) === JSON.stringify(b, (_, x) => (typeof x === "bigint" ? x + "n" : x)), m + " got " + JSON.stringify(a, (_, x) => (typeof x === "bigint" ? x + "n" : x)));
const addr = (i) => (String.fromCharCode(65 + (i % 26)).repeat(2) + "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ").slice(0, 55) + String.fromCharCode(65 + (Math.floor(i / 26) % 26)) + String.fromCharCode(65 + (Math.floor(i / 676) % 26)) + "Q";

// amounts
eq(K.parseAmount("12.5", 6), 12500000n, "parse 12.5");
eq(K.parseAmount("1,000.25", 2), 100025n, "parse thousands");
eq(K.parseAmount("0,5", 6), 500000n, "parse comma decimal");
eq(K.parseAmount("1.2345", 2), null, "too many decimals is refused");
eq(K.parseAmount("1.2300", 2), 123n, "trailing zeros are fine");
eq(K.parseAmount("abc", 2), null, "text is refused");
eq(K.parseAmount("-1", 2), null, "negative is refused");
eq(K.parseAmount("", 2), null, "empty is refused");
eq(K.parseAmount("18446744073709551615", 0), 18446744073709551615n, "max uint64 stays exact");
eq(K.formatAmount(12500000n, 6), "12.5", "format");
eq(K.formatAmount(1234567890123n, 6, true), "1,234,567.890123", "format grouped");
eq(K.formatAmount(5n, 0), "5", "format 0 decimals");
eq(K.formatAmount(1n, 6), "0.000001", "format smallest unit");
ok(K.isAddress(addr(1)) && !K.isAddress("abc") && !K.isAddress(addr(1).toLowerCase()), "address check");

// filters
const H = [
  { address: addr(1), amount: 1000n, tags: [] }, { address: addr(2), amount: 500n, tags: ["creator"] }, { address: addr(3), amount: 9000n, tags: ["pool"] },
  { address: addr(4), amount: 50n, tags: [] }, { address: addr(5), amount: 700n, tags: ["rekeyed"] }, { address: addr(6), amount: 0n, lp: 300n, tags: ["lp"] }, { address: addr(7), amount: 700n, tags: [] },
];
let f = K.applyFilters(H);
eq(f.list.map((x) => x.address), [addr(1), addr(7), addr(4)], "default filter drops creator, pool, rekeyed, sorts by amount");
eq([f.removed.creator, f.removed.pool, f.removed.rekeyed], [1, 1, 1], "removed counts");
f = K.applyFilters(H, { min: 100n, excludeTags: ["pool"], exclude: [addr(1)], includeLp: true });
eq(f.list.map((x) => [x.address, x.amount]), [[addr(5), 700n], [addr(7), 700n], [addr(2), 500n], [addr(6), 300n]], "min, manual exclude, lp credit");
eq(K.applyFilters(H, { top: 2 }).list.length, 2, "top n");
eq(K.applyFilters(H, { max: 100n }).list.map((x) => x.amount), [50n], "max");

// distribution
const R = [{ address: addr(1), amount: 600n }, { address: addr(2), amount: 300n }, { address: addr(3), amount: 100n }];
let d = K.distribute(R, "each", 10n); eq([d.total, d.dust, d.rows.length], [30n, 0n, 3], "each");
d = K.distribute(R, "split", 100n); eq([d.rows.map((r) => r.amount), d.total, d.dust], [[33n, 33n, 33n], 99n, 1n], "split keeps the remainder");
d = K.distribute(R, "share", 1000n); eq(d.rows.map((r) => r.amount), [600n, 300n, 100n], "share by balance");
d = K.distribute(R, "share", 5n); eq([d.rows.map((r) => r.amount), d.skipped, d.dust], [[3n, 1n], 1, 1n], "share: wallets below one unit are skipped");
ok(K.distribute(R, "share", 10n ** 19n).total <= 10n ** 19n, "never hands out more than the total");
eq(K.distribute([], "each", 5n).rows, [], "empty list");
for (let t = 0; t < 200; t++) { // random: total never exceeds the budget, nobody gets a negative or zero amount
  const rs = Array.from({ length: 1 + (t % 37) }, (_, i) => ({ address: addr(i), amount: BigInt(1 + ((t * 7919 + i * 104729) % 1000003)) }));
  const v = BigInt(1 + ((t * 31337) % 999983));
  for (const m of ["split", "share"]) { const x = K.distribute(rs, m, v); ok(x.total + x.dust === v && x.rows.every((r) => r.amount > 0n), "random " + m); }
}

// own list
let pl = K.parseList(`address,amount\n${addr(1)},5\n${addr(2)}; 2.5\n# note\nfoo,1\n${addr(1)}\t1\n${addr(3)}\n${addr(4)},-3`, 6);
eq(pl.rows.map((r) => r.amount), [6000000n, 2500000n, 0n], "list: header, separators, duplicates added, no amount");
eq(pl.errors.length, 2, "list: two bad lines reported");

// csv
ok(K.toCsv(["a", "b"], [["x,y", 'q"r']]) === 'a,b\r\n"x,y","q""r"\r\n', "csv escaping");
ok(K.snapshotCsv({ asset: { decimals: 2, total: 10000n } }, [{ address: addr(1), amount: 2500n, tags: ["lp"] }]).includes(`1,${addr(1)},25,25.0000,lp`), "snapshot csv row");

// network cost
let c = K.networkCost([{ optedIn: true, itxns: 1, mbr: 0 }, { optedIn: false, itxns: 5, mbr: 228100 }, { optedIn: false, itxns: 2, mbr: 100000 }], true);
eq([c.direct, c.inbox, c.mbr, c.fees, c.groups], [1, 2, 328100, 1000 + (1000 + 6000) + (1000 + 3000) + 1000 + 1000, 3], "cost adds fees and minimum balances");
eq(K.networkCost([{ optedIn: false, itxns: 5, mbr: 228100 }], false).routerOptIn, 103000, "router opt-in is charged once");
eq(K.networkCost(Array(33).fill({ optedIn: true, itxns: 1, mbr: 0 })).groups, 4, "33 direct = 3 groups + record");

// burn price
const B = { on: true, free: 50, mode: "algo", algoPer: 0.035, algoMin: 1.4 };
eq(K.burnQuote(500, { ...B, on: false }, 0.00004).required, false, "burn off: free");
eq(K.burnQuote(50, B, 0.00004).required, false, "50 wallets: free");
let q = K.burnQuote(51, B, 0.00004); eq([q.required, q.floop], [true, 44625n * 1000000n], "51 wallets: 1.785 ALGO worth of FLOOP");
q = K.burnQuote(100, B, 0.00005); eq(q.floop, 70000n * 1000000n, "100 wallets at 0.00005: 70,000 FLOOP");
eq(K.burnQuote(51, { ...B, algoPer: 0.01 }, 0.0001).floop, 14000n * 1000000n, "minimum of 1.4 ALGO applies");
eq(K.burnQuote(51, B, null).floop, null, "no price: amount unknown, still required");
eq(K.burnQuote(200, { on: true, free: 50, mode: "fixed", floopPer: 500, floopMin: 50000 }, null).floop, 100000n * 1000000n, "fixed mode");
eq(K.burnQuote(60, { on: true, free: 50, mode: "fixed", floopPer: 500, floopMin: 50000 }, null).floop, 50000n * 1000000n, "fixed mode minimum");

// plan
const rows = [...Array(20).fill(0).map((_, i) => ({ address: addr(i), route: "direct" })), ...Array(15).fill(0).map((_, i) => ({ address: addr(100 + i), route: "inbox" }))];
eq(K.planGroups(rows).map((g) => g.kind[0] + g.rows.length), ["d16", "d4", "i7", "i7", "i1"], "groups: 16 direct, 7 inbox");
ok(/^[a-z0-9]{10}$/.test(K.newDropId()) && K.newDropId() !== K.newDropId(), "drop id");
ok(K.manifestNote("abc", { n: 1 }).startsWith(K.manifestPrefix("abc")), "manifest note starts with its search prefix");

// receipts
const b64 = (s) => Buffer.from(s).toString("base64");
const ROUTER = "ROUTERADDR", BURN = "BURNADDR";
const raw = (i) => Buffer.alloc(32, i).toString("base64");
const ctx = { routerAddr: ROUTER, burnAddr: BURN, encodeAddress: (u8) => "ADDR" + u8[0] };
const rec = K.readReceipt([
  { id: "M", sender: "S", note: b64(K.manifestNote("dropone", { v: 1, asset: 7, n: 4 })), "round-time": 100, "payment-transaction": { amount: 0 } },
  { id: "T1", note: b64(K.noteFor("dropone")), "round-time": 101, "confirmed-round": 5, "asset-transfer-transaction": { receiver: "W1", amount: 10, "asset-id": 7 } },
  { id: "T1", note: b64(K.noteFor("dropone")), "asset-transfer-transaction": { receiver: "W1", amount: 10, "asset-id": 7 } },
  { id: "H", note: b64(K.noteFor("dropone", "hop0")), "asset-transfer-transaction": { receiver: ROUTER, amount: 10, "asset-id": 7 } },
  { id: "C1", note: b64(K.noteFor("dropone")), "round-time": 102, "application-transaction": { "application-args": ["sel", raw(2), "AA=="] }, "inner-txns": [{ "payment-transaction": { amount: 5 } }, { "inner-txns": [{ "asset-transfer-transaction": { receiver: "INBOX2", amount: 0, "asset-id": 7 } }] }, { "asset-transfer-transaction": { receiver: "INBOX2", amount: 10, "asset-id": 7 } }] },
  { id: "C2", note: b64(K.noteFor("dropone")), "application-transaction": { "application-args": ["sel", raw(3), "AA=="] }, "inner-txns": [{ "asset-transfer-transaction": { receiver: "ADDR3", amount: 10, "asset-id": 7 } }] },
  { id: "B", note: b64(K.noteFor("dropone", "burn")), "asset-transfer-transaction": { receiver: BURN, amount: 999, "asset-id": 1 } },
  { id: "X", note: b64(K.noteFor("droponeother")), "asset-transfer-transaction": { receiver: "W9", amount: 10, "asset-id": 7 } },
  { id: "P", note: b64(K.noteFor("dropone", "router")), "payment-transaction": { receiver: ROUTER, amount: 100000 } },
], "dropone", ctx);
eq(rec.transfers.map((t) => [t.to, t.route, t.amount]), [["W1", "direct", 10n], ["ADDR2", "inbox", 10n], ["ADDR3", "router-direct", 10n]], "receipt: direct, inbox, router-direct, no duplicates, other drops ignored");
eq([rec.manifest.n, rec.manifest.txid, rec.burns.length, rec.burns[0].amount, rec.first, rec.last], [4, "M", 1, 999n, 101, 102], "receipt: manifest, burn, times");

// worker switches
let cfg = pageConfig({});
eq([cfg.send, cfg.testnet, cfg.burn.on, cfg.burn.free, cfg.burn.mode, cfg.burn.algoPer, cfg.burn.algoMin], [{ mainnet: false, testnet: false }, false, false, 50, "algo", 0.035, 1.4], "defaults: nothing sends, burn off");
cfg = pageConfig({ SEND: "testnet", BURN_ON: "1", BURN_MODE: "fixed", BURN_FLOOP_PER: "500", BURN_FREE: "3", BURN_TEST_ASSET: "12345", REPO_URL: "javascript:alert(1)" });
eq([cfg.send, cfg.testnet, cfg.burn.on, cfg.burn.mode, cfg.burn.floopPer, cfg.burn.free, cfg.burn.testAsset, cfg.repo], [{ mainnet: false, testnet: true }, true, true, "fixed", 500, 3, 12345, ""], "settings are read, bad repo link is dropped");
eq(pageConfig({ SEND: "both" }).send, { mainnet: true, testnet: true }, "SEND=both");

const W = (await import("../worker.js")).default;
globalThis.caches = { default: { match: async () => null, put: async () => {} } };
const get = (path, env, headers = {}) => W.fetch(new Request("https://drop.flooplabs.com" + path, { headers }), env, { waitUntil() {} });
let r = await get("/", {}); eq([r.status, r.headers.get("location")], [302, "https://flooplabs.com/"], "hidden: page redirects");
r = await get("/api/config", {}); eq(r.status, 404, "hidden: api closed");
r = await get("/?preview=wrong", { PREVIEW_KEY: "secret" }); eq(r.status, 302, "wrong preview key redirects home"); ok(r.headers.get("location") === "https://flooplabs.com/" && !r.headers.get("set-cookie"), "wrong key sets no cookie");
r = await get("/?preview=secret", { PREVIEW_KEY: "secret" }); const ck = (r.headers.get("set-cookie") || "").split(";")[0];
ok(r.status === 302 && /^fdp=[0-9a-f]{64}$/.test(ck) && r.headers.get("location") === "https://drop.flooplabs.com/", "right key unlocks the browser");
r = await get("/", { PREVIEW_KEY: "secret" }, { cookie: ck }); eq(r.status, 200, "unlocked browser sees the page");
r = await get("/", { PREVIEW_KEY: "other" }, { cookie: ck }); eq(r.status, 302, "cookie of an old key no longer works");
r = await get("/", { LAUNCHED: "1" }); const html = await r.text();
ok(r.status === 200 && /src="\/js\/app-[A-Z0-9]+\.js"/.test(html) && html.includes('"send":{"mainnet":false,"testnet":false}'), "launched: page with config");
ok((r.headers.get("content-security-policy") || "").includes("script-src 'self'") && !/<script(?![^>]*(src=|application\/json))/.test(html), "strict script policy and no inline script");
const entry = html.match(/src="(\/js\/app-[A-Z0-9]+\.js)"/)[1];
r = await get(entry, { LAUNCHED: "1" }); ok(r.status === 200 && r.headers.get("content-type").startsWith("text/javascript") && (await r.text()).length > 10000, "script file is served");
for (const p of ["/about", "/claim", "/d/" + addr(1) + "-abcdefgh23"]) { r = await get(p, { LAUNCHED: "1" }); eq(r.status, 200, p.slice(0, 8)); }
r = await get("/d/short-x", { LAUNCHED: "1" }); eq(r.status, 404, "bad drop link");
r = await W.fetch(new Request("https://drop.flooplabs.com/", { method: "POST" }), { LAUNCHED: "1" }, { waitUntil() {} }); eq(r.status, 405, "POST refused");
const src = (await import("node:fs")).readFileSync(new URL("../worker.js", import.meta.url), "utf8");
ok(!/[?&]ref=/.test(src.replace(/\\u0026/g, "&")) || !/qwoop\.fun\/[^"']*[?&]ref=/.test(src), "no referral links");
ok(!/qwoop\.fun\/\?ref|QWOOP_REF/.test(src), "no qwoop referral code anywhere");

console.log(fail ? `${fail} of ${n} FAILED` : `all ${n} offline tests passed`);
process.exit(fail ? 1 : 0);
