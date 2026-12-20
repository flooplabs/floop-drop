// Local preview: node test/dev.mjs [port]   (env: SEND=both TESTNET=1 BURN_ON=1 … like the Worker variables)
// Serves worker.js. Brand files come from a local folder when BRAND_DIR is set (the Worker normally proxies them).
import http from "node:http";
import fs from "node:fs";
const W = await import("../worker.js");
const mem = new Map();
globalThis.caches = { default: { match: async (k) => mem.get(k.url)?.clone(), put: async (k, r) => { mem.set(k.url, r); } } };
const env = { LAUNCHED: "1", ...process.env };
const port = Number(process.argv[2] || 8787);
const types = { png: "image/png", ttf: "font/ttf" };
http.createServer(async (req, res) => {
  let r;
  try {
    const u = new URL(req.url, "http://localhost");
    if (process.env.BRAND_DIR && u.pathname.startsWith("/brand/")) {
      const f = process.env.BRAND_DIR + u.pathname.slice(6);
      r = fs.existsSync(f) ? new Response(fs.readFileSync(f), { headers: { "content-type": types[f.split(".").pop()] || "application/octet-stream" } }) : new Response("nf", { status: 404 });
    } else r = await W.default.fetch(new Request("http://localhost:" + port + req.url, { headers: req.headers }), env, { waitUntil: () => {} });
  } catch (e) { r = new Response("dev error " + e.message, { status: 500 }); }
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, () => console.log("dev on", port));
