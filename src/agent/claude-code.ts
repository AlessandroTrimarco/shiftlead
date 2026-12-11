// Second backend: runs the same agent through the Claude Code CLI (`claude -p`) instead of
// calling the Messages API directly. Claude Code owns the loop; the Shiftlead tools reach it
// through the MCP server in src/mcp/server.ts, so permissions, proposals and approvals are
// enforced by exactly the same code as in the API backend.
//
// Useful when you already run Claude Code with a subscription: demos and evals then need no
// API key. Select it with SHIFTLEAD_BACKEND=claude-code.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Store } from "../domain/store.ts";
import type { Staff } from "../domain/types.ts";
import { ShiftleadMcpServer } from "../mcp/server.ts";
import { TOOLS, type ReconciledNote } from "../tools/index.ts";
import { EFFORT, ExtractedNoteSchema, MODEL, type ExtractedNote, type ModelGateway } from "./model.ts";
import { stablePrompt, userContext } from "./prompt.ts";
import type { AgentEvent } from "./session.ts";

const CLAUDE_BIN = process.env.SHIFTLEAD_CLAUDE_BIN ?? "claude";
/** USD per million tokens for claude-opus-5-5, used for the API-equivalent cost shown in the console. */
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const cost = (u: Usage) =>
  (u.input * PRICE.input + u.output * PRICE.output + u.cacheRead * PRICE.cacheRead + u.cacheWrite * PRICE.cacheWrite) / 1e6;

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Flags shared by every run. The CLI runs with no built-in tools, no user settings, no
 * CLAUDE.md, no skills, plugins or hooks, and only the MCP servers given on the command line,
 * so the agent sees the Shiftlead system prompt and tools and nothing from the host machine.
 */
function baseArgs() {
  return ["-p", "--setting-sources", "", "--model", MODEL, "--effort", EFFORT];
}

interface RunResult {
  sessionId: string;
  isError: boolean;
  stopReason: string;
  text: string;
  structured?: unknown;
}

/** Spawns one `claude -p` run, feeds the prompt on stdin and hands every stream-json line to onLine. */
function runClaude(args: string[], prompt: string, cwd: string, onLine: (msg: any) => void): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buf = "";
    let stderr = "";
    let result: RunResult | undefined;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === "result") {
          result = {
            sessionId: msg.session_id,
            isError: Boolean(msg.is_error),
            stopReason: msg.stop_reason ?? msg.subtype ?? "end_turn",
            text: typeof msg.result === "string" ? msg.result : "",
            structured: msg.structured_output,
          };
        }
        onLine(msg);
      }
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => reject(new Error(`Could not start Claude Code (${CLAUDE_BIN}): ${err.message}`)));
    child.on("close", (code) => {
      if (result) resolve(result);
      else reject(new Error(`Claude Code exited with code ${code} and no result. ${stderr.trim().slice(0, 500)}`));
    });
    child.stdin.end(prompt);
  });
}

/** Reads a delivery-note photo with a nested Claude Code run: the Read tool loads the image, --json-schema shapes the answer. */
export class ClaudeCodeVision implements Pick<ModelGateway, "extractDeliveryNote"> {
  readonly name = MODEL;
  onUsage?: (u: Usage & { costUsd: number }) => void;

  async extractDeliveryNote(png: Buffer, noteId: string): Promise<ExtractedNote> {
    const dir = mkdtempSync(path.join(tmpdir(), "shiftlead-note-"));
    try {
      const file = `${noteId}.png`;
      writeFileSync(path.join(dir, file), png);
      const { $schema: _draft, ...jsonSchema } = z.toJSONSchema(ExtractedNoteSchema);
      const schema = JSON.stringify(jsonSchema);
      const args = [
        ...baseArgs(),
        "--effort", "low",
        "--tools", "Read",
        "--allowedTools", "Read",
        "--permission-mode", "dontAsk",
        "--strict-mcp-config",
        "--output-format", "stream-json", "--verbose",
        "--json-schema", schema,
        "--system-prompt", "You transcribe supplier delivery notes (albaranes) from photos into structured data, exactly as printed.",
      ];
      const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const r = await runClaude(
        args,
        `Read ./${file}. It is a photo of a supplier delivery note. Transcribe it exactly as printed: one entry per product line, ` +
          `the printed unit price before VAT, null for any field that is not printed.`,
        dir,
        (msg) => {
          if (msg.type === "result" && msg.usage) {
            usage.input = msg.usage.input_tokens ?? 0;
            usage.output = msg.usage.output_tokens ?? 0;
            usage.cacheRead = msg.usage.cache_read_input_tokens ?? 0;
            usage.cacheWrite = msg.usage.cache_creation_input_tokens ?? 0;
          }
        },
      );
      this.onUsage?.({ ...usage, costUsd: cost(usage) });
      const parsed = ExtractedNoteSchema.safeParse(r.structured);
      if (r.isError || !parsed.success) throw new Error(`Could not read ${noteId} (${r.stopReason}).`);
      return parsed.data;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** Claude Code adds the machine's real date to the context; the demo chain lives on a fixed day. */
const CLOCK_NOTE = (today: string) =>
  `The chain's data is a snapshot taken on ${today}. Treat ${today} as today for every answer, whatever other date you may see.`;

let shared: { server: ShiftleadMcpServer; port: number } | undefined;
async function mcpServer() {
  if (!shared) {
    const server = new ShiftleadMcpServer();
    shared = { server, port: await server.listen(0) };
  }
  return shared;
}
/** Closes the MCP server so the process can exit. */
export async function shutdownClaudeCode() {
  await shared?.server.close();
  shared = undefined;
}

/** Same surface as AgentSession, driven by Claude Code. */
export class ClaudeCodeSession {
  readonly noteCache = new Map<string, ReconciledNote>();
  readonly vision = new ClaudeCodeVision();
  readonly key = randomUUID();
  private sessionId: string | undefined;
  private busy = false;
  private seenActions = new Set<string>();
  private emit: (e: AgentEvent) => void = () => {};
  private step = 0;
  private workDir: string;

  constructor(
    readonly user: Staff,
    readonly store: Store,
    readonly rootDir: string,
  ) {
    // Claude Code keeps its session files per working directory; give each run its own.
    this.workDir = path.join(tmpdir(), "shiftlead-cc", this.key);
    mkdirSync(this.workDir, { recursive: true });
    this.vision.onUsage = (u) => this.emit({ type: "usage", step: ++this.step, ...u });
  }

  async send(text: string, emit: (e: AgentEvent) => void, opts: { consoleEvent?: boolean } = {}): Promise<void> {
    if (this.busy) throw new Error("The agent is still answering the previous message.");
    this.busy = true;
    this.emit = emit;
    try {
      emit(opts.consoleEvent ? { type: "console_event", text } : { type: "user", text });
      const { server, port } = await mcpServer();
      const endpoint = server.bind(this.key, {
        store: this.store, user: this.user, model: this.vision, rootDir: this.rootDir, noteCache: this.noteCache,
      }, {
        onCall: (id, name, input) => emit({ type: "tool_call", id, name, input }),
        onResult: (id, name, content, isError, ms) => {
          emit({ type: "tool_result", id, name, content, isError, ms });
          for (const a of this.store.actions) {
            if (this.seenActions.has(a.id)) continue;
            this.seenActions.add(a.id);
            emit({ type: "action", action: a });
          }
        },
      });
      const mcpConfig = JSON.stringify({ mcpServers: { shiftlead: { type: "http", url: `http://127.0.0.1:${port}${endpoint}` } } });
      const allowed = TOOLS.map((t) => `mcp__shiftlead__${t.definition.name}`).join(",");
      const args = [
        ...baseArgs(),
        "--tools", "",
        "--strict-mcp-config", "--mcp-config", mcpConfig,
        `--allowedTools=${allowed}`,
        "--permission-mode", "dontAsk",
        "--output-format", "stream-json", "--verbose", "--include-partial-messages",
        "--system-prompt", `${stablePrompt(this.store)}\n\n${userContext(this.user, this.store)}\n\n${CLOCK_NOTE(this.store.today)}`,
        ...(this.sessionId ? ["--resume", this.sessionId] : []),
      ];
      const content = opts.consoleEvent ? `<console_event>${text}</console_event>` : text;

      let current: Usage | undefined;
      const r = await runClaude(args, content, this.workDir, (msg) => {
        if (msg.type === "system" && msg.subtype === "init") {
          const s = (msg.mcp_servers ?? []).find((m: any) => m.name === "shiftlead");
          if (s && s.status !== "connected") emit({ type: "error", message: `Shiftlead MCP server status: ${s.status}` });
          return;
        }
        if (msg.type !== "stream_event") return;
        const ev = msg.event;
        if (ev.type === "message_start") {
          const u = ev.message?.usage ?? {};
          current = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
        } else if (ev.type === "message_delta" && current) {
          current.output = ev.usage?.output_tokens ?? current.output;
        } else if (ev.type === "message_stop" && current) {
          emit({ type: "usage", step: ++this.step, ...current, costUsd: cost(current) });
          current = undefined;
        } else if (ev.type === "content_block_delta") {
          if (ev.delta?.type === "text_delta") emit({ type: "text", delta: ev.delta.text });
          else if (ev.delta?.type === "thinking_delta") emit({ type: "thinking", delta: ev.delta.thinking });
        }
      });
      this.sessionId = r.sessionId;
      if (r.isError) emit({ type: "error", message: r.text || `Claude Code stopped: ${r.stopReason}` });
      emit({ type: "stop", reason: r.isError ? "error" : r.stopReason });
    } finally {
      shared?.server.unbind(this.key);
      this.busy = false;
    }
  }
}
