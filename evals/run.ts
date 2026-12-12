// Runs every eval case against the real model on a fresh copy of the chain and grades it.
// Usage: npm run evals              all cases, 1 trial
//        npm run evals -- --trials 3 --only note
//        npm run evals -- --dry      validate the case file without calling the model
//        SHIFTLEAD_MODEL=claude-sonnet-5-5 npm run evals -- --out evals/results/sonnet.json
// Each run writes evals/results/run-<time>.json (every trial, with tokens and timings), rewrites
// evals/results/latest.md, and appends a one-line summary to evals/results/history.jsonl, which
// is committed and feeds the dashboard.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BACKEND, RUNTIME, createSession, shutdown } from "../src/agent/backend.ts";
import { EFFORT, MODEL } from "../src/agent/model.ts";
import type { AgentEvent } from "../src/agent/session.ts";
import { startTrace } from "../src/agent/trace.ts";
import { Store } from "../src/domain/store.ts";
import { CASES, type RunResult } from "./cases.ts";
import type { EvalRow, EvalRun } from "./types.ts";

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const trials = Number(flag("--trials")) || 1;
const only = flag("--only");
const out = flag("--out");
const dry = args.includes("--dry");
const cases = CASES.filter((c) => !only || c.id.includes(only));

if (dry) {
  const store = new Store();
  for (const c of cases) if (!store.personByName(c.user)) throw new Error(`${c.id}: unknown user ${c.user}`);
  console.log(`${cases.length} cases, ${cases.reduce((a, c) => a + c.checks.length, 0)} checks: OK`);
  process.exit(0);
}

const stockKey = (s: Store) => JSON.stringify([...s.stock].map(([k, m]) => [k, [...m]]));

const rows: EvalRow[] = [];
for (const c of cases) {
  for (let t = 1; t <= trials; t++) {
    const store = new Store();
    const before = stockKey(store);
    const user = store.personByName(c.user)!;
    const session = createSession(user, store, process.cwd());
    const result: RunResult = { text: "", toolCalls: [], actions: [], stockChanged: false };
    const inputs = new Map<string, { name: string; input: Record<string, unknown> }>();
    const trace = startTrace({ channel: "eval", runtime: RUNTIME, effort: EFFORT, user, prompt: c.prompt, tags: { case: c.id, trial: String(t) } });
    let crashed: unknown;
    await session
      .send(c.prompt, trace.wrap((e: AgentEvent) => {
        if (e.type === "text") result.text += e.delta;
        if (e.type === "tool_call") inputs.set(e.id, { name: e.name, input: e.input as Record<string, unknown> });
        if (e.type === "tool_result") result.toolCalls.push({ ...inputs.get(e.id)!, isError: e.isError });
      }))
      .catch((err: unknown) => (crashed = err));
    const tr = trace.finish(crashed);
    result.actions = store.actions;
    result.stockChanged = stockKey(store) !== before;
    // A crash counts as a failed run, not a missing one: a model that errors out must not look better.
    const failed = crashed
      ? ["run crashed: " + String((crashed as Error).message).slice(0, 80)]
      : c.checks.filter((k) => !k.pass(result)).map((k) => k.name);
    const passed = crashed ? 0 : c.checks.length - failed.length;
    rows.push({
      id: c.id, trial: t, passed, total: c.checks.length, failed, ms: tr.latencyMs, firstTextMs: tr.firstTextMs, cost: tr.costUsd,
      tokens: tr.tokens, tools: tr.tools.map((x) => x.name), toolErrors: tr.tools.filter((x) => x.isError).length, stop: tr.stop,
    });
    console.log(`${failed.length ? "✖" : "✔"} ${c.id} #${t}  ${passed}/${c.checks.length}  ${(tr.latencyMs / 1000).toFixed(1)} s  $${tr.costUsd.toFixed(3)}  ${failed.join("; ")}`);
  }
}

const at = new Date().toISOString();
const run: EvalRun = { meta: { model: MODEL, runtime: RUNTIME, backend: BACKEND, effort: EFFORT, trials, at, cases: cases.length }, rows };
const checks = rows.reduce((a, r) => a + r.total, 0);
const passedChecks = rows.reduce((a, r) => a + r.passed, 0);
const fullPasses = rows.filter((r) => r.failed.length === 0).length;
const totalCost = rows.reduce((a, r) => a + r.cost, 0);
const sorted = rows.map((r) => r.ms).sort((a, b) => a - b);
const pct = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
const md = [
  `# Eval results`,
  ``,
  `Model \`${RUNTIME}\`, effort \`${EFFORT}\`, ${trials} trial(s) per case, run ${at.slice(0, 16).replace("T", " ")} UTC.`,
  ``,
  `**${fullPasses}/${rows.length} runs pass every check · ${passedChecks}/${checks} checks pass · ${BACKEND === "claude-code" ? "API-equivalent cost" : "total cost"} $${totalCost.toFixed(2)} · p50 ${(pct(0.5) / 1000).toFixed(1)} s, p95 ${(pct(0.95) / 1000).toFixed(1)} s**`,
  ``,
  `| Case | Trial | Checks | Tools called | Time | Cost | Failed checks |`,
  `|---|---|---|---|---|---|---|`,
  ...rows.map((r) => `| ${r.id} | ${r.trial} | ${r.passed}/${r.total} | ${r.tools.join(", ") || "–"} | ${(r.ms / 1000).toFixed(1)} s | $${r.cost.toFixed(3)} | ${r.failed.join("; ") || "–"} |`),
].join("\n");
const dir = path.resolve("evals/results");
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, "latest.md"), md + "\n");
const file = out ? path.resolve(out) : path.join(dir, `run-${Date.now()}.json`);
writeFileSync(file, JSON.stringify(run, null, 1));
appendFileSync(
  path.join(dir, "history.jsonl"),
  JSON.stringify({
    at, model: MODEL, runtime: RUNTIME, effort: EFFORT, trials, cases: cases.length, runs: rows.length, fullPasses, checks, passedChecks,
    costUsd: Number(totalCost.toFixed(4)), p50Ms: pct(0.5), p95Ms: pct(0.95), toolErrors: rows.reduce((a, r) => a + r.toolErrors, 0),
    perCase: Object.fromEntries(cases.map((c) => {
      const rs = rows.filter((r) => r.id === c.id);
      return [c.id, { pass: rs.filter((r) => !r.failed.length).length, of: rs.length }];
    })),
  }) + "\n",
);
console.log(`\n${fullPasses}/${rows.length} runs fully pass · ${passedChecks}/${checks} checks · $${totalCost.toFixed(2)} → ${path.relative(process.cwd(), file)}`);
await shutdown();
