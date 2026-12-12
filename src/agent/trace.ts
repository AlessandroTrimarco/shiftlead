// Per-turn traces: one JSON line per user message, with what the agent did, how long it took
// and what it cost. They feed the dashboard (scripts/build-dashboard.ts) and answer "is it
// getting slower, dearer or more error-prone?" without reading chat logs.
//
// Privacy: a trace never stores the message or the answer, only sizes, tool names, timings,
// token counts and the stop reason. Staff names stay out too: the role and location are enough
// to spot a pattern.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Staff } from "../domain/types.ts";
import type { AgentEvent } from "./session.ts";

export interface TurnTrace {
  ts: string;
  channel: "web" | "telegram" | "eval" | "cli";
  runtime: string;
  effort: string;
  role: string;
  location: string | null;
  promptChars: number;
  answerChars: number;
  latencyMs: number;
  /** Time to the first streamed text: what the person actually waits for. */
  firstTextMs: number | null;
  steps: number;
  tools: { name: string; ms: number; isError: boolean }[];
  actionsProposed: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd: number;
  stop: string;
  error?: string;
  /** Free-form labels, e.g. the eval case id. */
  tags?: Record<string, string>;
}

const DIR = process.env.SHIFTLEAD_TRACE_DIR ?? path.resolve("data/traces");
const ENABLED = process.env.SHIFTLEAD_TRACE !== "off";

/** Wraps an emit function, watches the events of one turn, and writes the trace on finish(). */
export function startTrace(meta: { channel: TurnTrace["channel"]; runtime: string; effort: string; user: Staff; prompt: string; tags?: Record<string, string> }) {
  const t0 = performance.now();
  const trace: TurnTrace = {
    ts: new Date().toISOString(), channel: meta.channel, runtime: meta.runtime, effort: meta.effort,
    role: meta.user.role, location: meta.user.locationId, promptChars: meta.prompt.length, answerChars: 0,
    latencyMs: 0, firstTextMs: null, steps: 0, tools: [], actionsProposed: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, stop: "unknown", tags: meta.tags,
  };
  const observe = (e: AgentEvent) => {
    if (e.type === "text") {
      trace.answerChars += e.delta.length;
      trace.firstTextMs ??= Math.round(performance.now() - t0);
    } else if (e.type === "tool_result") trace.tools.push({ name: e.name, ms: e.ms, isError: e.isError });
    else if (e.type === "action") trace.actionsProposed++;
    else if (e.type === "usage") {
      trace.steps = Math.max(trace.steps, e.step);
      trace.tokens.input += e.input;
      trace.tokens.output += e.output;
      trace.tokens.cacheRead += e.cacheRead;
      trace.tokens.cacheWrite += e.cacheWrite;
      trace.costUsd += e.costUsd;
    } else if (e.type === "stop") trace.stop = e.reason;
    else if (e.type === "error") {
      trace.stop = "error";
      trace.error = e.message.slice(0, 160);
    }
  };
  return {
    wrap: (emit: (e: AgentEvent) => void) => (e: AgentEvent) => {
      observe(e);
      emit(e);
    },
    finish(err?: unknown): TurnTrace {
      trace.latencyMs = Math.round(performance.now() - t0);
      if (err) {
        trace.stop = "error";
        trace.error = String((err as Error)?.message ?? err).slice(0, 160);
      }
      trace.costUsd = Number(trace.costUsd.toFixed(6));
      if (ENABLED) {
        try {
          mkdirSync(DIR, { recursive: true });
          appendFileSync(path.join(DIR, `${trace.ts.slice(0, 10)}.jsonl`), JSON.stringify(trace) + "\n");
        } catch {
          // A full disk must never break a chat turn.
        }
      }
      return trace;
    },
  };
}
