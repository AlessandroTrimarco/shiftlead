import assert from "node:assert/strict";
import { test } from "node:test";
import { ScriptedGateway } from "../src/agent/scripted.ts";
import { AgentSession, MAX_STEPS, type AgentEvent } from "../src/agent/session.ts";
import { Store } from "../src/domain/store.ts";
import { runTool, type ToolContext } from "../src/tools/index.ts";

const ROOT = process.cwd();
const fixedClock = () => "2026-12-09T10:00:00.000Z";

function ctxFor(staffName: string, store = new Store(fixedClock)): ToolContext {
  const user = store.personByName(staffName)!;
  return { store, user, model: new ScriptedGateway([]), rootDir: ROOT, noteCache: new Map() };
}

test("a manager cannot read another location, and the tool says why", async () => {
  const ctx = ctxFor("Marta Ruiz"); // manager of VLC-RUZ
  const r = await runTool("get_sales", { location_id: "MAD-CEN", date_from: "2026-12-01", date_to: "2026-12-07" }, ctx);
  assert.equal(r.isError, true);
  assert.match(r.content, /cannot see or change MAD-CEN/);
  const all = await runTool("get_sales", { location_id: "ALL", date_from: "2026-12-01", date_to: "2026-12-07" }, ctx);
  assert.equal(all.isError, true);
});

test("sales totals match the raw POS rows", async () => {
  const ctx = ctxFor("Diego Sanz");
  const r = await runTool("get_sales", { location_id: "VLC-RUZ", date_from: "2026-12-01", date_to: "2026-12-07" }, ctx);
  const out = JSON.parse(r.content);
  const rows = ctx.store.sales.filter((s) => s.locationId === "VLC-RUZ" && s.date >= "2026-12-01" && s.date <= "2026-12-07");
  const expected = rows.reduce((a, s) => a + s.revenue.dine_in + s.revenue.takeaway + s.revenue.delivery, 0);
  assert.equal(rows.length, 7);
  assert.ok(Math.abs(out.current.revenue - expected) < 0.01);
});

test("a proposed stock adjustment changes nothing until a person approves it", async () => {
  const ctx = ctxFor("Marta Ruiz");
  const before = ctx.store.stock.get("VLC-RUZ")!.get("HT-LIM-02")!;
  const r = await runTool("propose_stock_adjustment", { location_id: "VLC-RUZ", sku: "HT-LIM-02", delta: -2, reason: "Caducado" }, ctx);
  const out = JSON.parse(r.content);
  assert.equal(out.status, "pending_approval");
  assert.equal(ctx.store.stock.get("VLC-RUZ")!.get("HT-LIM-02"), before);

  const again = await runTool("propose_stock_adjustment", { location_id: "VLC-RUZ", sku: "HT-LIM-02", delta: -2, reason: "Caducado" }, ctx);
  assert.equal(JSON.parse(again.content).action_id, out.action_id, "duplicate proposals are folded into one");

  const decision = ctx.store.decide(out.action_id, true, ctx.user.id);
  assert.equal(decision.ok, true);
  assert.equal(ctx.store.stock.get("VLC-RUZ")!.get("HT-LIM-02"), Math.round((before - 2) * 100) / 100);
  assert.equal(ctx.store.decide(out.action_id, true, ctx.user.id).ok, false, "an action runs once");
});

test("expensive adjustments need the operations director", async () => {
  const ctx = ctxFor("Marta Ruiz");
  const r = await runTool("propose_stock_adjustment", { location_id: "VLC-RUZ", sku: "AC-AOV-05", delta: -5, reason: "Garrafas rotas" }, ctx);
  const { action_id, approver } = JSON.parse(r.content);
  assert.equal(approver, "operations director");
  assert.equal(ctx.store.decide(action_id, true, ctx.user.id).ok, false);
  const ops = ctx.store.personByName("Diego Sanz")!;
  assert.equal(ctx.store.decide(action_id, true, ops.id).ok, true);
});

test("delivery note reconciliation finds the tomato overcharge to the cent", async () => {
  const ctx = ctxFor("Marta Ruiz");
  const r = await runTool("read_delivery_note", { note_id: "DN-1041" }, ctx);
  const note = JSON.parse(r.content);
  const tomato = note.lines.find((l: { sku: string }) => l.sku === "HT-TOM-01");
  assert.equal(tomato.overcharge_eur, 16.5);
  assert.equal(tomato.price_gap_pct, 22.92);
  assert.equal(note.flags.length, 1);
});

test("posting a delivery note adds stock once, after approval", async () => {
  const ctx = ctxFor("Marta Ruiz");
  const before = ctx.store.stock.get("VLC-RUZ")!.get("HT-TOM-01")!;
  const r = JSON.parse((await runTool("propose_post_delivery_note", { note_id: "DN-1041" }, ctx)).content);
  assert.equal(ctx.store.stock.get("VLC-RUZ")!.get("HT-TOM-01"), before);
  ctx.store.decide(r.action_id, true, ctx.user.id);
  assert.equal(ctx.store.stock.get("VLC-RUZ")!.get("HT-TOM-01"), before + 30);
  const twice = await runTool("propose_post_delivery_note", { note_id: "DN-1041" }, ctx);
  assert.equal(twice.isError, true);
  assert.match(twice.content, /already posted/);
});

test("a manager cannot post another location's delivery note", async () => {
  const ctx = ctxFor("Marta Ruiz");
  const r = await runTool("propose_post_delivery_note", { note_id: "DN-1043" }, ctx); // Madrid Centro
  assert.equal(r.isError, true);
});

test("shift swaps respect the 12-hour rest rule and the one-shift-a-day cap", async () => {
  const ctx = ctxFor("Marta Ruiz");
  const { store } = ctx;
  const closer = store.shifts.find((s) => s.locationId === "VLC-RUZ" && s.date === "2026-12-09" && s.end === "00:00")!;
  const name = store.person(closer.staffId)!.name;
  const morning = store.shifts.find((s) => s.locationId === "VLC-RUZ" && s.date === "2026-12-10" && s.start === "10:00" && s.staffId !== closer.staffId)!;

  // They already work on the 10th, so the daily cap blocks it first.
  const capped = await runTool("propose_shift_swap", { shift_id: morning.id, to_staff_name: name, reason: "test" }, ctx);
  assert.equal(capped.isError, true);
  assert.match(capped.content, /9-hour cap/);

  // Free their 10th: now the rest rule is what blocks a 10:00 start after closing at midnight.
  for (let i = store.shifts.length - 1; i >= 0; i--) {
    if (store.shifts[i]!.staffId === closer.staffId && store.shifts[i]!.date === "2026-12-10") store.shifts.splice(i, 1);
  }
  const rest = await runTool("propose_shift_swap", { shift_id: morning.id, to_staff_name: name, reason: "test" }, ctx);
  assert.equal(rest.isError, true);
  assert.match(rest.content, /12-hour rest/);
});

test("the loop runs tools in parallel, returns all results in one message and keeps every block", async () => {
  const store = new Store(fixedClock);
  const user = store.personByName("Diego Sanz")!;
  const model = new ScriptedGateway([
    [
      { tool: "get_stock", input: { location_id: "VLC-RUZ", only_below_par: true } },
      { tool: "get_sales", input: { location_id: "SVQ-TRI", date_from: "2026-12-01", date_to: "2026-12-07" } },
    ],
    [{ text: "Ruzafa needs tomato; Triana's delivery dropped on Saturday." }],
  ]);
  const session = new AgentSession(user, store, model, ROOT);
  const events: AgentEvent[] = [];
  await session.send("How are Ruzafa and Triana?", (e) => events.push(e));

  assert.equal(session.messages.length, 4); // user, assistant(tool_use x2), user(tool_result x2), assistant(text)
  const results = session.messages[2]!.content as { type: string }[];
  assert.equal(results.length, 2);
  assert.ok(results.every((b) => b.type === "tool_result"));
  assert.deepEqual(events.filter((e) => e.type === "tool_call").map((e) => (e as { name: string }).name), ["get_stock", "get_sales"]);
  assert.equal(events.at(-1)?.type, "stop");
});

test("the cached system prefix is identical for every user", async () => {
  const store = new Store(fixedClock);
  const a = new ScriptedGateway([[{ text: "ok" }]]);
  const b = new ScriptedGateway([[{ text: "ok" }]]);
  await new AgentSession(store.personByName("Marta Ruiz")!, store, a, ROOT).send("hola", () => {});
  await new AgentSession(store.personByName("Irene Navarro")!, store, b, ROOT).send("hola", () => {});
  const sa = a.seen[0]!.system as { text: string; cache_control?: unknown }[];
  const sb = b.seen[0]!.system as { text: string; cache_control?: unknown }[];
  assert.equal(sa[0]!.text, sb[0]!.text);
  assert.ok(sa[0]!.cache_control);
  assert.notEqual(sa[1]!.text, sb[1]!.text);
  assert.deepEqual(a.seen[0]!.tools, b.seen[0]!.tools);
});

test("the loop stops after MAX_STEPS even if the model keeps calling tools", async () => {
  const store = new Store(fixedClock);
  const turns = Array.from({ length: MAX_STEPS + 2 }, () => [{ tool: "search_procedures", input: { query: "mermas" } }]);
  const session = new AgentSession(store.personByName("Diego Sanz")!, store, new ScriptedGateway(turns), ROOT);
  const events: AgentEvent[] = [];
  await session.send("loop", (e) => events.push(e));
  assert.deepEqual(events.at(-1), { type: "stop", reason: "max_steps" });
});

test("a failed turn leaves the conversation history untouched", async () => {
  const store = new Store(fixedClock);
  const session = new AgentSession(store.personByName("Marta Ruiz")!, store, new ScriptedGateway([]), ROOT);
  await assert.rejects(session.send("hola", () => {}));
  assert.equal(session.messages.length, 0);
});
