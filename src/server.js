// floop drop: airdrops for any Algorand token. https://drop.flooplabs.com
// Cloudflare Worker without database, cron or keys. It only serves the page: snapshots, previews and sends all happen
// in the visitor's browser, straight against a public Algorand node, and every transaction is signed in the visitor's own wallet.
//
// Settings (Worker > Settings > Variables). Nothing is needed to run the page hidden.
//   LAUNCHED=1          page is public. Without it every visitor is sent to flooplabs.com.
//   PREVIEW_KEY         (secret) open /?preview=<key> once to unlock this browser for 30 days while the page is hidden.
//   SEND                off (default) | testnet | mainnet | both : where the Send step is switched on.
//   TESTNET=1           show the network switch even when SEND is off for TestNet.
//   BURN_ON=1           drops to more than BURN_FREE wallets burn $FLOOP (only after graduation, when FLOOP can move on chain).
//   BURN_FREE           biggest drop without burn (default 50)
//   BURN_MODE           algo (default): worth BURN_ALGO_PER ALGO per wallet (default 0.035), at least BURN_ALGO_MIN (default 1.4), at the Tinyman pool price
//                       fixed: BURN_FLOOP_PER whole FLOOP per wallet, at least BURN_FLOOP_MIN
//   BURN_TEST_ASSET     TestNet only: ASA ID that stands in for FLOOP so the burn step can be tried (BURN_FLOOP_PER units per wallet)
//   REPO_URL            link to the public source code, shown in the footer
//   CSP_OFF=1           emergency switch: drop the content security policy if a wallet update needs something it blocks

const HOME = "https://flooplabs.com";
const num = (v, d) => (v != null && v !== "" && isFinite(Number(v)) ? Number(v) : d);

export function pageConfig(env) {
  const send = String(env.SEND || "off").toLowerCase();
  return {
    send: { mainnet: send === "mainnet" || send === "both", testnet: send === "testnet" || send === "both" },
    testnet: env.TESTNET === "1" || send === "testnet" || send === "both",
    burn: {
      on: env.BURN_ON === "1", free: Math.max(0, Math.floor(num(env.BURN_FREE, 50))), mode: env.BURN_MODE === "fixed" ? "fixed" : "algo",
      algoPer: num(env.BURN_ALGO_PER, 0.035), algoMin: num(env.BURN_ALGO_MIN, 1.4), floopPer: num(env.BURN_FLOOP_PER, 0), floopMin: num(env.BURN_FLOOP_MIN, 0),
      testAsset: /^\d{1,19}$/.test(env.BURN_TEST_ASSET || "") ? Number(env.BURN_TEST_ASSET) : 0,
    },
    terminal: "https://terminal.flooplabs.com",
    repo: /^https:\/\/[\w.-]+\/[\w./-]+$/.test(env.REPO_URL || "") ? env.REPO_URL : "",
  };
}

async function sha(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https:; font-src 'self' data: https:; connect-src 'self' https: wss: data: blob:; frame-src https:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
function secure(h, env) {
  if (env.CSP_OFF !== "1") h["content-security-policy"] = CSP;
  h["x-content-type-options"] = "nosniff"; h["referrer-policy"] = "strict-origin-when-cross-origin"; h["x-frame-options"] = "DENY";
  return h;
}
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" } });

export default {
  async fetch(request, env, wctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });

    // hidden until launch: only a browser with the preview key gets in
    let cookie = "";
    if (env.LAUNCHED !== "1") {
      const want = env.PREVIEW_KEY ? await sha("floop-drop|" + env.PREVIEW_KEY) : "";
      const key = url.searchParams.get("preview");
      const has = (request.headers.get("cookie") || "").split(/;\s*/).includes("fdp=" + want);
      if (want && key && key === env.PREVIEW_KEY) cookie = `fdp=${want}; Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax`;
      else if (!want || !has) return p.startsWith("/api/") ? json({ error: "not launched" }, 404) : Response.redirect(HOME, 302);
    }
    if (cookie) return new Response(null, { status: 302, headers: { location: url.origin + "/", "set-cookie": cookie } });

    if (p === "/api/config") return json({ version: VERSION, ...pageConfig(env) });

    const asset = ASSETS[p];
    if (asset) return new Response(asset[1], { headers: secure({ "content-type": asset[0], "cache-control": "public, max-age=31536000, immutable" }, env) });

    const m = p.match(/^\/brand\/(favicon\.png|fonts\/Fredoka-600\.ttf|img\/(?:01-glow|02-arms-point|03-body|04-face-happy)\.png)$/);
    if (m) {
      const cache = caches.default, key = new Request(url.origin + p);
      let r = await cache.match(key);
      if (!r) {
        const up = await fetch("https://floop-memes.pages.dev/" + m[1]).catch(() => null);
        if (!up || !up.ok) return new Response("not found", { status: 404 });
        r = new Response(up.body, { headers: { "content-type": up.headers.get("content-type") || "application/octet-stream", "cache-control": "public, max-age=86400" } });
        wctx.waitUntil(cache.put(key, r.clone()));
      }
      return r;
    }

    if (p === "/" || p === "/about" || p === "/claim" || /^\/d\/[A-Z2-7]{58}-[a-z0-9]{6,16}$/.test(p)) {
      const cfg = JSON.stringify(pageConfig(env)).replace(/</g, "\\u003c");
      const html = PAGE.replace("/*CONFIG*/{}", () => cfg);
      return new Response(html, { headers: secure({ "content-type": "text/html; charset=utf-8", "cache-control": env.LAUNCHED === "1" ? "public, max-age=120" : "no-store" }, env) });
    }
    if (p === "/robots.txt") return new Response("User-agent: *\nDisallow: /d/\n", { headers: { "content-type": "text/plain" } });
    return new Response("not found", { status: 404 });
  },
};

// ---------------------------------------------------------------- filled in by build.mjs
const VERSION = /*VERSION*/ "dev";
const ASSETS = /*ASSETS*/ {};
const PAGE = /*PAGE*/ "";
