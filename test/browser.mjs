// Drives the built page in a real browser against MainNet data (read-only) and takes screenshots.
//   node test/browser.mjs <outDir>      needs test/dev.mjs running and NODE_USE_ENV_PROXY=1 behind a proxy
import { chromium } from "/opt/node22/lib/node_modules/playwright/index.mjs";
const out = process.argv[2] || "/tmp/shots";
const exe = process.env.CHROME || undefined;
const b = await chromium.launch(exe ? { executablePath: exe } : {});
let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };
async function open(path, w = 1280) {
  const ctx = await b.newContext({ viewport: { width: w, height: 900 } });
  const p = await ctx.newPage();
  p.errors = [];
  p.on("console", (m) => { if (m.type() === "error") p.errors.push(m.text()); });
  p.on("pageerror", (e) => p.errors.push("pageerror: " + e.message));
  // the sandbox browser has no route to the internet: node fetches for it
  await p.route(/^https:\/\/(mainnet-(api|idx)\.4160\.nodely\.dev|api\.qwoop\.fun)\//, async (route) => {
    const rq = route.request();
    try {
      const r = await fetch(rq.url(), { method: rq.method(), headers: { "content-type": rq.headers()["content-type"] || "application/json", accept: rq.headers()["accept"] || "*/*" }, body: rq.method() === "POST" ? rq.postDataBuffer() : undefined });
      await route.fulfill({ status: r.status, headers: { "content-type": r.headers.get("content-type") || "application/json", "access-control-allow-origin": "*" }, body: Buffer.from(await r.arrayBuffer()) });
    } catch (e) { await route.abort(); }
  });
  await p.goto("http://localhost:8787" + path, { waitUntil: "domcontentloaded" });
  return p;
}

// 1) snapshot of a graduated token (chain) + filters + drop preview + route check
let p = await open("/");
await p.waitForSelector("#aid");
await p.fill("#aid", process.env.ASSET || "2726252423");
await p.click("#load");
await p.waitForSelector(".kpis", { timeout: 90000 });
const n1 = await p.locator(".kpi b").nth(1).innerText();
ok(Number(n1.replace(/\D/g, "")) > 0, "chain snapshot loaded, wallets after filters: " + n1);
ok((await p.locator(".facts li").count()) >= 4, "safety facts shown");
await p.fill("#ftop", "12");
await p.waitForTimeout(900);
ok((await p.locator(".kpi b").nth(1).innerText()) === "12", "top filter cuts the list to 12");
await p.screenshot({ path: out + "/1-snapshot.png", fullPage: true });
const [dl] = await Promise.all([p.waitForEvent("download"), p.click("#csv")]);
const csv = (await (await dl.createReadStream()).toArray()).join("");
ok(csv.split("\r\n").length === 14 && csv.startsWith("rank,address,amount"), "CSV has header + 12 rows");
await p.click("#dsame");
await p.waitForSelector("#val");
await p.fill("#val", "1000");
await p.waitForSelector("#route");
await p.click("#route");
await p.waitForSelector(".cost", { timeout: 90000 });
ok((await p.locator(".cost tr.sum td").nth(1).innerText()).includes("ALGO"), "route and cost box: " + (await p.locator(".cost tr.sum").innerText()).replace(/\s+/g, " "));
ok((await p.locator("#p-send").innerText()).includes("not switched on") || (await p.locator("#p-send #wopen").count()) === 1, "send step: " + (await p.locator("#p-send").innerText()).slice(6, 90).replace(/\s+/g, " "));
await p.screenshot({ path: out + "/2-preview.png", fullPage: true });
ok(p.errors.length === 0, "no console errors" + (p.errors.length ? ": " + p.errors.slice(0, 3).join(" | ") : ""));
await p.context().close();

// 2) curve token (FLOOP, from the qwoop API) on a phone
p = await open("/?asset=3810642789", 390);
await p.waitForSelector(".kpis", { timeout: 60000 });
ok((await p.locator("#p-snap").innerText()).includes("qwoop.fun curve"), "FLOOP is recognised as a curve token");
await p.screenshot({ path: out + "/3-floop-phone.png", fullPage: true });
ok(p.errors.length === 0, "no console errors on the phone" + (p.errors.length ? ": " + p.errors.slice(0, 3).join(" | ") : ""));
await p.context().close();

// 3) own list
p = await open("/");
await p.click("button[data-tab=own]");
await p.fill("#own", "IIXRC35FDQW4X5QBP3UVKWKAQDXDVYRK6VC4AXZB7SPAJB5LSM3SN7G7YY,5\n4ZTXSMDLCU76AADJ5SQZMIWHOQFPNCY5FBFYCFK62QXIQ4VRXAZ3IQII2U,7.5\nnot-an-address,1");
await p.waitForTimeout(900);
await p.fill("#did", "31566704"); await p.click("#dload");
await p.waitForSelector("#mode");
await p.waitForSelector("#route");
ok((await p.locator("#p-drop .kpi b").nth(1).innerText()) === "12.5", "own list: total 12.5");
await p.screenshot({ path: out + "/4-own-list.png", fullPage: true });
await p.context().close();

// 4) about, claim, a drop page without data
for (const [path, file] of [["/about", "5-about.png"], ["/claim", "6-claim.png"], ["/d/IIXRC35FDQW4X5QBP3UVKWKAQDXDVYRK6VC4AXZB7SPAJB5LSM3SN7G7YY-abcdefgh23", "7-drop-empty.png"]]) {
  p = await open(path);
  await p.waitForTimeout(4000);
  await p.screenshot({ path: out + "/" + file, fullPage: true });
  ok(p.errors.length === 0, path.slice(0, 12) + " renders without errors" + (p.errors.length ? ": " + p.errors.slice(0, 2).join(" | ") : ""));
  await p.context().close();
}
await b.close();
console.log(fail ? `\n${fail} FAILED` : "\nall browser checks passed");
process.exit(fail ? 1 : 0);
