// floop drop: the page. Snapshot -> filter -> preview -> send -> public receipt. All state lives in this browser.
import * as K from "./core.js";
import * as C from "./chain.js";
import { WALLETS, connectWallet, disconnectWallet, wallet, lastWallet } from "./wallets.js";

let CFG = {};
try { CFG = JSON.parse(document.getElementById("cfg").textContent) || {}; } catch (e) { CFG = {}; }
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const app = $("#app");
const algo = (micro) => (Number(micro) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 4 });
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x))); } catch (e) { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
};

// ---------------------------------------------------------------- network + wallet

const qs = new URLSearchParams(location.search);
const allowTest = !!(CFG.testnet || (CFG.send && CFG.send.testnet));
let net = C.NETS[(qs.get("net") === "testnet" || (!qs.get("net") && store.get("floop-drop-net") === "testnet")) && allowTest ? "testnet" : "mainnet"];
let algod = C.algodClient(net);
const canSend = () => !!(CFG.send && CFG.send[net.key]);
const withNet = (path) => path + (net.key === "testnet" ? (path.includes("?") ? "&" : "?") + "net=testnet" : "");

function paintHeader() {
  const nb = $("#net");
  nb.textContent = net.name; nb.classList.toggle("test", net.key === "testnet");
  nb.hidden = !allowTest; nb.title = allowTest ? "Switch network" : "";
  const w = wallet();
  $("#wbtn").textContent = w ? K.shortAddr(w.address) + " · disconnect" : "Connect wallet";
  $("#wbtn").hidden = !canSend() && !w && S.view !== "claim";
  $("#ver").textContent = "v" + K.VERSION + (CFG.repo ? " · " : "");
  if (CFG.repo && !$("#ver a")) { const a = document.createElement("a"); a.href = CFG.repo; a.target = "_blank"; a.rel = "noopener"; a.textContent = "source code"; $("#ver").append(a); }
  for (const a of document.querySelectorAll("nav a[id]")) a.classList.toggle("on", a.id === "nav-" + (S.view === "home" ? "home" : S.view));
}

$("#net").onclick = () => {
  if (!allowTest) return;
  if (S.sending) return alert("A drop is being sent. Wait until it is done.");
  store.set("floop-drop-net", net.key === "mainnet" ? "testnet" : "mainnet");
  const u = new URL(location.href); if (net.key === "mainnet") u.searchParams.set("net", "testnet"); else u.searchParams.delete("net");
  location.href = u.toString();
};

$("#wbtn").onclick = async () => {
  if (S.sending) return;
  if (wallet()) { await disconnectWallet(); S.walletInfo = null; paintHeader(); render(); return; }
  pickWallet();
};

function pickWallet() {
  let box = $("#wpick");
  if (box) { box.remove(); return; }
  box = document.createElement("div"); box.id = "wpick"; box.className = "panel";
  box.innerHTML = `<h2>Connect a wallet</h2><p class="mute small">Network: <b>${net.name}</b>. Your wallet shows every transaction before you sign. floop drop never sees your keys.</p>
    <div class="row">${WALLETS.map((w) => `<button class="btn white" data-w="${w.id}">${w.name}</button>`).join("")}<button class="btn" data-w="">Cancel</button></div><div id="wmsg" class="small mute" style="margin-top:8px"></div>`;
  app.prepend(box);
  box.onclick = async (e) => {
    const b = e.target.closest("button[data-w]"); if (!b) return;
    if (!b.dataset.w) return box.remove();
    $("#wmsg").textContent = "Opening " + b.textContent + "…";
    try {
      const w = await connectWallet(b.dataset.w, net, { onDisconnect: () => { S.walletInfo = null; paintHeader(); render(); } });
      if (!w) { $("#wmsg").textContent = "No account was shared."; return; }
      box.remove(); await refreshWallet(); paintHeader(); render();
    } catch (err) { $("#wmsg").textContent = "Could not connect: " + (err && err.message ? err.message : err); }
  };
}

async function refreshWallet() {
  const w = wallet(); if (!w) { S.walletInfo = null; return; }
  try { S.walletInfo = await C.loadWallet(net, w.address); } catch (e) { S.walletInfo = null; }
}

// ---------------------------------------------------------------- state

const S = {
  view: "home", tab: "token", snap: null, snapErr: "", loading: "", f: { min: "", max: "", top: "", tags: new Set(K.DEFAULT_EXCLUDED), exclude: "", lp: false },
  list: [], removed: {}, own: "", ownErr: [], dropAsset: null, dropId: "", dropErr: "", mode: "each", value: "", rows: [], dist: null,
  route: null, routeErr: "", burn: null, sending: false, plan: null, log: [], showAll: false, facts: null, dropFacts: null,
};

function recompute() {
  if (S.tab === "token" && S.snap) {
    const d = S.snap.asset.decimals;
    const r = K.applyFilters(S.snap.holders, {
      min: S.f.min ? K.parseAmount(S.f.min, d) ?? undefined : undefined, max: S.f.max ? K.parseAmount(S.f.max, d) ?? undefined : undefined,
      top: Number(S.f.top) || 0, excludeTags: [...S.f.tags], exclude: S.f.exclude.split(/[\s,;]+/), includeLp: S.f.lp,
    });
    S.list = r.list; S.removed = r.removed;
  } else if (S.tab === "token") { S.list = []; S.removed = {}; }
  S.route = null; S.routeErr = "";
  const dd = S.dropAsset ? S.dropAsset.decimals : 0;
  if (S.tab === "own") {
    const p = K.parseList(S.own, dd); S.ownErr = p.errors;
    const v = S.mode === "own" ? null : K.parseAmount(S.value, dd);
    if (S.mode === "own") S.dist = { rows: p.rows.filter((r) => r.amount > 0n), total: p.rows.reduce((s, r) => s + r.amount, 0n), dust: 0n, skipped: p.rows.filter((r) => r.amount <= 0n).length };
    else S.dist = v ? K.distribute(p.rows.map((r) => ({ address: r.address, amount: 1n })), S.mode === "share" ? "split" : S.mode, v) : null;
    S.list = p.rows;
  } else {
    const v = K.parseAmount(S.value, dd);
    S.dist = S.dropAsset && v ? K.distribute(S.list, S.mode, v) : null;
  }
  S.rows = S.dist ? S.dist.rows : [];
  S.self = 0;
  const me = wallet();
  if (me && S.rows.some((r) => r.address === me.address)) { S.rows = S.rows.filter((r) => r.address !== me.address); S.self = 1; }
}

// ---------------------------------------------------------------- views

function render() {
  paintHeader();
  if (S.view === "about") return about();
  if (S.view === "receipt") return; // painted by its loader
  if (S.view === "claim") return claimView();
  home();
}

function tokenHead(a, snapNet = net) {
  return `<b class="fred">${esc(a.name || "Unnamed")}</b> <span class="mute">${esc(a.unit || "")} · ASA <a href="${C.assetUrl(snapNet, a.id)}" target="_blank" rel="noopener">${a.id}</a> · ${a.decimals} decimals</span>`;
}
const factList = (ck) => `<ul class="facts">${ck.facts.map((f) => `<li><span>${f.bad ? "⚠️" : "✅"}</span><span>${esc(f.text)}</span></li>`).join("")}</ul>`;

function home() {
  const a = S.snap && S.snap.asset;
  const d = a ? a.decimals : 0;
  const tagCount = {};
  if (S.snap) for (const h of S.snap.holders) for (const t of h.tags) tagCount[t] = (tagCount[t] || 0) + 1;
  const tags = Object.keys(tagCount).filter((t) => t !== "lp");
  const show = S.showAll ? S.list : S.list.slice(0, 100);
  const total = a ? a.total : 0n;
  const pct = (x) => (total > 0n ? (Number((x * 1000000n) / total) / 10000).toFixed(2) + "%" : "");
  const sumList = S.list.reduce((s, h) => s + h.amount, 0n);

  let h = `<div class="hero"><div class="fl"><img src="/brand/img/01-glow.png" alt=""><img src="/brand/img/03-body.png" alt=""><img src="/brand/img/02-arms-point.png" alt=""><img src="/brand/img/04-face-happy.png" alt=""></div>
    <p class="lead">Find the holders of any Algorand token, filter them, send them tokens. <b>Wallets without opt-in are covered</b>: their tokens wait in the asset inbox. You sign everything in your own wallet.</p></div>`;
  if (net.key === "testnet") h += `<div class="note warn">You are on TestNet. Tokens here have no value. Use it to try a drop before you do it for real.</div>`;
  const resume = pendingPlan();
  if (resume && !S.plan) h += `<div class="note warn">An unfinished drop was found in this browser (${resume.rows.filter((r) => r.status !== "sent").length} of ${resume.rows.length} wallets still open, ${esc(resume.assetName)}). <a href="#" id="resume">Continue it</a> · <a href="#" id="forget">Forget it</a></div>`;

  // ---- 1 snapshot
  h += `<section class="panel" id="p-snap"><h2><span class="step">1</span>Who gets it</h2>
    <div class="tabs"><button data-tab="token" class="${S.tab === "token" ? "on" : ""}">Holders of a token</button><button data-tab="own" class="${S.tab === "own" ? "on" : ""}">My own list</button></div>`;
  if (S.tab === "token") {
    h += `<div class="row"><div style="flex:1;min-width:200px;max-width:320px"><label for="aid">Token ID (ASA ID)</label><input type="text" id="aid" inputmode="numeric" placeholder="e.g. ${K.FLOOP_ID}" value="${a ? a.id : esc(S.aid || "")}"></div>
      <button class="btn main" id="load" style="align-self:flex-end">${S.loading ? esc(S.loading) : "Load holders"}</button>
      ${net.key === "mainnet" ? `<button class="btn" id="try" style="align-self:flex-end">Try with $FLOOP</button>` : ""}</div>`;
    if (S.snapErr) h += `<div class="note bad">${esc(S.snapErr)}</div>`;
    if (S.snap) {
      const src = S.snap.source === "qwoop" ? "qwoop.fun API (token is on the curve)" : "Algorand chain, round " + S.snap.round.toLocaleString("en-US");
      h += `<div style="margin-top:14px">${tokenHead(a)}</div>
        <div class="kpis"><div class="kpi"><b>${S.snap.holders.length.toLocaleString("en-US")}${S.snap.capped ? "+" : ""}</b><span>wallets with a balance</span></div>
          <div class="kpi"><b>${S.list.length.toLocaleString("en-US")}</b><span>after your filters</span></div>
          <div class="kpi"><b>${K.shortAmount(sumList, d)}</b><span>${esc(a.unit)} held by them (${pct(sumList)})</span></div></div>
        <div class="small mute">Source: ${src} · ${new Date(S.snap.at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</div>`;
      if (S.snap.capped) h += `<div class="note warn">${S.snap.source === "qwoop" ? "The qwoop API lists the 100 biggest holders. Smaller holders are missing until the token graduates." : "This token has very many holders. Only the first " + S.snap.holders.length.toLocaleString("en-US") + " were loaded. Set a minimum balance to work with the big ones."}</div>`;
      if (S.snap.source === "qwoop") h += `<div class="note">This token is still on the qwoop.fun curve. Holders keep their balance inside the qwoop contract, so the token itself cannot be sent around yet. You can still send these holders any other token.</div>`;
      if (S.facts) h += `<h3>Safety facts ${S.facts.flags ? `<span class="chip warn">${S.facts.flags} to look at</span>` : `<span class="chip ok">nothing flagged</span>`}</h3>${factList(S.facts)}
        ${net.key === "mainnet" ? `<div class="small"><a href="${esc(CFG.terminal || "https://terminal.flooplabs.com")}/t/${a.id}" target="_blank" rel="noopener">Full check, chart and trades on floop terminal ↗</a></div>` : ""}`;
      h += `<h3>Filters</h3><div class="grid">
          <div><label for="fmin">Minimum balance (${esc(a.unit)})</label><input type="text" id="fmin" inputmode="decimal" value="${esc(S.f.min)}" placeholder="no minimum"></div>
          <div><label for="fmax">Maximum balance</label><input type="text" id="fmax" inputmode="decimal" value="${esc(S.f.max)}" placeholder="no maximum"></div>
          <div><label for="ftop">Only the biggest</label><input type="text" id="ftop" inputmode="numeric" value="${esc(S.f.top)}" placeholder="all wallets"></div></div>
        <div style="margin-top:10px"><span class="small mute">Leave out:</span><br>${tags.length ? tags.map((t) => `<label class="chk"><input type="checkbox" data-tag="${t}" ${S.f.tags.has(t) ? "checked" : ""}>${esc(K.TAG_TEXT[t] || t)} <small>(${tagCount[t]})</small></label>`).join("") : `<span class="small mute">no special wallets found</span>`}
          ${S.snap.pool && S.snap.pool.lpAsset ? `<br><label class="chk"><input type="checkbox" id="flp" ${S.f.lp ? "checked" : ""}>Count liquidity providers of the Tinyman pool with their share of the pool</label>` : ""}</div>
        <div style="margin-top:8px"><label for="fex">Leave out these addresses (one per line)</label><textarea id="fex" placeholder="Your own wallets, exchange wallets, pools the tool did not catch…">${esc(S.f.exclude)}</textarea></div>
        <div class="note">Pools and contracts are caught by known rules (creator, reserve, Tinyman pool, burn address, rekeyed accounts among the 30 biggest). Look through the top of the list yourself before you send.</div>
        <div class="row" style="margin-top:10px"><button class="btn white" id="csv">Download CSV</button><button class="btn" id="copy">Copy addresses</button><span class="small mute" id="copied"></span></div>
        <div class="tw"><table><thead><tr><th class="l">#</th><th class="l">Wallet</th><th>Balance</th><th>Supply</th></tr></thead><tbody>
        ${show.map((x, i) => `<tr><td class="l mute">${i + 1}</td><td class="l addr"><a href="${C.addrUrl(net, x.address)}" target="_blank" rel="noopener"><span class="hide-m">${x.address.slice(0, 16)}…${x.address.slice(-6)}</span><span class="only-m" hidden>${K.shortAddr(x.address)}</span></a>${x.tags.map((t) => `<span class="chip${t === "lp" ? "" : " warn"}">${esc(K.TAG_TEXT[t] || t)}</span>`).join("")}</td><td>${K.formatAmount(x.amount, d, true)}</td><td class="mute">${pct(x.amount)}</td></tr>`).join("")}
        </tbody></table></div>${S.list.length > show.length ? `<p class="small"><a href="#" id="all">Show all ${S.list.length.toLocaleString("en-US")} wallets</a></p>` : ""}`;
    }
  } else {
    h += `<label for="own">One wallet per line. Add an amount after a comma to give each wallet its own amount.</label>
      <textarea id="own" style="min-height:140px" placeholder="ADDRESS…,100&#10;ADDRESS…,250">${esc(S.own)}</textarea>
      <div class="small mute" style="margin-top:6px">${S.list.length} wallets read${S.ownErr.length ? ` · <span class="warn">${S.ownErr.length} lines skipped (${esc(S.ownErr.slice(0, 3).join("; "))}${S.ownErr.length > 3 ? "…" : ""})</span>` : ""}</div>`;
  }
  h += `</section>`;

  // ---- 2 what to send
  const da = S.dropAsset, dd = da ? da.decimals : 0;
  const haveList = S.list.length > 0;
  h += `<section class="panel${haveList ? "" : " off"}" id="p-drop"><h2><span class="step">2</span>What they get</h2>
    <div class="row"><div style="flex:1;min-width:200px;max-width:320px"><label for="did">Token to send (ASA ID)</label><input type="text" id="did" inputmode="numeric" value="${da ? da.id : esc(S.dropId)}" placeholder="ASA ID"></div>
      <button class="btn" id="dload" style="align-self:flex-end">Use this token</button>
      ${a && S.snap.source !== "qwoop" && (!da || da.id !== a.id) ? `<button class="btn" id="dsame" style="align-self:flex-end">Same token as the snapshot</button>` : ""}</div>`;
  if (S.dropErr) h += `<div class="note bad">${esc(S.dropErr)}</div>`;
  if (da) {
    h += `<div style="margin-top:10px">${tokenHead(da)}</div>`;
    if (S.dropFacts) { const bad = S.dropFacts.filter((f) => f.bad); if (bad.length) h += `<div class="note warn">${bad.map((f) => esc(f.text)).join("<br>")}</div>`; }
    const modes = S.tab === "own" ? [["own", "Amounts from my list"], ["each", "Same amount for every wallet"], ["split", "Split a total equally"]] : [["each", "Same amount for every wallet"], ["split", "Split a total equally"], ["share", "Split a total by balance"]];
    h += `<div class="grid"><div><label for="mode">How to share it</label><select id="mode">${modes.map(([k, t]) => `<option value="${k}" ${S.mode === k ? "selected" : ""}>${t}</option>`).join("")}</select></div>
      ${S.mode === "own" ? "" : `<div><label for="val">${S.mode === "each" ? "Amount per wallet" : "Total amount"} (${esc(da.unit)})</label><input type="text" id="val" inputmode="decimal" value="${esc(S.value)}" placeholder="0"></div>`}</div>`;
    if (S.value && S.mode !== "own" && K.parseAmount(S.value, dd) == null) h += `<div class="note bad">That is not a valid amount for a token with ${dd} decimals.</div>`;
    if (S.dist && S.rows.length) {
      const mn = S.rows.reduce((m, r) => (r.amount < m ? r.amount : m), S.rows[0].amount), mx = S.rows.reduce((m, r) => (r.amount > m ? r.amount : m), S.rows[0].amount);
      h += `<div class="kpis"><div class="kpi"><b>${S.rows.length.toLocaleString("en-US")}</b><span>wallets</span></div>
        <div class="kpi"><b>${K.formatAmount(S.dist.total, dd, true)}</b><span>${esc(da.unit)} in total</span></div>
        <div class="kpi"><b>${mn === mx ? K.formatAmount(mn, dd, true) : K.shortAmount(mn, dd) + " – " + K.shortAmount(mx, dd)}</b><span>per wallet</span></div></div>`;
      if (S.self) h += `<div class="note">Your own wallet is in the list and is left out.</div>`;
      if (S.dist.skipped) h += `<div class="note">${S.dist.skipped} wallets would get less than the smallest unit of the token and are left out.</div>`;
      if (S.dist.dust > 0n) h += `<div class="small mute">${K.formatAmount(S.dist.dust, dd)} ${esc(da.unit)} stay with you because of rounding.</div>`;
      h += `<div class="row" style="margin-top:10px"><button class="btn main" id="route">${S.loading === "route" ? "Checking wallets…" : "Check wallets and network cost"}</button><button class="btn" id="pcsv">Download plan (CSV)</button><span class="small mute" id="rprog"></span></div>`;
    }
    if (S.routeErr) h += `<div class="note bad">${esc(S.routeErr)}</div>`;
    if (S.route) h += routeBox();
  } else if (haveList) h += `<p class="small mute">Enter the ID of the token you want to send. It can be the same token or any other one.</p>`;
  h += `</section>`;

  // ---- 3 send
  h += `<section class="panel${S.route ? "" : " off"}" id="p-send"><h2><span class="step">3</span>Send</h2>${sendBox()}</section>`;
  app.innerHTML = h;
  for (const e of document.querySelectorAll(".only-m")) e.hidden = innerWidth > 640;
  bindHome();
}

function routeBox() {
  const r = S.route, c = r.cost, b = S.burn;
  let h = `<h3>Route and network cost</h3><div class="kpis"><div class="kpi"><b>${c.direct}</b><span>direct (wallet opted in)</span></div><div class="kpi"><b>${c.inbox}</b><span>asset inbox (no opt-in yet)</span></div><div class="kpi"><b>${algo(c.total)}</b><span>ALGO network cost</span></div></div>
    <table class="cost" style="width:auto"><tbody>
    <tr><td>Transaction fees</td><td>${algo(c.fees)} ALGO</td></tr>
    <tr><td>Minimum balances for ${c.inbox} inbox sends</td><td>${algo(c.mbr)} ALGO</td></tr>
    ${c.routerOptIn ? `<tr><td>First send of this token through the inbox router (once, ever)</td><td>${algo(c.routerOptIn)} ALGO</td></tr>` : ""}
    <tr class="sum"><td>Goes to the Algorand network</td><td>${algo(c.total)} ALGO</td></tr>
    <tr><td>Fee for floop drop</td><td>0 ALGO</td></tr></tbody></table>
    <div class="note">A wallet that has never used the asset inbox costs about 0.23 ALGO: the network locks it as minimum balance for the inbox. Direct sends cost 0.001 ALGO. ${c.groups} signing steps of up to 16 transactions.</div>`;
  if (c.inbox) h += `<div class="small mute">Inbox receivers claim in Pera (Asset Inbox) or on <a href="${withNet("/claim")}">the claim page</a>. They need about 0.2 ALGO of their own to opt in and claim.</div>`;
  if (b) {
    if (!b.required) h += `<div class="note ok">${b.reason === "off" ? "Free. During the beta there is no burn for any size of drop." : `Free. Drops to ${CFG.burn.free} wallets or fewer never need a burn.`}</div>`;
    else if (b.floop == null) h += `<div class="note warn">This drop goes to more than ${CFG.burn.free} wallets, which needs a $FLOOP burn. The price could not be read right now, try again in a moment.</div>`;
    else h += `<div class="note">More than ${CFG.burn.free} wallets: this drop burns <b>${K.formatAmount(b.floop, b.decimals, true)} ${esc(b.unit)}</b> from your wallet${b.algo ? ` (about ${b.algo.toFixed(2)} ALGO)` : ""}. The tokens go straight to the ARC-54 burn app. Nobody receives them.</div>`;
  }
  return h;
}

function sendBox() {
  if (!S.route) return `<p class="small mute">Finish steps 1 and 2 first.</p>`;
  if (!canSend()) return `<div class="note">Sending is not switched on yet on ${net.name}. Snapshot, filters, preview and CSV work today.${allowTest && net.key === "mainnet" && CFG.send && CFG.send.testnet ? " You can try a full drop on TestNet (switch at the top)." : ""}</div>`;
  const w = wallet(), wi = S.walletInfo, da = S.dropAsset, p = S.plan;
  if (p) return progressBox();
  if (!w) return `<p>Connect the wallet that holds the tokens.</p><button class="btn main" id="wopen">Connect wallet</button>`;
  const need = S.dist.total, have = wi ? (wi.assets.find((x) => x.id === da.id) || {}).amount ?? null : null;
  const spare = wi ? wi.algo - wi.min : 0n, cost = BigInt(S.route.cost.total) + (S.burn && S.burn.optIn ? 103000n : 0n) + (S.burn && S.burn.required ? 1000n : 0n);
  const problems = [];
  if (!wi) problems.push("Could not read your wallet. Try again.");
  else {
    if (have == null) problems.push(`Your wallet has not opted in to ${da.unit || "this token"}.`);
    else if (have < need) problems.push(`Your wallet holds ${K.formatAmount(have, da.decimals, true)} ${da.unit}, the drop needs ${K.formatAmount(need, da.decimals, true)}.`);
    if (spare < cost) problems.push(`Your wallet has ${algo(spare)} ALGO free, the network cost is ${algo(cost)} ALGO.`);
    if (wi.rekeyed) problems.push("This account is rekeyed. Sign with the wallet that holds the signing key.");
    if (S.burn && S.burn.required) {
      if (S.burn.floop == null) problems.push("The $FLOOP burn amount is not known yet. Check wallets again.");
      else { const fb = (wi.assets.find((x) => x.id === S.burn.asset) || {}).amount || 0n; if (fb < S.burn.floop) problems.push(`The burn needs ${K.formatAmount(S.burn.floop, S.burn.decimals, true)} ${S.burn.unit} in your wallet, it holds ${K.formatAmount(fb, S.burn.decimals, true)}.`); }
    }
  }
  return `<p>Sender: <span class="addr">${K.shortAddr(w.address)}</span> on <b>${net.name}</b>. ${S.rows.length} wallets get ${K.formatAmount(need, da.decimals, true)} ${esc(da.unit)}.</p>
    ${problems.map((x) => `<div class="note bad">${esc(x)}</div>`).join("")}
    <div class="note">Your wallet will ask you to sign in ${Math.ceil((S.route.cost.groups) / 4)} rounds. Read each request. Sent tokens cannot be taken back. Leave this tab open until it is done; if it closes, open the page again and continue.</div>
    <label class="chk"><input type="checkbox" id="sure"> I checked the list, the token and the amounts.</label><br>
    <button class="btn main" id="go" ${problems.length ? "disabled" : ""} style="margin-top:8px">Start the drop</button>`;
}

function progressBox() {
  const p = S.plan, done = p.rows.filter((r) => r.status === "sent").length, failed = p.rows.filter((r) => r.status === "failed").length;
  const link = withNet(`/d/${p.sender}-${p.id}`);
  const fin = done === p.rows.length;
  return `<div class="bar"><i style="width:${(done / p.rows.length) * 100}%"></i></div>
    <p><b>${done}</b> of ${p.rows.length} wallets done${failed ? ` · <span class="red">${failed} failed</span>` : ""}${fin ? " · <span class=\"mint\">drop complete</span>" : ""}</p>
    ${S.sendErr ? `<div class="note bad">${esc(S.sendErr)}</div>` : ""}
    <div class="row">${!S.sending && !fin ? `<button class="btn main" id="cont">Continue</button>` : ""}${S.sending ? `<span class="mute">${esc(S.sendMsg || "Working…")}</span>` : ""}
      <a class="btn white" href="${link}" target="_blank" rel="noopener">Public drop page</a><button class="btn" id="rcsv">Download result (CSV)</button>${!S.sending ? `<button class="btn" id="newdrop">${fin ? "New drop" : "Stop and discard"}</button>` : ""}</div>
    <div class="log">${esc(S.log.slice(-40).join("\n"))}</div>`;
}

// ---------------------------------------------------------------- home actions

function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" })); a.download = name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const later = (fn, ms = 350) => { let t; return (...x) => { clearTimeout(t); t = setTimeout(() => fn(...x), ms); }; };
function keepFocus(id, fn) { fn(); const el = document.getElementById(id); if (el) { el.focus(); const v = el.value; if (el.setSelectionRange && el.type !== "select-one") el.setSelectionRange(v.length, v.length); } }

async function loadSnap(id) {
  if (!/^\d{1,19}$/.test(String(id).trim())) { S.snapErr = "Enter the numeric ASA ID of the token."; return render(); }
  S.snapErr = ""; S.loading = "Loading…"; S.snap = null; S.facts = null; S.aid = String(id).trim(); S.f.lp = false; S.showAll = false; recompute(); render();
  try {
    S.snap = await C.loadSnapshot(net, Number(S.aid), { onProgress: (n) => { const b = $("#load"); if (b) b.textContent = n.toLocaleString("en-US") + " wallets…"; } });
    S.facts = C.safetyFacts(S.snap);
    history.replaceState(null, "", withNet("/?asset=" + S.aid));
  } catch (e) { S.snapErr = e.message || String(e); }
  S.loading = ""; recompute(); render();
}

async function loadDrop(id) {
  if (!/^\d{1,19}$/.test(String(id).trim())) { S.dropErr = "Enter the numeric ASA ID of the token you want to send."; return render(); }
  S.dropErr = ""; S.dropId = String(id).trim();
  try {
    const a = await C.loadAsset(net, Number(S.dropId));
    if (!a) throw new Error("Asset not found on " + net.name);
    if (a.deleted) throw new Error("This asset was deleted");
    S.dropAsset = a;
    S.dropFacts = [
      { bad: !!a.clawback, text: "This token has clawback: its clawback address can take it back from any wallet." },
      { bad: !!a.freeze, text: "This token has a freeze address: receivers can be frozen." },
      { bad: a.defaultFrozen, text: "This token is frozen by default: receivers cannot move it until they are unfrozen, and sends may fail." },
    ];
    if (S.tab === "own" && S.mode === "share") S.mode = "each";
  } catch (e) { S.dropAsset = null; S.dropErr = e.message || String(e); }
  recompute(); render();
}

async function checkRoute() {
  if (!S.rows.length || S.loading) return;
  S.loading = "route"; S.routeErr = ""; S.route = null; render();
  try {
    const w = wallet();
    const { infos, routerOptedIn } = await C.sendInfo(net, algod, S.dropAsset.id, S.rows.map((r) => r.address), { sender: w ? w.address : undefined, onProgress: (a, b) => { const e = $("#rprog"); if (e) e.textContent = `${a} / ${b}`; } });
    for (const r of S.rows) r.route = infos.get(r.address).optedIn ? "direct" : "inbox";
    S.route = { infos, routerOptedIn, cost: K.networkCost(S.rows.map((r) => infos.get(r.address)), routerOptedIn) };
    S.burn = await burnFor(S.rows.length);
    if (w) await refreshWallet();
  } catch (e) { S.routeErr = "Could not check the wallets: " + (e.message || e); }
  S.loading = ""; render();
}

/** What this drop has to burn. Off until the switch is set; on TestNet a stand-in token can be configured to try the path. */
async function burnFor(n) {
  const b = CFG.burn || {};
  if (net.key === "testnet") {
    if (!b.testAsset) return { required: false, reason: "off", floop: 0n };
    const a = await C.loadAsset(net, b.testAsset).catch(() => null);
    if (!a) return { required: false, reason: "off", floop: 0n };
    const q = K.burnQuote(n, { ...b, on: true, mode: "fixed", floopPer: b.floopPer || 1, floopMin: b.floopMin || 0 }, null);
    const floop = q.required ? (q.floop / 10n ** BigInt(K.FLOOP_DECIMALS)) * 10n ** BigInt(a.decimals) : 0n;
    return { ...q, floop, asset: a.id, decimals: a.decimals, unit: a.unit || "test token", algo: null };
  }
  if (!b.on) return { required: false, reason: "off", floop: 0n };
  let price = null;
  if (n > (b.free ?? 50)) { try { price = C.poolPrice(await C.loadPool(net, K.FLOOP_ID), K.FLOOP_DECIMALS); } catch (e) { price = null; } }
  const q = K.burnQuote(n, b, price);
  return { ...q, asset: K.FLOOP_ID, decimals: K.FLOOP_DECIMALS, unit: "FLOOP" };
}

function bindHome() {
  const on = (id, ev, fn) => { const e = document.getElementById(id); if (e) e[ev] = fn; };
  for (const b of document.querySelectorAll(".tabs button[data-tab]")) b.onclick = () => { S.tab = b.dataset.tab; if (S.tab === "own") S.mode = "own"; if (S.tab === "token" && S.mode === "own") S.mode = "each"; recompute(); render(); };
  on("load", "onclick", () => loadSnap($("#aid").value));
  on("aid", "onkeydown", (e) => { if (e.key === "Enter") loadSnap($("#aid").value); });
  on("try", "onclick", () => loadSnap(K.FLOOP_ID));
  const filt = (id, key) => on(id, "oninput", later(() => keepFocus(id, () => { S.f[key] = document.getElementById(id).value; recompute(); render(); })));
  filt("fmin", "min"); filt("fmax", "max"); filt("ftop", "top"); filt("fex", "exclude");
  for (const c of document.querySelectorAll("input[data-tag]")) c.onchange = () => { c.checked ? S.f.tags.add(c.dataset.tag) : S.f.tags.delete(c.dataset.tag); recompute(); render(); };
  on("flp", "onchange", async (e) => { S.f.lp = e.target.checked; if (S.f.lp && !S.snap.lpLoaded) { try { await C.addLiquidityProviders(net, S.snap); } catch (err) { S.snapErr = "Could not load liquidity providers."; S.f.lp = false; } } recompute(); render(); });
  on("csv", "onclick", () => download(`floop-drop-snapshot-${S.snap.asset.id}-round-${S.snap.round}.csv`, K.snapshotCsv(S.snap, S.list)));
  on("copy", "onclick", async () => { try { await navigator.clipboard.writeText(S.list.map((x) => x.address).join("\n")); $("#copied").textContent = S.list.length + " addresses copied"; } catch (e) { $("#copied").textContent = "Copy is blocked in this browser, use the CSV."; } });
  on("all", "onclick", (e) => { e.preventDefault(); S.showAll = true; render(); });
  on("own", "oninput", later(() => keepFocus("own", () => { S.own = $("#own").value; recompute(); render(); }), 500));
  on("dload", "onclick", () => loadDrop($("#did").value));
  on("did", "onkeydown", (e) => { if (e.key === "Enter") loadDrop($("#did").value); });
  on("dsame", "onclick", () => loadDrop(S.snap.asset.id));
  on("mode", "onchange", (e) => { S.mode = e.target.value; recompute(); render(); });
  on("val", "oninput", later(() => keepFocus("val", () => { S.value = $("#val").value; recompute(); render(); })));
  on("route", "onclick", checkRoute);
  on("pcsv", "onclick", () => download(`floop-drop-plan-${S.dropAsset.id}.csv`, K.planCsv(S.rows, S.dropAsset.decimals, S.snap && S.tab === "token" ? S.snap.asset.decimals : 0)));
  on("wopen", "onclick", pickWallet);
  on("go", "onclick", startDrop);
  on("cont", "onclick", () => runDrop());
  on("rcsv", "onclick", () => download(`floop-drop-${S.plan.id}.csv`, K.planCsv(S.plan.rows.map((r) => ({ ...r, status: r.status === "failed" && r.error ? "failed: " + r.error : r.status, amount: BigInt(r.amount), held: BigInt(r.held || 0) })), S.plan.decimals, S.plan.heldDecimals || 0)));
  on("newdrop", "onclick", () => { const open = S.plan.rows.some((r) => r.status !== "sent"); if (open && !confirm("Discard the rest of this drop? Wallets that already got their tokens keep them.")) return; store.del(planKey()); S.plan = null; S.log = []; S.sendErr = ""; S.route = null; render(); });
  on("resume", "onclick", async (e) => { e.preventDefault(); await resumePlan(); });
  on("forget", "onclick", (e) => { e.preventDefault(); if (confirm("Forget the unfinished drop? Wallets that already got their tokens keep them.")) { store.del(planKey()); render(); } });
}

// ---------------------------------------------------------------- sending

const planKey = () => "floop-drop-plan-" + net.key;
const pendingPlan = () => { const p = store.get(planKey()); return p && p.rows && p.rows.some((r) => r.status !== "sent") ? p : null; };
const savePlan = () => store.set(planKey(), S.plan);
const log = (m) => { S.log.push(new Date().toISOString().slice(11, 19) + "  " + m); const e = $(".log"); if (e) { e.textContent = S.log.slice(-40).join("\n"); e.scrollTop = e.scrollHeight; } };
const status = (m) => { S.sendMsg = m; log(m); if (S.view === "home") { const sec = $("#p-send"); if (sec) { sec.innerHTML = `<h2><span class="step">3</span>Send</h2>` + progressBox(); bindHome(); } } };

async function startDrop() {
  if (!$("#sure").checked) return alert("Tick the box first: check the list, the token and the amounts.");
  const w = wallet(), da = S.dropAsset;
  S.plan = {
    v: 1, id: K.newDropId(), net: net.key, sender: w.address, asset: da.id, assetName: da.unit || da.name || String(da.id), decimals: da.decimals,
    snapAsset: S.tab === "token" && S.snap ? S.snap.asset.id : 0, heldDecimals: S.tab === "token" && S.snap ? S.snap.asset.decimals : 0, snapRound: S.tab === "token" && S.snap ? S.snap.round : 0,
    mode: S.mode, total: S.dist.total.toString(), setup: false, burn: S.burn && S.burn.required ? { asset: S.burn.asset, amount: S.burn.floop.toString() } : null,
    rows: S.rows.map((r) => ({ address: r.address, amount: r.amount.toString(), held: (r.held || 0n).toString(), route: r.route, status: "todo", txid: "" })),
  };
  S.log = []; S.sendErr = ""; savePlan();
  await runDrop();
}

async function resumePlan() {
  const p = pendingPlan(); if (!p) return;
  if (!canSend()) return alert("Sending is not switched on.");
  const w = wallet();
  if (!w) { pickWallet(); return; }
  if (w.address !== p.sender) return alert("This drop was started with " + K.shortAddr(p.sender) + ". Connect that wallet to continue.");
  S.plan = p; S.route = S.route || { cost: { groups: 0 }, infos: new Map() }; S.log = []; S.sendErr = "";
  render(); await runDrop();
}

/** Marks rows the chain already shows as paid. Guards against sending twice after a reload or a lost answer. */
async function syncWithChain() {
  const p = S.plan;
  const rec = await C.loadReceipt(net, p.sender, p.id);
  const paid = new Map(rec.transfers.map((t) => [t.to, t]));
  let fixed = 0;
  for (const r of p.rows) { const t = paid.get(r.address); if (t && r.status !== "sent") { r.status = "sent"; r.txid = t.txid; r.route = t.route === "direct" ? "direct" : "inbox"; fixed++; } }
  if (rec.manifest) p.setup = true;
  if (fixed) log(`${fixed} wallets were already paid on chain, marked as done`);
  savePlan();
  return rec;
}

async function runDrop() {
  const p = S.plan, w = wallet();
  if (!p || S.sending) return;
  if (!w || w.address !== p.sender) { S.sendErr = "Connect the wallet " + K.shortAddr(p.sender) + " to continue."; return render(); }
  S.sending = true; S.sendErr = ""; render();
  window.onbeforeunload = () => "A drop is being sent.";
  try {
    for (const r of p.rows) if (r.status === "failed") r.status = "todo"; // a new run gives set-aside wallets another try
    status("Checking what is already on chain…");
    await syncWithChain();
    if (!p.setup) {
      status("Step 1: the public record of this drop" + (p.burn ? " and the burn" : "") + ". Sign in your wallet…");
      const sp = await algod.getTransactionParams().do();
      const todo = p.rows.filter((r) => r.status !== "sent");
      const probe = await C.sendInfo(net, algod, p.asset, todo.slice(0, 1).map((r) => r.address), { sender: p.sender });
      const txns = [C.manifestTxn(p.sender, sp, p.id, { v: 1, asset: p.asset, snap: p.snapAsset, round: p.snapRound, n: p.rows.length, total: p.total, mode: p.mode, burn: p.burn ? p.burn.amount : "0", tool: "floop drop " + K.VERSION })];
      if (!probe.routerOptedIn && p.rows.some((r) => r.route === "inbox")) txns.push(...C.routerOptInTxns(net, p.sender, sp, p.asset, p.id));
      if (p.burn && BigInt(p.burn.amount) > 0n) txns.push(...await C.burnTxns(net, algod, p.sender, sp, p.burn.asset, BigInt(p.burn.amount), p.id));
      C.groupUp(txns);
      const sim = await C.simulate(algod, txns);
      if (!sim.ok) throw new Error("The node rejected the first step: " + sim.error);
      const signed = await w.sign([txns]);
      await C.sendGroup(net, algod, signed);
      p.setup = true; savePlan(); log("Drop record confirmed: " + C.txId(txns[0]));
    }
    for (let round = 0; round < 10000; round++) {
      const todo = p.rows.filter((r) => r.status === "todo");
      if (!todo.length) break;
      const batch = todo.slice(0, 64);
      status(`Checking the next ${batch.length} wallets…`);
      const { infos } = await C.sendInfo(net, algod, p.asset, batch.map((r) => r.address), { sender: p.sender });
      for (const r of batch) r.route = infos.get(r.address).optedIn ? "direct" : "inbox";
      const groups = K.planGroups(batch).slice(0, 4);
      const sp = await algod.getTransactionParams().do();
      const built = [];
      for (const g of groups) {
        // a wallet the node refuses (frozen, closed, asset rules) is set aside so it cannot hold up the others
        let txns = null;
        while (g.rows.length) {
          const rows = g.rows.map((r) => ({ address: r.address, amount: BigInt(r.amount) }));
          txns = C.groupUp(g.kind === "direct" ? C.directGroup(p.sender, sp, p.asset, rows, p.id) : C.inboxGroup(net, p.sender, sp, p.asset, rows, infos, p.id));
          const sim = await C.simulate(algod, txns);
          if (sim.ok) break;
          const off0 = g.kind === "inbox" && txns.length === g.rows.length * 2 + 1 ? 1 : 0;
          const at = sim.failedAt && sim.failedAt.length ? Number(sim.failedAt[0]) : -1;
          const idx = g.kind === "direct" ? at : Math.floor((at - off0) / 2);
          if (/overspend|underflow on subtracting \d+ from sending account/i.test(sim.error) || at < off0 || !g.rows[idx]) throw new Error("The node would reject a group: " + sim.error);
          const bad = g.rows.splice(idx, 1)[0];
          bad.status = "failed"; bad.txid = ""; bad.error = sim.error.slice(0, 200);
          log(`Set aside ${K.shortAddr(bad.address)}: ${sim.error.slice(0, 140)}`);
          txns = null;
        }
        if (!txns) continue;
        // which transaction carries each row
        const off = g.kind === "inbox" && txns.length === g.rows.length * 2 + 1 ? 1 : 0;
        g.rows.forEach((r, i) => { r._tx = C.txId(g.kind === "direct" ? txns[i] : txns[off + i * 2 + 1]); });
        built.push({ g, txns });
      }
      savePlan();
      if (!built.length) continue;
      const count = built.reduce((s, b) => s + b.g.rows.length, 0);
      status(`Sign in your wallet: ${count} wallets in ${built.length} groups…`);
      const signed = await w.sign(built.map((b) => b.txns));
      let at = 0;
      for (const b of built) {
        const part = signed.slice(at, at + b.txns.length); at += b.txns.length;
        status(`Sending to ${b.g.rows.length} wallets (${b.g.kind})…`);
        try {
          await C.sendGroup(net, algod, part);
          for (const r of b.g.rows) { r.status = "sent"; r.txid = r._tx; delete r._tx; }
          savePlan(); log(`Confirmed: ${b.g.rows.length} wallets (${b.g.kind})`);
        } catch (e) {
          savePlan();
          // the answer may be lost while the group still went through: look at the chain before anything is sent again
          await new Promise((r) => setTimeout(r, 6000));
          await syncWithChain();
          if (b.g.rows.some((r) => r.status !== "sent")) throw new Error("A group was not confirmed: " + (e.message || e));
        }
      }
      for (const r of p.rows) delete r._tx;
    }
    const left = p.rows.filter((r) => r.status === "failed").length;
    status(left ? `Done, except ${left} wallets the network refused. They are marked in the CSV. Continue tries them again.` : "Done. Every wallet in the list has been paid.");
  } catch (e) {
    const m = e && e.message ? e.message : String(e);
    S.sendErr = /cancel|reject|denied|closed/i.test(m) ? "Signing was cancelled. Nothing was sent in this step. Press Continue when you are ready." : m + " Press Continue to try again. Wallets that are already paid are never paid twice.";
    log("Stopped: " + m);
  }
  for (const r of p.rows) delete r._tx;
  savePlan();
  S.sending = false; window.onbeforeunload = null;
  await refreshWallet(); render();
}

// ---------------------------------------------------------------- public drop page (read back from the chain)

async function receiptView(sender, id) {
  S.view = "receipt"; paintHeader();
  app.innerHTML = `<section class="panel"><h2>Drop ${esc(id)}</h2><p class="mute">Reading the chain…</p></section>`;
  try {
    const rec = await C.loadReceipt(net, sender, id);
    if (!rec.transfers.length && !rec.manifest) { app.innerHTML = `<section class="panel"><h2>Drop ${esc(id)}</h2><div class="note warn">Nothing found on ${net.name} for this link yet. A fresh drop needs a few seconds to show up.</div><a class="btn" href="${location.href}">Reload</a></section>`; return; }
    const assetId = rec.manifest ? rec.manifest.asset : rec.transfers[0].asset;
    const a = (await C.loadAsset(net, assetId).catch(() => null)) || { id: assetId, name: "", unit: "", decimals: 0 };
    const total = rec.transfers.reduce((s, t) => s + t.amount, 0n);
    const inbox = rec.transfers.filter((t) => t.route === "inbox").length;
    const m = rec.manifest, planned = m ? Number(m.n) : 0;
    const burn = rec.burns.reduce((s, b) => s + b.amount, 0n);
    const when = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "");
    let h = `<section class="panel"><h2>Drop ${esc(id)}</h2><div>${tokenHead(a)}</div>
      <div class="kpis"><div class="kpi"><b>${rec.transfers.length.toLocaleString("en-US")}${planned && planned !== rec.transfers.length ? ` <span class="mute small">of ${planned}</span>` : ""}</b><span>wallets paid</span></div>
        <div class="kpi"><b>${K.formatAmount(total, a.decimals, true)}</b><span>${esc(a.unit)} sent</span></div>
        <div class="kpi"><b>${rec.transfers.length - inbox} / ${inbox}</b><span>direct / asset inbox</span></div>
        ${burn > 0n ? `<div class="kpi"><b>${K.formatAmount(burn, K.FLOOP_DECIMALS, true)}</b><span>burned for this drop</span></div>` : ""}</div>
      <p class="small">Sent by <a class="addr" href="${C.addrUrl(net, sender)}" target="_blank" rel="noopener">${K.shortAddr(sender)}</a> on ${net.name}${rec.first ? ", " + when(rec.first) : ""}.
        ${m && m.snap ? `Snapshot: holders of ASA <a href="${C.assetUrl(net, m.snap)}" target="_blank" rel="noopener">${Number(m.snap)}</a>${m.round ? " at round " + Number(m.round).toLocaleString("en-US") : ""}.` : ""}
        ${m ? `<a href="${C.txUrl(net, m.txid)}" target="_blank" rel="noopener">Drop record ↗</a>` : ""} ${rec.burns.map((b) => `<a href="${C.txUrl(net, b.txid)}" target="_blank" rel="noopener">Burn transaction ↗</a>`).join(" ")}</p>
      ${planned && rec.transfers.length < planned ? `<div class="note warn">This drop is not complete yet: ${planned - rec.transfers.length} wallets are still open.</div>` : ""}
      <div class="note">This page is read live from the Algorand chain. floop drop stores nothing. Everything here can be checked in any explorer.</div>
      <div class="row"><button class="btn white" id="dcsv">Download CSV</button><button class="btn" id="dlink">Copy link</button>${inbox ? `<a class="btn" href="${withNet("/claim")}">Claim from the asset inbox</a>` : ""}</div>
      <div class="tw"><table><thead><tr><th class="l">#</th><th class="l">Wallet</th><th>Amount</th><th>Route</th><th>Transaction</th></tr></thead><tbody>
      ${rec.transfers.map((t, i) => `<tr><td class="l mute">${i + 1}</td><td class="l addr"><a href="${C.addrUrl(net, t.to)}" target="_blank" rel="noopener">${K.shortAddr(t.to)}</a></td><td>${K.formatAmount(t.amount, a.decimals, true)}</td><td>${t.route === "inbox" ? `<span class="chip">asset inbox</span>` : `<span class="chip ok">direct</span>`}</td><td class="addr"><a href="${C.txUrl(net, t.txid)}" target="_blank" rel="noopener">${t.txid.slice(0, 8)}… ↗</a></td></tr>`).join("")}
      </tbody></table></div></section>`;
    app.innerHTML = h;
    $("#dcsv").onclick = () => download(`floop-drop-${id}.csv`, K.toCsv(["address", "amount", "route", "holding_address", "txid", "round", "time_utc"], rec.transfers.map((t) => [t.to, K.formatAmount(t.amount, a.decimals), t.route === "inbox" ? "inbox" : "direct", t.holder, t.txid, t.round, t.time ? new Date(t.time * 1000).toISOString() : ""])));
    $("#dlink").onclick = async () => { try { await navigator.clipboard.writeText(location.href); $("#dlink").textContent = "Link copied"; } catch (e) { /* ignore */ } };
  } catch (e) { app.innerHTML = `<section class="panel"><h2>Drop</h2><div class="note bad">${esc(e.message || e)}</div></section>`; }
}

// ---------------------------------------------------------------- claim page

let claimState = { loading: false, data: null, err: "", names: new Map(), msg: "" };
async function loadClaim() {
  const w = wallet(); if (!w) return;
  claimState.loading = true; claimState.err = ""; claimView();
  try {
    const d = await C.loadInbox(net, algod, w.address);
    for (const x of d.assets) if (!claimState.names.has(x.id)) claimState.names.set(x.id, await C.loadAsset(net, x.id).catch(() => null));
    claimState.data = d; await refreshWallet();
  } catch (e) { claimState.err = e.message || String(e); }
  claimState.loading = false; claimView();
}
function claimView() {
  const w = wallet(), c = claimState;
  let h = `<section class="panel"><h2>Claim from your asset inbox</h2>
    <p class="mute">Someone sent you a token before your wallet opted in? It waits in your ARC-59 asset inbox. Pera shows it under Asset Inbox. With any other wallet you can claim it here.</p>`;
  if (!w) h += `<button class="btn main" id="wopen">Connect wallet</button>`;
  else if (c.loading) h += `<p class="mute">Looking into the inbox of ${K.shortAddr(w.address)}…</p>`;
  else if (c.err) h += `<div class="note bad">${esc(c.err)}</div><button class="btn" id="creload">Try again</button>`;
  else if (!c.data) h += `<button class="btn main" id="creload">Look into my inbox</button>`;
  else if (!c.data.assets.length) h += `<div class="note">Nothing is waiting for ${K.shortAddr(w.address)} on ${net.name}.</div><button class="btn" id="creload">Check again</button>`;
  else {
    h += `<div class="tw"><table><thead><tr><th class="l">Token</th><th>Amount</th><th></th></tr></thead><tbody>${c.data.assets.map((x) => { const a = c.names.get(x.id) || { name: "", unit: "", decimals: 0 }; return `<tr><td class="l"><b>${esc(a.name || "ASA " + x.id)}</b> <span class="mute">${esc(a.unit)} · <a href="${C.assetUrl(net, x.id)}" target="_blank" rel="noopener">${x.id}</a></span>${a.clawback || a.freeze ? `<span class="chip warn">clawback / freeze</span>` : ""}</td><td>${K.formatAmount(x.amount, a.decimals, true)}</td><td><button class="btn main" data-claim="${x.id}">Claim</button></td></tr>`; }).join("")}</tbody></table></div>
      <div class="note">Only claim tokens you know. Claiming opts your wallet in to the token (0.1 ALGO stays locked while you hold it) and costs about 0.004 ALGO in fees. Unknown tokens can simply stay in the inbox.</div>`;
  }
  if (c.msg) h += `<div class="note ${c.msgBad ? "bad" : "ok"}">${esc(c.msg)}</div>`;
  h += `</section>`;
  app.innerHTML = h;
  const o = $("#wopen"); if (o) o.onclick = pickWallet;
  const r = $("#creload"); if (r) r.onclick = loadClaim;
  for (const b of document.querySelectorAll("button[data-claim]")) b.onclick = async () => {
    const id = Number(b.dataset.claim); b.disabled = true; b.textContent = "Sign in your wallet…"; c.msg = "";
    try {
      const sp = await algod.getTransactionParams().do();
      const optedIn = !!(S.walletInfo && S.walletInfo.assets.some((x) => x.id === id));
      const txns = C.claimTxns(net, w.address, sp, id, { inbox: c.data.inbox, optedIn });
      const sim = await C.simulate(algod, txns);
      if (!sim.ok) throw new Error("The node would reject the claim: " + sim.error);
      const signed = await w.sign([txns]);
      await C.sendGroup(net, algod, signed);
      c.msg = "Claimed. The token is in your wallet now."; c.msgBad = false;
    } catch (e) { c.msg = "Claim did not go through: " + (e.message || e); c.msgBad = true; }
    await loadClaim();
  };
  if (w && !c.data && !c.loading && !c.err) loadClaim();
}

// ---------------------------------------------------------------- about

function about() {
  const b = CFG.burn || {};
  app.innerHTML = `<section class="panel"><h2>How floop drop works</h2>
    <h3>1 · Snapshot</h3><p>Enter a token ID. floop drop reads every wallet that holds the token from the Algorand chain and tags the ones you usually do not want: creator, reserve, liquidity pools, the burn address, contracts. You set a minimum balance, pick who is left out and download the list as CSV. For tokens that are still on the qwoop.fun curve the holders come from the public qwoop API, because their balances live inside the qwoop contract.</p>
    <h3>2 · Preview</h3><p>Choose the token to send and how to share it: the same amount for everyone, a total split equally, or a total split by balance. Before anything is signed you see how many wallets get it directly, how many through the asset inbox, and the network cost.</p>
    <h3>3 · Send</h3><p>Wallets that opted in to the token get a normal transfer. All others get it through the ARC-59 asset inbox router, a public Algorand standard: the token waits in an inbox that only the receiver can empty. Transactions are bundled in groups of up to 16 and signed in your own wallet (Pera, Defly or Lute). floop drop is not a contract and never holds your tokens.</p>
    <h3>4 · Public record</h3><p>Every drop gets a public page with all wallets, amounts and transaction links, plus a CSV. The page is read live from the chain. floop drop has no database.</p>
    <h3>What it costs</h3><p>floop drop takes no fee. You pay the Algorand network: 0.001 ALGO per direct transfer, and about 0.23 ALGO for each wallet that gets its first asset inbox (the network locks this as minimum balance, it does not go to floop). Later sends to the same inbox are cheaper.</p>
    <p>${b.on ? `Drops to more than ${b.free ?? 50} wallets burn some $FLOOP from the sender's wallet. The tokens go straight to the ARC-54 burn app (app ${C.NETS.mainnet.burnApp}), in the same signed step, and can be checked on the drop page. Nobody receives them.` : `Right now every drop is free, whatever its size. Later, drops to more than ${b.free ?? 50} wallets will burn some $FLOOP from the sender's wallet, straight to the ARC-54 burn app. Nobody will receive those tokens.`}</p>
    <h3>Good to know</h3><ul><li>Sent tokens cannot be taken back. Check the list and the amounts first.</li><li>Receivers need about 0.2 ALGO to claim from the inbox.</li><li>Do not use drops to create holders: only send to wallets that have a reason to get the token.</li><li>The tool tags known pools and contracts, but it cannot know every one. Look at the biggest wallets yourself.</li></ul>
    <p class="small mute">Standards: <a href="https://arc.algorand.foundation/ARCs/arc-0059" target="_blank" rel="noopener">ARC-59 asset inbox router</a> (app ${net.router} on ${net.name}), <a href="https://arc.algorand.foundation/ARCs/arc-0054" target="_blank" rel="noopener">ARC-54 burn app</a>.</p>
    <a class="btn main" href="${withNet("/")}">Start a snapshot</a></section>`;
}

// ---------------------------------------------------------------- boot

async function boot() {
  const p = location.pathname;
  const m = p.match(/^\/d\/([A-Z2-7]{58})-([a-z0-9]{6,16})$/);
  S.view = m ? "receipt" : p === "/claim" ? "claim" : p === "/about" ? "about" : "home";
  for (const a of document.querySelectorAll("header a[href^='/']")) a.href = withNet(a.getAttribute("href"));
  paintHeader();
  if (m) return receiptView(m[1], m[2]);
  render();
  const lw = lastWallet();
  if (lw && lw.net === net.key && lw.id !== "lute" && (canSend() || S.view === "claim")) {
    try { const w = await connectWallet(lw.id, net, { silent: true, onDisconnect: () => { S.walletInfo = null; paintHeader(); render(); } }); if (w) { await refreshWallet(); render(); } } catch (e) { /* stay disconnected */ }
  }
  const asset = qs.get("asset");
  if (S.view === "home" && asset && /^\d{1,19}$/.test(asset)) loadSnap(asset);
}
boot();
