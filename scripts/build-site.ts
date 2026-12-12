// Builds the static replay-only site (GitHub Pages): web app + recorded runs + delivery-note images.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildDashboard } from "./build-dashboard.ts";

const out = path.resolve("site");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync("web", out, { recursive: true });
cpSync("assets", path.join(out, "assets"), { recursive: true });
mkdirSync(path.join(out, "recordings"), { recursive: true });
const index = existsSync("recordings/index.json") ? JSON.parse(readFileSync("recordings/index.json", "utf8")) : [];
const published = index.filter((r: { model: string }) => r.model !== "scripted");
for (const r of published) cpSync(path.join("recordings", r.file), path.join(out, "recordings", r.file));
writeFileSync(path.join(out, "recordings", "index.json"), JSON.stringify(published, null, 1));
const repo = process.env.GITHUB_REPOSITORY;
let html = readFileSync(path.join(out, "index.html"), "utf8").replace("<head>", '<head>\n  <meta name="shiftlead-static" content="replay-only">');
if (repo) html = html.replace('href="https://github.com/"', `href="https://github.com/${repo}"`);
writeFileSync(path.join(out, "index.html"), html);
// The public dashboard shows evals only; local traces stay on the machine that produced them.
buildDashboard({ includeTraces: false, outFile: path.join(out, "dashboard.html") });
console.log(`site/ ready with ${published.length} recordings and dashboard.html`);
