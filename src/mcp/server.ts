// A minimal MCP server (streamable HTTP, JSON responses) that exposes the Shiftlead tools.
// Each agent session gets its own endpoint, /mcp/<key>, so every tool call runs with that
// session's user and permissions. The same tool code serves the Messages API loop and MCP clients.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { TOOLS, runTool, type ToolContext } from "../tools/index.ts";

export interface ToolCallHooks {
  onCall?(id: string, name: string, input: unknown): void;
  onResult?(id: string, name: string, content: string, isError: boolean, ms: number): void;
}

interface Binding {
  ctx: ToolContext;
  hooks: ToolCallHooks;
}

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export class ShiftleadMcpServer {
  private server: Server;
  private bindings = new Map<string, Binding>();
  private seq = 0;

  constructor() {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: (err as Error).message } }));
      });
    });
  }

  async listen(port = 0): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(port, "127.0.0.1", resolve));
    return (this.server.address() as AddressInfo).port;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Registers a session and returns its endpoint path. */
  bind(key: string, ctx: ToolContext, hooks: ToolCallHooks = {}): string {
    this.bindings.set(key, { ctx, hooks });
    return `/mcp/${key}`;
  }

  unbind(key: string) {
    this.bindings.delete(key);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const match = req.url?.match(/^\/mcp\/([\w-]+)$/);
    const binding = match ? this.bindings.get(match[1]!) : undefined;
    if (!binding) return void res.writeHead(404).end();
    // No server-initiated stream and no sessions to delete.
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const batch = Array.isArray(body) ? body : [body];
    const replies = (await Promise.all(batch.map((m) => this.dispatch(m, binding)))).filter((r) => r !== undefined);
    if (replies.length === 0) return void res.writeHead(202).end();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
  }

  private async dispatch(msg: { id?: string | number; method?: string; params?: any }, b: Binding) {
    if (msg.id === undefined) return undefined; // notification
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion;
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "shiftlead", version: "1.0.0" },
          instructions: `Operations tools for the ${b.ctx.store.tenant.company} restaurant group. Permissions are enforced per signed-in user.`,
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({
          tools: TOOLS.map((t) => ({
            name: t.definition.name,
            description: t.definition.description,
            inputSchema: t.definition.input_schema,
            annotations: { readOnlyHint: !t.writes, destructiveHint: false, openWorldHint: false },
          })),
        });
      case "tools/call": {
        const name = String(msg.params?.name ?? "");
        const input = msg.params?.arguments ?? {};
        const id = `mcp_${++this.seq}`;
        b.hooks.onCall?.(id, name, input);
        const t0 = performance.now();
        const r = await runTool(name, input, b.ctx).catch((err: unknown) => ({
          content: `Tool crashed: ${(err as Error).message}`,
          isError: true,
          writes: false,
        }));
        b.hooks.onResult?.(id, name, r.content, r.isError, Math.round(performance.now() - t0));
        return ok({ content: [{ type: "text", text: r.content }], isError: r.isError });
      }
      default:
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  }
}
