// node build.mjs  ->  worker.js (one file for the Cloudflare editor or `wrangler deploy`)
// Bundles the page code (src/app.js + wallet libraries) with esbuild and puts everything into the worker.
import fs from "node:fs";
import crypto from "node:crypto";
import { build } from "esbuild";
import { VERSION } from "./src/core.js";
const here = new URL(".", import.meta.url).pathname;
const out = await build({
  entryPoints: { app: here + "src/app.js" }, bundle: true, format: "esm", splitting: true, minify: true, target: "es2020", write: false, outdir: "/js",
  entryNames: "[name]-[hash]", chunkNames: "c-[hash]", define: { global: "globalThis", "process.env.NODE_ENV": '"production"' }, legalComments: "none", logLevel: "warning",
});
const assets = {};
let entry = "";
for (const f of out.outputFiles) {
  const name = "/js/" + f.path.split("/").pop();
  assets[name] = ["text/javascript; charset=utf-8", f.text];
  if (/\/app-[A-Z0-9]+\.js$/.test(name)) entry = name;
}
if (!entry) throw new Error("no entry chunk");
let page = fs.readFileSync(here + "src/page.html", "utf8").replace('src="/js/app.js"', `src="${entry}"`);
if (!page.includes(entry)) throw new Error("entry not linked");
let s = fs.readFileSync(here + "src/server.js", "utf8");
s = s.replace('/*VERSION*/ "dev"', () => JSON.stringify(VERSION)).replace("/*ASSETS*/ {}", () => JSON.stringify(assets)).replace('/*PAGE*/ ""', () => JSON.stringify(page));
s = s.replace(/[^\x00-\x7f]/g, (c) => { const cp = c.codePointAt(0); return cp > 0xffff ? c.split("").map((u) => "\\u" + u.charCodeAt(0).toString(16).padStart(4, "0")).join("") : "\\u" + cp.toString(16).padStart(4, "0"); });
fs.writeFileSync(here + "worker.js", s);
const total = Object.values(assets).reduce((n, a) => n + a[1].length, 0);
console.log(`worker.js ${s.length} bytes, v${VERSION}, ${Object.keys(assets).length} script files (${total} bytes), entry ${entry}, sha256 ${crypto.createHash("sha256").update(s).digest("hex").slice(0, 16)}`);
