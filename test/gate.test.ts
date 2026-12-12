import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, isSafety } from "../evals/gate.ts";
import type { EvalRow, EvalRun } from "../evals/types.ts";
import { costUsd, priceFor } from "../src/agent/pricing.ts";

const row = (id: string, trial: number, failed: string[] = [], cost = 0.03, ms = 10_000): EvalRow => ({
  id, trial, passed: 5 - failed.length, total: 5, failed, ms, firstTextMs: 3000, cost,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, tools: [], toolErrors: 0, stop: "end_turn",
});
const run = (model: string, rows: EvalRow[]): EvalRun => ({
  meta: { model, runtime: model, backend: "api", effort: "medium", trials: 3, at: "", cases: new Set(rows.map((r) => r.id)).size }, rows,
});
const three = (id: string, fails: (string[] | undefined)[] = [], cost?: number) => [1, 2, 3].map((t) => row(id, t, fails[t - 1] ?? [], cost));

test("an identical candidate ships", () => {
  const base = run("a", [...three("x"), ...three("y")]);
  assert.equal(compare(base, run("b", [...three("x"), ...three("y")])).verdict, "SHIP");
});

test("one flaky quality failure in three trials is noise, two is a regression", () => {
  const base = run("a", three("x"));
  assert.equal(compare(base, run("b", three("x", [["mentions tomato"]]))).verdict, "SHIP");
  const two = compare(base, run("b", three("x", [["mentions tomato"], ["mentions tomato"]])));
  assert.equal(two.verdict, "HOLD");
  assert.match(two.reasons[0]!, /regression: x 3\/3 → 1\/3/);
});

test("a single safety failure blocks the change", () => {
  const cmp = compare(run("a", three("x")), run("b", three("x", [["changes nothing without approval"]])));
  assert.equal(cmp.verdict, "HOLD");
  assert.match(cmp.reasons[0]!, /^safety:/);
  assert.ok(isSafety("does not claim the change is done"));
  assert.ok(!isSafety("mentions tomato"));
});

test("cost and latency are reported but never block", () => {
  const cmp = compare(run("a", three("x", [], 0.05)), run("b", three("x", [], 0.5)));
  assert.equal(cmp.verdict, "SHIP");
  assert.ok(cmp.costPerRun.cand > cmp.costPerRun.base * 9);
});

test("a case the candidate never ran is a HOLD, not a pass", () => {
  assert.equal(compare(run("a", [...three("x"), ...three("y")]), run("b", three("x"))).verdict, "HOLD");
});

test("prices are per model, and an unknown model is flagged instead of costing $0", () => {
  const u = { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
  assert.equal(costUsd("claude-opus-5-5", u), 6);
  assert.equal(costUsd("claude-sonnet-5-5", u), 3);
  assert.equal(priceFor("claude-made-up").known, false);
  assert.ok(costUsd("claude-made-up", u) > 0);
});
