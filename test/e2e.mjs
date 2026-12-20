// Whole send flow in a real browser, with nothing really sent:
// - reads and simulations go to MainNet (real ARC-59 router, real balances),
// - the wallet is a stand-in that signs nothing, and the "send transaction" call is answered locally.
// So it proves the page builds valid groups, batches them, tracks progress and finishes. Real signing is tested by hand on TestNet.
//   node test/e2e.mjs <outDir>     needs: SEND=mainnet node test/dev.mjs, NODE_USE_ENV_PROXY=1 behind a proxy
import { chromium } from "/opt/node22/lib/node_modules/playwright/index.mjs";
import * as C from "../src/chain.js";
const { algosdk } = C;
const out = process.argv[2] || "/tmp/shots";
const net = C.NETS.mainnet, ASSET = 31566704;
let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

const big = await C.getJson(`${net.idx}/v2/assets/${ASSET}/balances?currency-greater-than=50000000000&limit=40`);
let sender = null;
for (const b of big.balances) { const w = await C.loadWallet(net, b.address); if (w.algo - w.min > 30_000_000n && !w.rekeyed) { sender = b.address; break; } }
const opted = big.balances.map((b) => b.address).filter((a) => a !== sender).slice(0, 20);
const fresh = Array.from({ length: 17 }, () => algosdk.generateAccount().addr.toString());
const list = [...opted, ...fresh];

const b = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const p = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const errors = []; p.on("pageerror", (e) => errors.push(e.message));
p.on("dialog", (d) => d.accept());
const sentGroups = [];
await p.addInitScript((addr) => { window.__devWallet = { address: addr, sign: async (groups) => { window.__signCalls = (window.__signCalls || 0) + 1; return groups.flat(); } }; }, sender);
await p.route(/^https:\/\/(mainnet-(api|idx)\.4160\.nodely\.dev|api\.qwoop\.fun)\//, async (route) => {
  const rq = route.request(), u = new URL(rq.url());
  const cors = { "access-control-allow-origin": "*" };
  if (rq.method() === "POST" && u.pathname === "/v2/transactions") {
    // decode what the page wanted to send, answer like a node would
    const buf = rq.postDataBuffer(); let first = "";
    try { const objs = decodeMany(buf); first = objs[0].txn.txID(); sentGroups.push(objs.map((o) => o.txn)); } catch (e) { errors.push("decode: " + e.message); }
    return route.fulfill({ status: 200, headers: { "content-type": "application/json", ...cors }, body: JSON.stringify({ txId: first }) });
  }
  if (u.pathname.startsWith("/v2/transactions/pending/")) return route.fulfill({ status: 200, headers: { "content-type": "application/json", ...cors }, body: JSON.stringify({ "confirmed-round": 1, "pool-error": "" }) });
  try {
    const r = await fetch(rq.url(), { method: rq.method(), headers: { "content-type": rq.headers()["content-type"] || "application/json" }, body: rq.method() === "POST" ? rq.postDataBuffer() : undefined });
    await route.fulfill({ status: r.status, headers: { "content-type": r.headers.get("content-type") || "application/json", ...cors }, body: Buffer.from(await r.arrayBuffer()) });
  } catch (e) { await route.abort(); }
});
function decodeMany(buf) {
  // concatenated msgpack objects: decode one, re-encode to learn its length, move on
  const outp = []; let off = 0;
  while (off < buf.length) {
    const st = algosdk.decodeMsgpack(findOne(buf.subarray(off)), algosdk.SignedTransaction);
    const len = algosdk.encodeMsgpack(st).length; outp.push(st); off += len;
  }
  return outp;
}
function findOne(sub) { // the encoder is canonical, so the first object is the shortest prefix that decodes
  for (let len = 60; len <= sub.length; len++) { try { const st = algosdk.decodeMsgpack(sub.subarray(0, len), algosdk.SignedTransaction); if (algosdk.encodeMsgpack(st).length === len) return sub.subarray(0, len); } catch (e) { /* keep growing */ } }
  throw new Error("no object");
}

await p.goto("http://localhost:8787/", { waitUntil: "domcontentloaded" });
await p.click("#wbtn"); await p.click("button[data-w=dev]");
await p.waitForFunction(() => document.querySelector("#wbtn").textContent.includes("disconnect"));
await p.click("button[data-tab=own]");
await p.fill("#own", list.join("\n"));
await p.waitForTimeout(900);
await p.fill("#did", String(ASSET)); await p.click("#dload");
await p.waitForSelector("#mode");
await p.selectOption("#mode", "each");
await p.waitForSelector("#val"); await p.fill("#val", "0.000001");
await p.waitForSelector("#route"); await p.click("#route");
await p.waitForSelector(".cost", { timeout: 120000 });
const kp = await p.locator("#p-drop .kpis").nth(1).innerText();
ok(/20\s*direct/.test(kp.replace(/\n/g, " ")) && /17\s*asset inbox/.test(kp.replace(/\n/g, " ")), "routes: 20 direct, 17 inbox");
await p.screenshot({ path: out + "/8-send-ready.png", fullPage: true });
await p.check("#sure"); await p.click("#go");
await p.waitForFunction(() => /drop complete|Press Continue/.test(document.querySelector("#p-send").innerText), null, { timeout: 300000 });
const txt = await p.locator("#p-send").innerText();
ok(txt.includes("drop complete"), "drop ran to the end: " + txt.split("\n").slice(0, 3).join(" ").slice(0, 120));
await p.screenshot({ path: out + "/9-send-done.png", fullPage: true });

// what the page tried to send
const flat = sentGroups.flat();
const direct = flat.filter((t) => t.type === "axfer" && t.assetTransfer.receiver.toString() !== C.appAddress(net.router));
const calls = flat.filter((t) => t.type === "appl");
ok(sentGroups[0].length === 1 && sentGroups[0][0].type === "pay" && new TextDecoder().decode(sentGroups[0][0].note).startsWith('floop-drop:j{"id":"'), "first step is the drop record");
ok(direct.length === 20 && new Set(direct.map((t) => t.assetTransfer.receiver.toString())).size === 20, "20 direct transfers, each wallet once");
ok(calls.length === 17, "17 router calls");
ok(sentGroups.every((g) => g.length <= 16), "no group above 16 transactions: " + sentGroups.map((g) => g.length).join(","));
ok(flat.every((t) => t.sender.toString() === sender), "every transaction is from the connected wallet");
ok(direct.every((t) => t.assetTransfer.amount === 1n && Number(t.assetTransfer.assetIndex) === ASSET), "amounts and asset are right");
const signs = await p.evaluate(() => window.__signCalls);
ok(signs === 1 + Math.ceil((2 + 3) / 4), "wallet was asked " + signs + " times");
ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
// a second run must not send anything again
const before = sentGroups.length;
await p.reload(); await p.waitForTimeout(2500);
ok(!(await p.locator("#resume").count()), "finished drop is not offered again");
ok(sentGroups.length === before, "nothing was sent twice");
await b.close();
console.log(fail ? `\n${fail} FAILED` : "\nsend flow passed");
process.exit(fail ? 1 : 0);
