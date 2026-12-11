import type { Store } from "../domain/store.ts";
import type { Staff } from "../domain/types.ts";
import { ClaudeCodeSession, shutdownClaudeCode } from "./claude-code.ts";
import { ClaudeGateway, MODEL } from "./model.ts";
import { AgentSession, type AgentEvent } from "./session.ts";

/**
 * "api" (default): the agent loop in session.ts on the Messages API.
 * "claude-code": the same tools and prompt, with Claude Code running the loop (src/agent/claude-code.ts).
 */
export const BACKEND = (process.env.SHIFTLEAD_BACKEND ?? "api") as "api" | "claude-code";

export interface ChatSession {
  readonly user: Staff;
  send(text: string, emit: (e: AgentEvent) => void, opts?: { consoleEvent?: boolean }): Promise<void>;
}

let gateway: ClaudeGateway | undefined;

export function createSession(user: Staff, store: Store, rootDir: string): ChatSession {
  if (BACKEND === "claude-code") return new ClaudeCodeSession(user, store, rootDir);
  gateway ??= new ClaudeGateway();
  return new AgentSession(user, store, gateway, rootDir);
}

/** Label stored with recordings and eval results. */
export const RUNTIME = BACKEND === "claude-code" ? `${MODEL} via Claude Code` : MODEL;

export async function shutdown() {
  if (BACKEND === "claude-code") await shutdownClaudeCode();
}
