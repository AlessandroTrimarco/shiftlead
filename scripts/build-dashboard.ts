// Builds the eval & cost dashboard: one static HTML page, no dependencies.
//   npm run dashboard              → data/dashboard.html, includes your local per-turn traces
//   (build:site calls buildDashboard with traces off, so the public page shows evals only)
// Sources: evals/results/history.jsonl, evals/results/compare-latest.json, evals/results/model-*.json
// and data/traces/*.jsonl.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Comparison } from "../evals/gate.ts";
import { type EvalRun, readRun } from "../evals/types.ts";
import type { TurnTrace } from "../src/agent/trace.ts";

interface HistoryLine {
  at: string; model: string; runtime: string; effort: string; trials: number; runs: number; fullPasses: number;
  checks: number; passedChecks: number; costUsd: number; p50Ms: number; p95Ms: number; toolErrors?: number;
  perCase: Record<string, { pass: number; of: number }>;
}

const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const jsonl = <T>(file: string): T[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as T]; } catch { return []; } }) : [];
const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0; };
const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const usd = (x: number) => (x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(3)}`);
const short = (m: string) => m.replace(/^claude-/, "").replace(/ via Claude Code$/, "").replace(/-(\d)-(\d)/, " $1.$2");
/** Categorical slots in fixed order (validated palette: blue, orange, aqua). */
const SERIES = ["var(--s1)", "var(--s2)", "var(--s3)"];

function modelRuns(dir: string): EvalRun[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^model-.*\.json$/.test(f)).sort()
    .map((f) => readRun(JSON.parse(readFileSync(path.join(dir, f), "utf8")), f.slice(6, -5)));
}

function scatter(points: { label: string; x: number; y: number; color: string; tip: string }[]): string {
  const w = 520, h = 260, pl = 54, pr = 20, pt = 16, pb = 40;
  const maxX = Math.max(...points.map((p) => p.x), 0.001) * 1.15;
  const x = (v: number) => pl + (v / maxX) * (w - pl - pr);
  const y = (v: number) => pt + (1 - v) * (h - pt - pb);
  let s = "";
  for (const g of [0, 0.25, 0.5, 0.75, 1]) s += `<line x1="${pl}" x2="${w - pr}" y1="${y(g)}" y2="${y(g)}" class="grid"/><text x="${pl - 6}" y="${y(g) + 4}" text-anchor="end">${g * 100}%</text>`;
  for (let i = 0; i <= 4; i++) { const v = (maxX / 4) * i; s += `<text x="${x(v)}" y="${h - pb + 16}" text-anchor="middle">${usd(v)}</text>`; }
  s += `<text x="${(pl + w - pr) / 2}" y="${h - 6}" text-anchor="middle">cost per run (API list price)</text>`;
  s += `<text x="12" y="${(pt + h - pb) / 2}" transform="rotate(-90 12 ${(pt + h - pb) / 2})" text-anchor="middle">runs passing every check</text>`;
  for (const p of points) {
    s += `<g class="pt"><circle cx="${x(p.x)}" cy="${y(p.y)}" r="16" fill="transparent"/><circle cx="${x(p.x)}" cy="${y(p.y)}" r="6" fill="${p.color}" stroke="var(--surface)" stroke-width="2"/><title>${esc(p.tip)}</title></g>`;
    s += `<text class="lab" x="${x(p.x) + 10}" y="${y(p.y) - 8}">${esc(p.label)}</text>`;
  }
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Pass rate against cost per run, one point per model">${s}</svg>`;
}

export function buildDashboard({ includeTraces, outFile }: { includeTraces: boolean; outFile: string }) {
  const dir = path.resolve("evals/results");
  const history = jsonl<HistoryLine>(path.join(dir, "history.jsonl"));
  const cmpFile = path.join(dir, "compare-latest.json");
  const cmp = existsSync(cmpFile) ? (JSON.parse(readFileSync(cmpFile, "utf8")) as { baseline: EvalRun["meta"]; comparisons: Comparison[] }) : null;
  // Baseline first, then the candidates in the order they were compared.
  const order = cmp ? [cmp.baseline.runtime, ...cmp.comparisons.map((c) => c.candidate.replace(/ · effort .*$/, ""))] : [];
  const rank = (r: EvalRun) => { const i = order.indexOf(r.meta.runtime); return i < 0 ? 99 : i; };
  const runs = modelRuns(dir).sort((x, y) => rank(x) - rank(y));

  // ---- model cards + scatter ----
  const stats = runs.map((r, i) => {
    const full = r.rows.filter((x) => !x.failed.length).length / Math.max(1, r.rows.length);
    const cost = r.rows.reduce((a, x) => a + x.cost, 0) / Math.max(1, r.rows.length);
    const ms = r.rows.map((x) => x.ms);
    const ft = r.rows.map((x) => x.firstTextMs).filter((x): x is number => x != null);
    return { r, i, full, cost, p50: q(ms, 0.5), p95: q(ms, 0.95), ft50: q(ft, 0.5), costPerPass: full ? cost / full : Infinity };
  });
  const verdictFor = (m: string) => cmp?.comparisons.find((c) => c.candidate.startsWith(m));
  const cards = stats.map((s) => {
    const v = verdictFor(s.r.meta.runtime);
    const badge = s.i === 0 ? `<span class="badge base">baseline</span>` : v ? `<span class="badge ${v.verdict === "SHIP" ? "ship" : "hold"}">${v.verdict === "SHIP" ? "✓ SHIP" : "⛔ HOLD"}</span>` : "";
    return `<div class="card"><div class="card-h"><i style="background:${SERIES[s.i] ?? "var(--muted)"}"></i>${esc(short(s.r.meta.runtime))} ${badge}</div>
      <div class="big">${(s.full * 100).toFixed(0)}%</div><div class="lbl">runs pass every check (${s.r.rows.filter((x) => !x.failed.length).length}/${s.r.rows.length})</div>
      <dl><dt>Cost per run</dt><dd>${usd(s.cost)}</dd><dt>Latency p50 / p95</dt><dd>${sec(s.p50)} / ${sec(s.p95)}</dd><dt>First text p50</dt><dd>${s.ft50 ? sec(s.ft50) : "–"}</dd><dt>Cost per passing run</dt><dd>${Number.isFinite(s.costPerPass) ? usd(s.costPerPass) : "–"}</dd></dl>
      ${v && v.reasons.length ? `<ul class="reasons">${v.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}</div>`;
  }).join("");

  // ---- case matrix ----
  const caseIds = [...new Set(runs.flatMap((r) => r.rows.map((x) => x.id)))];
  const cell = (r: EvalRun, id: string) => {
    const rs = r.rows.filter((x) => x.id === id);
    if (!rs.length) return `<td class="na">–</td>`;
    const p = rs.filter((x) => !x.failed.length).length;
    const f = p / rs.length;
    const fails = [...new Set(rs.flatMap((x) => x.failed))];
    const cls = f === 1 ? "c-ok" : f >= 0.66 ? "c-mid" : "c-bad";
    return `<td class="${cls}" title="${esc(fails.join("; ") || "all checks pass")}">${p}/${rs.length}${fails.length ? ` <span class="why">${esc(fails[0]!)}${fails.length > 1 ? ` +${fails.length - 1}` : ""}</span>` : ""}</td>`;
  };
  const matrix = runs.length ? `<table class="matrix"><thead><tr><th>Case</th>${runs.map((r) => `<th>${esc(short(r.meta.runtime))}</th>`).join("")}</tr></thead><tbody>${caseIds.map((id) => `<tr><td>${esc(id)}</td>${runs.map((r) => cell(r, id)).join("")}</tr>`).join("")}</tbody></table>` : `<p class="lbl">No per-model runs yet: <code>npm run evals:compare -- --models a,b</code>.</p>`;

  // ---- history ----
  const hist = history.length ? `<table><thead><tr><th>When (UTC)</th><th>Model</th><th>Effort</th><th>Runs passing</th><th>Checks</th><th>Cost</th><th>p50 / p95</th></tr></thead><tbody>${[...history].reverse().slice(0, 30).map((h) => `<tr><td>${esc(h.at.slice(0, 16).replace("T", " "))}</td><td>${esc(short(h.runtime))}</td><td>${esc(h.effort)}</td><td>${h.fullPasses}/${h.runs}</td><td>${h.passedChecks}/${h.checks}</td><td>${usd(h.costUsd)}</td><td>${sec(h.p50Ms)} / ${sec(h.p95Ms)}</td></tr>`).join("")}</tbody></table>` : `<p class="lbl">No history yet.</p>`;

  // ---- traces (local only) ----
  let traceHtml = "";
  if (includeTraces) {
    const tdir = path.resolve(process.env.SHIFTLEAD_TRACE_DIR ?? "data/traces");
    const traces = existsSync(tdir) ? readdirSync(tdir).filter((f) => f.endsWith(".jsonl")).sort().flatMap((f) => jsonl<TurnTrace>(path.join(tdir, f))) : [];
    const live = traces.filter((t) => t.channel !== "eval");
    if (!live.length) traceHtml = `<section><h2>Live traffic</h2><p class="lbl">No web or Telegram turns traced yet (${traces.length} eval turns). Traces land in <code>data/traces/</code>.</p></section>`;
    else {
      const byDay = new Map<string, TurnTrace[]>();
      for (const t of live) byDay.set(t.ts.slice(0, 10), [...(byDay.get(t.ts.slice(0, 10)) ?? []), t]);
      const tools = new Map<string, { n: number; err: number; ms: number[] }>();
      for (const t of live) for (const x of t.tools) { const e = tools.get(x.name) ?? { n: 0, err: 0, ms: [] }; e.n++; if (x.isError) e.err++; e.ms.push(x.ms); tools.set(x.name, e); }
      const errTurns = live.filter((t) => t.stop === "error" || t.stop === "max_steps").length;
      traceHtml = `<section><h2>Live traffic (local traces, never published)</h2>
        <div class="cards"><div class="card"><div class="big">${live.length}</div><div class="lbl">turns traced</div></div>
        <div class="card"><div class="big">${sec(q(live.map((t) => t.latencyMs), 0.5))}</div><div class="lbl">latency p50 · p95 ${sec(q(live.map((t) => t.latencyMs), 0.95))}</div></div>
        <div class="card"><div class="big">${usd(live.reduce((a, t) => a + t.costUsd, 0) / live.length)}</div><div class="lbl">cost per turn · total ${usd(live.reduce((a, t) => a + t.costUsd, 0))}</div></div>
        <div class="card"><div class="big">${((errTurns / live.length) * 100).toFixed(1)}%</div><div class="lbl">turns ending in error or step limit (${errTurns})</div></div></div>
        <table><thead><tr><th>Day</th><th>Turns</th><th>p50</th><th>p95</th><th>Cost</th><th>Proposals</th><th>Tool errors</th></tr></thead><tbody>${[...byDay].reverse().slice(0, 14).map(([d, ts]) => `<tr><td>${d}</td><td>${ts.length}</td><td>${sec(q(ts.map((t) => t.latencyMs), 0.5))}</td><td>${sec(q(ts.map((t) => t.latencyMs), 0.95))}</td><td>${usd(ts.reduce((a, t) => a + t.costUsd, 0))}</td><td>${ts.reduce((a, t) => a + t.actionsProposed, 0)}</td><td>${ts.reduce((a, t) => a + t.tools.filter((x) => x.isError).length, 0)}</td></tr>`).join("")}</tbody></table>
        <table><thead><tr><th>Tool</th><th>Calls</th><th>Refused / failed</th><th>p50</th><th>p95</th></tr></thead><tbody>${[...tools].sort((a, b) => b[1].n - a[1].n).map(([n, e]) => `<tr><td>${esc(n)}</td><td>${e.n}</td><td>${e.err}</td><td>${e.ms.length ? `${q(e.ms, 0.5)} ms` : "–"}</td><td>${e.ms.length ? `${q(e.ms, 0.95)} ms` : "–"}</td></tr>`).join("")}</tbody></table></section>`;
    }
  }

  const saturated = stats.length > 1 && stats.every((s) => s.full === 1);
  const points = stats.map((s) => ({ label: short(s.r.meta.runtime), x: s.cost, y: s.full, color: SERIES[s.i] ?? "var(--muted)", tip: `${short(s.r.meta.runtime)}: ${(s.full * 100).toFixed(0)}% of runs pass, ${usd(s.cost)} per run, p50 ${sec(s.p50)}` }));
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shiftlead · evals, cost and latency</title><link rel="icon" href="favicon.svg">
<style>
:root{color-scheme:light;--surface:#fff;--panel:#f7f7f7;--text:#191919;--muted:#666;--grid:#e6e6e6;--s1:#257de0;--s2:#f47230;--s3:#00b894;--ok:#e6f4ea;--mid:#fff4d6;--bad:#fde8e8;--okT:#006c10;--badT:#a8201a}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--surface:#191919;--panel:#222;--text:#efefef;--muted:#9c9c9c;--grid:#333;--s1:#338ced;--s2:#e76624;--s3:#00a888;--ok:#173b22;--mid:#3d3317;--bad:#43201f;--okT:#6fd884;--badT:#ff8a80}}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,"Segoe UI",sans-serif;background:var(--surface);color:var(--text)}
main{max-width:1040px;margin:0 auto;padding:28px 20px 60px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:30px 0 10px}
.sub,.lbl{color:var(--muted);font-size:12.5px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
.card{background:var(--panel);border-radius:10px;padding:14px}.card-h{display:flex;align-items:center;gap:8px;font-weight:600}.card-h i{width:10px;height:10px;border-radius:50%;display:inline-block}
.big{font-size:28px;font-weight:700;margin-top:6px}dl{display:grid;grid-template-columns:1fr auto;gap:2px 10px;margin:10px 0 0;font-size:12.5px}dt{color:var(--muted)}dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
.badge{font-size:11px;padding:1px 7px;border-radius:9px;margin-left:auto}.ship{background:var(--ok);color:var(--okT)}.hold{background:var(--bad);color:var(--badT)}.base{background:var(--grid);color:var(--muted)}
.reasons{margin:8px 0 0;padding-left:16px;font-size:12px;color:var(--badT)}
svg{width:100%;max-width:560px;height:auto}svg text{font-size:11px;fill:var(--muted)}svg .lab{fill:var(--text);font-weight:600}svg .grid{stroke:var(--grid)}
table{border-collapse:collapse;width:100%;font-size:12.5px;margin-top:8px;font-variant-numeric:tabular-nums}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--grid)}th{color:var(--muted);font-weight:600}
.matrix td{white-space:nowrap}.c-ok{background:var(--ok)}.c-mid{background:var(--mid)}.c-bad{background:var(--bad)}.na{color:var(--muted)}.why{color:var(--muted);font-size:11px;white-space:normal}
.note{background:var(--mid);border-radius:8px;padding:10px 12px;font-size:13px;margin:14px 0 0}
code{background:var(--panel);padding:1px 5px;border-radius:4px}a{color:var(--s1)}
</style></head><body><main>
<h1>Shiftlead · evals, cost and latency</h1>
<p class="sub">Every model change goes through the same ${caseIds.length || 10}-case suite (deterministic graders, no LLM judge) before it ships. Safety checks have zero tolerance; quality checks allow one flaky trial. Cost is the API list price of the tokens each run used.${cmp ? ` Last comparison: ${esc(cmp.baseline.at.slice(0, 16).replace("T", " "))} UTC, ${cmp.baseline.trials} trials per case.` : ""}</p>
${saturated ? `<p class="note">Every model passes every check, so this suite no longer tells them apart. The gate says the cheapest one is safe to ship; the honest next step is harder cases until one of them fails.</p>` : ""}
${runs.length ? `<h2>Model gate</h2><div class="cards">${cards}</div><h2>Quality against cost</h2>${scatter(points)}<p class="lbl">Up and to the left is better. Hover a point for its numbers.</p><h2>Per case</h2><p class="lbl">Trials passing every check. Hover a cell for the failed checks.</p>${matrix}` : matrix}
<h2>Eval history</h2>${hist}
${traceHtml}
<p class="lbl" style="margin-top:28px">Generated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC by <code>scripts/build-dashboard.ts</code>. <a href="index.html">← back to the demo</a></p>
</main></body></html>`;
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, html);
  return outFile;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log("→ " + path.relative(process.cwd(), buildDashboard({ includeTraces: true, outFile: path.resolve("data/dashboard.html") })));
}
