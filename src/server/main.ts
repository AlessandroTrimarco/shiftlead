import Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { BACKEND, RUNTIME, createSession, type ChatSession } from "../agent/backend.ts";
import { EFFORT } from "../agent/model.ts";
import { startTrace } from "../agent/trace.ts";
import type { AgentEvent } from "../agent/session.ts";
import { Store } from "../domain/store.ts";
import { writeRecording } from "./recordings.ts";

const ROOT = process.cwd();
const PORT = Number(process.env.PORT ?? 5173);
const RECORD_DIR = path.join(ROOT, "recordings");

let store = new Store();

interface Live {
  session: ChatSession;
  started: number;
  log: ({ t: number; kind: "agent"; event: AgentEvent } | { t: number; kind: "decision"; actionId: string; approve: boolean; deciderId: string })[];
}
const sessions = new Map<string, Live>();

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
};

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function sse(res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  return (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
}

function serveStatic(res: ServerResponse, urlPath: string) {
  const base = urlPath.startsWith("/assets/") || urlPath.startsWith("/recordings/") ? ROOT : path.join(ROOT, "web");
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath.slice(1));
  const file = path.resolve(base, rel);
  if (!file.startsWith(base) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end("Not found");
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
}

function snapshot() {
  return {
    actions: store.actions,
    audit: store.audit.slice(-40),
    staff: store.staff.filter((s) => s.role !== "crew"),
  };
}

async function runTurn(live: Live, res: ServerResponse, text: string, consoleEvent: boolean) {
  const send = sse(res);
  const emit = (event: AgentEvent) => {
    live.log.push({ t: Date.now() - live.started, kind: "agent", event });
    send(event);
  };
  const trace = startTrace({ channel: "web", runtime: RUNTIME, effort: EFFORT, user: live.session.user, prompt: text });
  try {
    await live.session.send(text, trace.wrap(emit), { consoleEvent });
    trace.finish();
  } catch (err) {
    trace.finish(err);
    const msg = (err as Error).message;
    const noCredentials = !(err instanceof Anthropic.APIError) && /authentication/i.test(msg);
    emit({
      type: "error",
      message: noCredentials
        ? "No Claude credentials on this server. Run `ant auth login` or set ANTHROPIC_API_KEY, then restart. Replay mode works without them."
        : err instanceof Anthropic.APIError ? `Claude API error ${err.status}: ${msg}` : msg,
    });
  }
  send({ type: "state", ...snapshot() });
  res.end();
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    if (!url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname);

    if (req.method === "GET" && url.pathname === "/api/meta") {
      return json(res, 200, {
        live: true,
        model: RUNTIME,
        today: store.today,
        users: store.staff.filter((s) => s.role !== "crew").map((s) => ({ id: s.id, name: s.name, role: s.role, locationId: s.locationId, position: s.position })),
        locations: store.locations,
        ...snapshot(),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/reset") {
      store = new Store();
      sessions.clear();
      return json(res, 200, snapshot());
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      const { userId } = await readBody(req);
      const user = store.person(userId);
      if (!user || user.role === "crew") return json(res, 400, { error: "Unknown user" });
      const id = randomUUID();
      sessions.set(id, { session: createSession(user, store, ROOT), started: Date.now(), log: [] });
      return json(res, 200, { sessionId: id });
    }
    // POST /api/session/:id/message
    if (req.method === "POST" && parts[1] === "session" && parts[3] === "message") {
      const live = sessions.get(parts[2]!);
      if (!live) return json(res, 404, { error: "Session expired, start a new chat." });
      const { text } = await readBody(req);
      return runTurn(live, res, String(text ?? "").slice(0, 2000), false);
    }
    // POST /api/actions/:id/decide  { approve, deciderId, sessionId }
    if (req.method === "POST" && parts[1] === "actions" && parts[3] === "decide") {
      const { approve, deciderId, sessionId } = await readBody(req);
      const result = store.decide(parts[2]!, Boolean(approve), String(deciderId));
      const live = sessions.get(String(sessionId));
      if (!result.ok || !live) return json(res, result.ok ? 200 : 409, { ...result, ...snapshot() });
      live.log.push({ t: Date.now() - live.started, kind: "decision", actionId: parts[2]!, approve: Boolean(approve), deciderId: String(deciderId) });
      // The agent hears about the decision as a console event and acknowledges it in the chat.
      return runTurn(live, res, result.message, true);
    }
    // POST /api/session/:id/save  { title, description }  -> writes recordings/<slug>.json
    if (req.method === "POST" && parts[1] === "session" && parts[3] === "save") {
      const live = sessions.get(parts[2]!);
      if (!live) return json(res, 404, { error: "No session" });
      const { title, description, slug } = await readBody(req);
      mkdirSync(RECORD_DIR, { recursive: true });
      const file = path.join(RECORD_DIR, `${String(slug).replace(/[^a-z0-9-]/gi, "")}.json`);
      writeRecording(file, { title, description, user: live.session.user, model: RUNTIME, backend: BACKEND, staff: store.staff.filter((s) => s.role !== "crew"), events: live.log });
      return json(res, 200, { saved: path.relative(ROOT, file) });
    }
    json(res, 404, { error: "No such endpoint" });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: (err as Error).message });
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`Shiftlead running on http://localhost:${PORT}  (${RUNTIME})`);
  if (BACKEND === "api" && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.log("No ANTHROPIC_API_KEY in the environment: live chat needs `ant auth login` or a key. Replays work without one.");
  }
});
