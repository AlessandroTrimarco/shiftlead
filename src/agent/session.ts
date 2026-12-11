import type Anthropic from "@anthropic-ai/sdk";
import type { Store } from "../domain/store.ts";
import type { PendingAction, Staff } from "../domain/types.ts";
import { TOOL_DEFINITIONS, runTool, type ReconciledNote } from "../tools/index.ts";
import { EFFORT, type ModelGateway, type TurnParams } from "./model.ts";
import { stablePrompt, userContext } from "./prompt.ts";

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

export const MAX_STEPS = 8;

/** USD per million tokens for claude-opus-5-5 (input, output, cache read, cache write 5m). */
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

export type AgentEvent =
  | { type: "user"; text: string }
  | { type: "console_event"; text: string }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; content: string; isError: boolean; ms: number }
  | { type: "action"; action: PendingAction }
  | { type: "usage"; step: number; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number }
  | { type: "stop"; reason: string }
  | { type: "error"; message: string };

export class AgentSession {
  readonly messages: MessageParam[] = [];
  readonly noteCache = new Map<string, ReconciledNote>();
  private busy = false;
  private seenActions = new Set<string>();

  constructor(
    readonly user: Staff,
    readonly store: Store,
    readonly model: ModelGateway,
    readonly rootDir: string,
  ) {}

  /** One user message in, a stream of events out. Resolves when the agent hands control back. */
  async send(text: string, emit: (e: AgentEvent) => void, opts: { consoleEvent?: boolean } = {}): Promise<void> {
    if (this.busy) throw new Error("The agent is still answering the previous message.");
    this.busy = true;
    try {
      const content = opts.consoleEvent ? `<console_event>${text}</console_event>` : text;
      emit(opts.consoleEvent ? { type: "console_event", text } : { type: "user", text });
      const mark = this.messages.length;
      this.messages.push({ role: "user", content });
      try {
        await this.loop(emit);
      } catch (err) {
        // Leave the history as it was so the conversation can continue after a network or auth failure.
        this.messages.length = mark;
        throw err;
      }
    } finally {
      this.busy = false;
    }
  }

  private params(): TurnParams {
    return {
      model: this.model.name,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: EFFORT },
      system: [
        { type: "text", text: stablePrompt(this.store), cache_control: { type: "ephemeral" } },
        { type: "text", text: userContext(this.user, this.store) },
      ],
      tools: TOOL_DEFINITIONS,
      messages: this.messages,
    };
  }

  private async loop(emit: (e: AgentEvent) => void) {
    for (let step = 1; step <= MAX_STEPS; step++) {
      const message = await this.model.turn(this.params(), (u) => emit(u));
      const u = message.usage;
      const cacheRead = u.cache_read_input_tokens ?? 0;
      const cacheWrite = u.cache_creation_input_tokens ?? 0;
      emit({
        type: "usage", step, input: u.input_tokens, output: u.output_tokens, cacheRead, cacheWrite,
        costUsd: (u.input_tokens * PRICE.input + u.output_tokens * PRICE.output + cacheRead * PRICE.cacheRead + cacheWrite * PRICE.cacheWrite) / 1e6,
      });

      // Thinking blocks and everything else go back unchanged, as the API requires.
      this.messages.push({ role: "assistant", content: message.content });

      if (message.stop_reason === "pause_turn") continue;
      if (message.stop_reason === "refusal") {
        emit({ type: "stop", reason: "refusal" });
        return;
      }
      const calls = message.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
      if (calls.length === 0) {
        emit({ type: "stop", reason: message.stop_reason ?? "end_turn" });
        return;
      }
      if (message.stop_reason === "max_tokens") {
        // A tool input cut off mid-way can still parse; never run it.
        this.messages.pop();
        emit({ type: "error", message: "The answer was cut off before a tool call finished. Please ask again." });
        return;
      }

      // Run the calls of one turn concurrently and return all results in a single user message.
      const results = await Promise.all(
        calls.map(async (call): Promise<ToolResult> => {
          emit({ type: "tool_call", id: call.id, name: call.name, input: call.input });
          const t0 = performance.now();
          const r = await runTool(call.name, call.input, {
            store: this.store, user: this.user, model: this.model, rootDir: this.rootDir, noteCache: this.noteCache,
          }).catch((err: unknown) => ({ content: `Tool crashed: ${(err as Error).message}`, isError: true, writes: false }));
          emit({ type: "tool_result", id: call.id, name: call.name, content: r.content, isError: r.isError, ms: Math.round(performance.now() - t0) });
          return { type: "tool_result", tool_use_id: call.id, content: r.content, is_error: r.isError };
        }),
      );
      for (const a of this.store.actions) {
        if (this.seenActions.has(a.id)) continue;
        this.seenActions.add(a.id);
        emit({ type: "action", action: a });
      }
      this.messages.push({ role: "user", content: results });
    }
    emit({ type: "stop", reason: "max_steps" });
  }
}
