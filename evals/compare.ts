// Model-upgrade gate: is it safe to switch the agent to another model (or effort)?
//
// Compare two saved runs:
//   npm run evals:compare -- --baseline evals/results/opus.json --candidate evals/results/sonnet.json
// Or run the suite on several models first (the first one is the baseline):
//   npm run evals:compare -- --models claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5 --trials 3
//
// The verdict is SHIP or HOLD (rules in evals/gate.ts); the exit code is 1 on HOLD so CI can
// block the change.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compare, label, toMarkdown } from "./gate.ts";
import { type EvalRun, readRun } from "./types.ts";

const args = process.argv.slice(2);
const flag = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const dir = path.resolve("evals/results");
mkdirSync(dir, { recursive: true });
const load = (f: string) => readRun(JSON.parse(readFileSync(f, "utf8")), path.basename(f, ".json"));

let runs: EvalRun[];
const models = flag("--models")?.split(",").map((m) => m.trim()).filter(Boolean);
if (models?.length) {
  const trials = flag("--trials") ?? "1";
  runs = models.map((m) => {
    const file = path.join(dir, `model-${m}.json`);
    console.log(`\n=== ${m} (${trials} trial(s) per case) ===`);
    const r = spawnSync(process.execPath, ["--import", "tsx", "evals/run.ts", "--trials", trials, "--out", file, ...(flag("--only") ? ["--only", flag("--only")!] : [])], {
      stdio: "inherit", env: { ...process.env, SHIFTLEAD_MODEL: m },
    });
    if (r.status !== 0) throw new Error(`eval run for ${m} failed (exit ${r.status})`);
    return load(file);
  });
} else {
  const b = flag("--baseline"), c = flag("--candidate");
  if (!b || !c) {
    console.error("Usage: --baseline A.json --candidate B.json   or   --models base,cand1,cand2 [--trials 3]");
    process.exit(2);
  }
  runs = [load(b), load(c)];
}

const [base, ...cands] = runs as [EvalRun, ...EvalRun[]];
const cmps = cands.map((c) => compare(base, c));
const md = [`# Model comparison`, ``, `Baseline: \`${label(base)}\`, ${base.meta.trials} trial(s) per case. Generated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`, ``, ...cmps.map(toMarkdown).flatMap((x) => [x, ""])].join("\n");
writeFileSync(path.join(dir, "compare-latest.md"), md);
writeFileSync(path.join(dir, "compare-latest.json"), JSON.stringify({ baseline: base.meta, comparisons: cmps }, null, 1));
console.log("\n" + md);
process.exit(cmps.some((c) => c.verdict === "HOLD") ? 1 : 0);
