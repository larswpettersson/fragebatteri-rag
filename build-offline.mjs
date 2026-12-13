#!/usr/bin/env node
// Bygger dist/dokument-fragebatteri-offline.html: index.html med styles.css, scripts/ai-assist.js och app.js inbäddade.
//   node build-offline.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(here, f), "utf8");
// "</script" i ett inbäddat skript skulle avsluta taggen i förtid.
const safeJs = (s) => s.replace(/<\/script/gi, "<\\/script");

let html = read("index.html");
const replace = (tag, content) => {
  if (!html.includes(tag)) throw new Error(`Hittar inte ${tag} i index.html`);
  html = html.replace(tag, () => content);
};
replace('<link rel="stylesheet" href="styles.css">', `<style>\n${read("styles.css")}\n</style>`);
replace('<script src="scripts/ai-assist.js"></script>', `<script>\n${safeJs(read("scripts/ai-assist.js"))}\n</script>`);
replace('<script src="app.js"></script>', `<script>\n${safeJs(read("app.js"))}\n</script>`);

const out = path.join(here, "dist", "dokument-fragebatteri-offline.html");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log(`Skrev ${path.relative(here, out)} (${(html.length / 1024).toFixed(0)} kB)`);
