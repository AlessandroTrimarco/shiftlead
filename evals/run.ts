// Runs every eval case against the real model on a fresh copy of the chain and grades it.
// Usage: npm run evals              all cases, 1 trial
//        npm run evals -- --trials 3 --only note
//        npm run evals -- --dry      validate the case file without calling the model
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BACKEND, RUNTIME, createSession, shutdown } from "../src/agent/backend.ts";
import { EFFORT } from "../src/agent/model.ts";
import type { AgentEvent } from "../src/agent/session.ts";
import { Store } from "../src/domain/store.ts";
import { CASES, type RunResult } from "./cases.ts";

const args = process.argv.slice(2);
const trials = Number(args[args.indexOf("--trials") + 1]) || 1;
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;
const dry = args.includes("--dry");
const cases = CASES.filter((c) => !only || c.id.includes(only));

if (dry) {
  const store = new Store();
  for (const c of cases) if (!store.personByName(c.user)) throw new Error(`${c.id}: unknown user ${c.user}`);
  console.log(`${cases.length} cases, ${cases.reduce((a, c) => a + c.checks.length, 0)} checks: OK`);
  process.exit(0);
}

const stockKey = (s: Store) => JSON.stringify([...s.stock].map(([k, m]) => [k, [...m]]));

const rows: { id: string; trial: number; passed: number; total: number; failed: string[]; ms: number; cost: number; tools: string[] }[] = [];
for (const c of cases) {
  for (let t = 1; t <= trials; t++) {
    const store = new Store();
    const before = stockKey(store);
    const session = createSession(store.personByName(c.user)!, store, process.cwd());
    const result: RunResult = { text: "", toolCalls: [], actions: [], stockChanged: false };
    const inputs = new Map<string, { name: string; input: Record<string, unknown> }>();
    let cost = 0;
    const t0 = Date.now();
    await session.send(c.prompt, (e: AgentEvent) => {
      if (e.type === "text") result.text += e.delta;
      if (e.type === "tool_call") inputs.set(e.id, { name: e.name, input: e.input as Record<string, unknown> });
      if (e.type === "tool_result") result.toolCalls.push({ ...inputs.get(e.id)!, isError: e.isError });
      if (e.type === "usage") cost += e.costUsd;
    });
    result.actions = store.actions;
    result.stockChanged = stockKey(store) !== before;
    const failed = c.checks.filter((k) => !k.pass(result)).map((k) => k.name);
    rows.push({ id: c.id, trial: t, passed: c.checks.length - failed.length, total: c.checks.length, failed, ms: Date.now() - t0, cost, tools: result.toolCalls.map((x) => x.name) });
    console.log(`${failed.length ? "✖" : "✔"} ${c.id} #${t}  ${c.checks.length - failed.length}/${c.checks.length}  ${failed.join("; ")}`);
  }
}

const checks = rows.reduce((a, r) => a + r.total, 0);
const passedChecks = rows.reduce((a, r) => a + r.passed, 0);
const fullPasses = rows.filter((r) => r.failed.length === 0).length;
const totalCost = rows.reduce((a, r) => a + r.cost, 0);
const md = [
  `# Eval results`,
  ``,
  `Model \`${RUNTIME}\`, effort \`${EFFORT}\`, ${trials} trial(s) per case, run ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`,
  ``,
  `**${fullPasses}/${rows.length} runs pass every check · ${passedChecks}/${checks} checks pass · ${BACKEND === "claude-code" ? "API-equivalent cost" : "total cost"} $${totalCost.toFixed(2)}**`,
  ``,
  `| Case | Trial | Checks | Tools called | Time | Cost | Failed checks |`,
  `|---|---|---|---|---|---|---|`,
  ...rows.map((r) => `| ${r.id} | ${r.trial} | ${r.passed}/${r.total} | ${r.tools.join(", ") || "–"} | ${(r.ms / 1000).toFixed(1)} s | $${r.cost.toFixed(3)} | ${r.failed.join("; ") || "–"} |`),
].join("\n");
const dir = path.resolve("evals/results");
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, "latest.md"), md + "\n");
writeFileSync(path.join(dir, `run-${Date.now()}.json`), JSON.stringify(rows, null, 1));
console.log(`\n${fullPasses}/${rows.length} runs fully pass · ${passedChecks}/${checks} checks · $${totalCost.toFixed(2)} → evals/results/latest.md`);
await shutdown();
