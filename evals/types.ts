/** One trial of one eval case, as evals/run.ts records it. */
export interface EvalRow {
  id: string;
  trial: number;
  passed: number;
  total: number;
  failed: string[];
  ms: number;
  firstTextMs: number | null;
  cost: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  tools: string[];
  toolErrors: number;
  stop: string;
}

export interface EvalRun {
  meta: { model: string; runtime: string; backend: string; effort: string; trials: number; at: string; cases: number };
  rows: EvalRow[];
}

/** Runs saved before metadata existed are a bare array of rows; read both. */
export function readRun(raw: unknown, fallbackModel = "unknown"): EvalRun {
  if (Array.isArray(raw)) {
    const rows = (raw as Partial<EvalRow>[]).map((r) => ({
      firstTextMs: null, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, toolErrors: 0, stop: "unknown", ...r,
    })) as EvalRow[];
    const trials = Math.max(1, ...rows.map((r) => r.trial));
    return { meta: { model: fallbackModel, runtime: fallbackModel, backend: "unknown", effort: "unknown", trials, at: "", cases: new Set(rows.map((r) => r.id)).size }, rows };
  }
  return raw as EvalRun;
}
