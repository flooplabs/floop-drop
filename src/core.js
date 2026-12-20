// floop drop: pure logic (no network, no wallet). Used by the page and by the tests.
// All token amounts are BigInt base units. Nothing here ever holds a key.

export const VERSION = "0.2.0";
export const FLOOP_ID = 3810642789;
export const FLOOP_DECIMALS = 6;
export const NOTE_APP = "floop-drop"; // ARC-2 note prefix: floop-drop:u<dropId> / floop-drop:j{"id":"<dropId>",...}
export const MAX_GROUP = 16;         // Algorand: at most 16 transactions per atomic group
export const INBOX_PER_GROUP = 7;    // 1 payment for the router + 7 x (asset transfer + router call) = 15
export const MIN_FEE = 1000;         // microALGO

// ---------------------------------------------------------------- amounts

/** "12.5" with 6 decimals -> 12500000n. Returns null when the text is not a clean number. */
export function parseAmount(text, decimals) {
  const s = String(text ?? "").trim().replace(/[\s_']/g, "").replace(/,(?=\d{3}(\D|$))/g, "").replace(",", ".");
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  const [i, f = ""] = s.split(".");
  if (f.length > decimals && /[1-9]/.test(f.slice(decimals))) return null; // more precision than the token has
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt((f.slice(0, decimals) || "").padEnd(decimals, "0") || "0");
}

/** 12500000n with 6 decimals -> "12.5" (exact, no rounding). */
export function formatAmount(units, decimals, group = false) {
  let u = BigInt(units);
  const neg = u < 0n; if (neg) u = -u;
  const base = 10n ** BigInt(decimals);
  let i = (u / base).toString();
  const f = decimals ? (u % base).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  if (group) i = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + i + (f ? "." + f : "");
}

/** Short display: 1,234,567.89 -> "1.23M". Only for labels, never for amounts that get signed. */
export function shortAmount(units, decimals) {
  const x = Number(BigInt(units)) / 10 ** decimals;
  const a = Math.abs(x);
  if (a >= 1e9) return (x / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return (x / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return (x / 1e3).toFixed(1) + "K";
  if (a >= 100) return x.toFixed(0);
  if (a >= 1) return x.toFixed(2);
  return x === 0 ? "0" : x.toPrecision(3);
}

export const isAddress = (a) => typeof a === "string" && /^[A-Z2-7]{58}$/.test(a);
export const shortAddr = (a) => (a && a.length > 12 ? a.slice(0, 5) + "…" + a.slice(-5) : a || "");

// ---------------------------------------------------------------- snapshot filters

/** Tags that are taken out of a drop by default. "rekeyed" is a hint only (often a contract or pool). */
export const DEFAULT_EXCLUDED = ["creator", "reserve", "role", "pool", "burn", "router", "curve", "contract", "rekeyed"];
export const TAG_TEXT = {
  creator: "creator", reserve: "reserve", role: "manager / freeze / clawback", pool: "liquidity pool", burn: "burn address",
  router: "asset inbox router", curve: "qwoop curve", contract: "contract", rekeyed: "rekeyed (often a contract)", lp: "liquidity provider", frozen: "frozen",
};

/**
 * holders: [{address, amount: BigInt, lp?: BigInt, tags: string[]}]
 * f: {min?: BigInt, max?: BigInt, top?: number, excludeTags?: string[], exclude?: string[], includeLp?: boolean}
 * Returns {list: [{address, amount, tags}], removed: {tag: count, below, above, manual, frozen}} sorted by amount, biggest first.
 */
export function applyFilters(holders, f = {}) {
  const exTags = new Set(f.excludeTags || DEFAULT_EXCLUDED);
  const exAddr = new Set((f.exclude || []).filter(isAddress));
  const removed = { below: 0, above: 0, manual: 0, frozen: 0 };
  let list = [];
  for (const h of holders) {
    const amount = BigInt(h.amount || 0) + (f.includeLp ? BigInt(h.lp || 0) : 0n);
    if (amount <= 0n) continue;
    if (exAddr.has(h.address)) { removed.manual++; continue; }
    const hit = (h.tags || []).find((t) => exTags.has(t));
    if (hit) { removed[hit] = (removed[hit] || 0) + 1; continue; }
    if (f.min != null && amount < f.min) { removed.below++; continue; }
    if (f.max != null && amount > f.max) { removed.above++; continue; }
    list.push({ address: h.address, amount, tags: h.tags || [] });
  }
  list.sort((a, b) => (a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : a.address < b.address ? -1 : 1));
  if (f.top && f.top > 0 && list.length > f.top) { removed.top = list.length - f.top; list = list.slice(0, f.top); }
  return { list, removed };
}

// ---------------------------------------------------------------- distribution

/**
 * mode "each":   every wallet gets `value` units
 * mode "split":  `value` units are split equally
 * mode "share":  `value` units are split by snapshot balance (rounded down, dust stays with the sender)
 * Returns {rows: [{address, amount, held}], total, dust, skipped} (wallets that would get 0 are skipped).
 */
export function distribute(recipients, mode, value) {
  const v = BigInt(value || 0);
  const n = BigInt(recipients.length);
  let rows = [];
  if (!recipients.length || v <= 0n) return { rows, total: 0n, dust: 0n, skipped: 0 };
  if (mode === "each") rows = recipients.map((r) => ({ address: r.address, amount: v, held: r.amount }));
  else if (mode === "split") rows = recipients.map((r) => ({ address: r.address, amount: v / n, held: r.amount }));
  else if (mode === "share") {
    const sum = recipients.reduce((s, r) => s + r.amount, 0n);
    rows = recipients.map((r) => ({ address: r.address, amount: sum > 0n ? (v * r.amount) / sum : 0n, held: r.amount }));
  } else throw new Error("unknown mode " + mode);
  const before = rows.length;
  rows = rows.filter((r) => r.amount > 0n);
  const total = rows.reduce((s, r) => s + r.amount, 0n);
  const dust = mode === "each" ? 0n : v - total;
  return { rows, total, dust, skipped: before - rows.length };
}

/** Own list: one "address,amount" per line (comma, semicolon, tab or space). Duplicates are added up. */
export function parseList(text, decimals) {
  const map = new Map(), errors = [];
  String(text || "").split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith("#")) return;
    const p = t.split(/[,;\t ]+/).filter(Boolean);
    if (/^address$/i.test(p[0])) return; // header row
    if (!isAddress(p[0])) { errors.push(`line ${i + 1}: not an Algorand address`); return; }
    const amt = p.length > 1 ? parseAmount(p[1], decimals) : null;
    if (p.length > 1 && (amt == null || amt <= 0n)) { errors.push(`line ${i + 1}: bad amount`); return; }
    map.set(p[0], (map.get(p[0]) || 0n) + (amt || 0n));
  });
  return { rows: [...map].map(([address, amount]) => ({ address, amount, held: 0n })), errors };
}

// ---------------------------------------------------------------- csv

const csvCell = (v) => { const s = String(v ?? ""); return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
export function toCsv(header, rows) { return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n"; }

export function snapshotCsv(snap, list) {
  const d = snap.asset.decimals, total = BigInt(snap.asset.total || 0);
  return toCsv(["rank", "address", "amount", "percent_of_supply", "tags"], list.map((h, i) => [
    i + 1, h.address, formatAmount(h.amount, d), total > 0n ? (Number((h.amount * 1000000n) / total) / 10000).toFixed(4) : "", (h.tags || []).join(" "),
  ]));
}

export function planCsv(rows, dropDecimals, heldDecimals) {
  return toCsv(["address", "amount", "held_at_snapshot", "route", "status", "txid"], rows.map((r) => [
    r.address, formatAmount(r.amount, dropDecimals), r.held ? formatAmount(r.held, heldDecimals) : "", r.route || "", r.status || "", r.txid || "",
  ]));
}

// ---------------------------------------------------------------- network cost

/**
 * infos: per recipient {optedIn, itxns, mbr} as the ARC-59 router reports them (router opt-in share already removed).
 * Returns microALGO: {direct, inbox, fees, mbr, routerOptIn, total, groups}.
 */
export function networkCost(infos, routerOptedIn = true) {
  let direct = 0, inbox = 0, fees = 0, mbr = 0;
  for (const x of infos) {
    if (x.optedIn) { direct++; fees += MIN_FEE; }
    else { inbox++; fees += MIN_FEE /* transfer to the router */ + MIN_FEE * (1 + x.itxns) /* router call + its inner transactions */; mbr += x.mbr; }
  }
  const groups = Math.ceil(direct / MAX_GROUP) + Math.ceil(inbox / INBOX_PER_GROUP);
  const payFees = Math.ceil(inbox / INBOX_PER_GROUP) * MIN_FEE; // one payment per inbox group
  const routerOptIn = routerOptedIn || !inbox ? 0 : 100000 + 3 * MIN_FEE;
  const manifest = MIN_FEE;
  return { direct, inbox, fees: fees + payFees + manifest, mbr, routerOptIn, total: fees + payFees + manifest + mbr + routerOptIn, groups: groups + 1 };
}

// ---------------------------------------------------------------- burn price

/**
 * cfg: {on, free, mode: "algo"|"fixed", algoPer, algoMin, floopPer, floopMin}
 * price: ALGO per 1 FLOOP (number) or null when unknown.
 * Returns {required, floop: BigInt base units | null, algo: number | null, reason}.
 */
export function burnQuote(n, cfg, price) {
  const free = cfg.free ?? 50;
  if (!cfg.on) return { required: false, floop: 0n, algo: 0, reason: "off" };
  if (n <= free) return { required: false, floop: 0n, algo: 0, reason: "free" };
  if (cfg.mode === "fixed") {
    const whole = Math.max(Math.ceil(n * (cfg.floopPer || 0)), Math.ceil(cfg.floopMin || 0));
    return { required: true, floop: BigInt(whole) * 10n ** BigInt(FLOOP_DECIMALS), algo: price ? whole * price : null, reason: "fixed" };
  }
  const algo = Math.max(n * (cfg.algoPer ?? 0.035), cfg.algoMin ?? 1.4);
  if (!price || !(price > 0)) return { required: true, floop: null, algo, reason: "no_price" };
  const whole = Math.ceil(algo / price);
  return { required: true, floop: BigInt(whole) * 10n ** BigInt(FLOOP_DECIMALS), algo, reason: "algo" };
}

// ---------------------------------------------------------------- sending plan

export function newDropId() {
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = new Uint8Array(10); crypto.getRandomValues(b);
  return [...b].map((x) => abc[x % abc.length]).join("");
}
export const noteFor = (id, extra = "") => `${NOTE_APP}:u${id}${extra ? " " + extra : ""}`;
export function manifestNote(id, m) { return `${NOTE_APP}:j` + JSON.stringify({ id, ...m }); }
export const manifestPrefix = (id) => `${NOTE_APP}:j{"id":"${id}"`;

/** Splits rows into sending steps. Direct sends: 16 per group. Inbox sends: 7 per group. */
export function planGroups(rows) {
  const direct = rows.filter((r) => r.route === "direct"), inbox = rows.filter((r) => r.route === "inbox");
  const groups = [];
  for (let i = 0; i < direct.length; i += MAX_GROUP) groups.push({ kind: "direct", rows: direct.slice(i, i + MAX_GROUP) });
  for (let i = 0; i < inbox.length; i += INBOX_PER_GROUP) groups.push({ kind: "inbox", rows: inbox.slice(i, i + INBOX_PER_GROUP) });
  return groups;
}

// ---------------------------------------------------------------- receipts (read back from the chain)

const b64text = (b) => { try { return new TextDecoder().decode(Uint8Array.from(atob(b || ""), (c) => c.charCodeAt(0))); } catch (e) { return ""; } };

/**
 * txns: indexer transactions of the sender that carry this drop's note. ctx: {routerAddr, burnAddr, encodeAddress(bytes) -> string}
 * Returns {manifest, transfers: [{to, amount, asset, route: "direct"|"inbox"|"router-direct", holder, txid, round, time}], burns: [{amount, asset, txid}]}
 */
export function readReceipt(txns, id, ctx) {
  const out = { manifest: null, transfers: [], burns: [], first: 0, last: 0 };
  const seen = new Set();
  for (const t of txns || []) {
    if (seen.has(t.id)) continue; seen.add(t.id);
    const note = b64text(t.note);
    if (note.startsWith(manifestPrefix(id))) { try { out.manifest = { ...JSON.parse(note.slice(NOTE_APP.length + 2)), txid: t.id, sender: t.sender, time: t["round-time"] || 0 }; } catch (e) { /* ignore */ } continue; }
    if (!(note === noteFor(id) || note.startsWith(noteFor(id) + " "))) continue;
    const time = t["round-time"] || 0, round = t["confirmed-round"] || 0;
    if (time) { out.first = out.first ? Math.min(out.first, time) : time; out.last = Math.max(out.last, time); }
    const ax = t["asset-transfer-transaction"], ap = t["application-transaction"];
    if (ax) {
      if (ax.receiver === ctx.routerAddr) continue; // the hop into the router, the router call below carries the result
      if (ax.receiver === ctx.burnAddr && note.endsWith(" burn")) { out.burns.push({ amount: BigInt(ax.amount), asset: ax["asset-id"], txid: t.id, time }); continue; }
      if (BigInt(ax.amount) > 0n) out.transfers.push({ to: ax.receiver, holder: ax.receiver, amount: BigInt(ax.amount), asset: ax["asset-id"], route: "direct", txid: t.id, round, time });
    } else if (ap && Array.isArray(t["inner-txns"])) {
      let holder = "";
      try { const raw = Uint8Array.from(atob(ap["application-args"][1] || ""), (c) => c.charCodeAt(0)); if (raw.length === 32) holder = ctx.encodeAddress(raw); } catch (e) { /* ignore */ }
      if (!holder) continue;
      const walk = (list) => { for (const it of list || []) { const a = it["asset-transfer-transaction"]; if (a && BigInt(a.amount) > 0n) return a; const deep = walk(it["inner-txns"]); if (deep) return deep; } return null; };
      const a = walk(t["inner-txns"]);
      if (a) out.transfers.push({ to: holder, holder: a.receiver, amount: BigInt(a.amount), asset: a["asset-id"], route: a.receiver === holder ? "router-direct" : "inbox", txid: t.id, round, time });
    }
  }
  return out;
}
