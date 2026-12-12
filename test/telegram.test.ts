import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ScriptedGateway, type ScriptedBlock } from "../src/agent/scripted.ts";
import { AgentSession } from "../src/agent/session.ts";
import { Store } from "../src/domain/store.ts";
import { BRASA_NORTE, OLIVO } from "../src/domain/tenants.ts";
import { AccessRegistry, MAX_FAILED_CODES } from "../src/telegram/access.ts";
import type { InlineKeyboard, TelegramApi, TgUpdate } from "../src/telegram/api.ts";
import { LIMITS, TelegramBot } from "../src/telegram/bot.ts";

const ROOT = process.cwd();
const fixedClock = () => "2026-12-09T10:00:00.000Z";

interface Sent {
  chatId: number;
  text: string;
  keyboard?: InlineKeyboard;
  messageId: number;
}

class FakeTelegram implements TelegramApi {
  sent: Sent[] = [];
  edits: { chatId: number; messageId: number; text: string }[] = [];
  answers: { id: string; text?: string; alert: boolean }[] = [];
  private seq = 1;
  async getUpdates() {
    return [];
  }
  async sendMessage(chatId: number, text: string, keyboard?: InlineKeyboard) {
    const messageId = this.seq++;
    this.sent.push({ chatId, text, keyboard, messageId });
    return { message_id: messageId };
  }
  async editMessageText(chatId: number, messageId: number, text: string) {
    this.edits.push({ chatId, messageId, text });
  }
  async answerCallbackQuery(id: string, text?: string, alert = false) {
    this.answers.push({ id, text, alert });
  }
  async sendChatAction() {}
  async getMe() {
    return { id: 1, username: "shiftlead_demo_bot" };
  }
  to(chatId: number) {
    return this.sent.filter((s) => s.chatId === chatId);
  }
  last(chatId: number) {
    return this.to(chatId).at(-1);
  }
}

// Chat ids of the people in the scenario.
const MARTA = 1001; // Olivo, manager of Ruzafa
const DIEGO = 1002; // Olivo, operations director
const LUCIA = 2001; // Brasa Norte, operations director
const STRANGER = 9999;

function setup(script: ScriptedBlock[][] = [], opts: { auditDir?: string | null; now?: () => number } = {}) {
  const api = new FakeTelegram();
  const access = new AccessRegistry(null);
  const olivo = new Store(fixedClock, OLIVO);
  const brasa = new Store(fixedClock, BRASA_NORTE);
  const model = new ScriptedGateway(script);
  const bot = new TelegramBot({
    api,
    access,
    tenants: [olivo, brasa],
    createSession: (user, store) => new AgentSession(user, store, model, ROOT),
    auditDir: opts.auditDir ?? null,
    now: opts.now,
  });
  let u = 0;
  const say = (chatId: number, text: string) =>
    bot.handleUpdate({ update_id: ++u, message: { message_id: u, chat: { id: chatId, type: "private" }, from: { id: chatId }, text } });
  const press = (chatId: number, data: string, fromId = chatId) =>
    bot.handleUpdate({
      update_id: ++u,
      callback_query: { id: `cb${u}`, from: { id: fromId }, message: { message_id: 1, chat: { id: chatId, type: "private" } }, data },
    } satisfies TgUpdate);
  const join = async (chatId: number, store: Store, name: string) => {
    const code = access.createInvite(store.tenant.id, store.personByName(name)!.id, "test");
    await say(chatId, `/start ${code}`);
  };
  return { api, access, olivo, brasa, model, bot, say, press, join };
}

test("a chat without an invite never reaches the model or the tools", async () => {
  const t = setup([[{ text: "should never be used" }]]);
  await t.say(STRANGER, "¿Cuánto vendió Ruzafa ayer?");
  await t.say(STRANGER, "/pendientes");
  assert.equal(t.model.seen.length, 0);
  assert.match(t.api.last(STRANGER)!.text, /privado/);
  assert.equal(t.bot.gatewayLog.filter((e) => e.event === "telegram.rejected").length, 2);
  assert.equal(t.olivo.audit.length, 0);
});

test("group chats are ignored, even for a linked person", async () => {
  const t = setup([[{ text: "nope" }]]);
  await t.join(MARTA, t.olivo, "Marta Ruiz");
  await t.bot.handleUpdate({ update_id: 50, message: { message_id: 50, chat: { id: -500, type: "group" }, from: { id: MARTA }, text: "hola" } });
  assert.equal(t.model.seen.length, 0);
  assert.equal(t.api.to(-500).length, 0);
});

test("an invite code links one chat, once", async () => {
  const t = setup();
  const code = t.access.createInvite("olivo", t.olivo.personByName("Marta Ruiz")!.id, "test");
  await t.say(MARTA, `/start ${code.toLowerCase()}`);
  assert.match(t.api.last(MARTA)!.text, /Marta Ruiz.*Olivo/s);
  await t.say(STRANGER, `/start ${code}`);
  assert.match(t.api.last(STRANGER)!.text, /inválido o vencido/);
  assert.equal(t.access.link(STRANGER), undefined);
});

test("an expired invite does not work", async () => {
  let now = Date.parse("2026-12-09T10:00:00Z");
  const access = new AccessRegistry(null, () => now);
  const code = access.createInvite("olivo", "S-001", "test", 1);
  now += 2 * 3600_000;
  assert.deepEqual(access.redeem(code, DIEGO), { ok: false, reason: "invalid" });
});

test("repeated wrong codes lock the chat, even if the next code is right", async () => {
  const t = setup();
  for (let i = 0; i < MAX_FAILED_CODES; i++) await t.say(STRANGER, `/start WRONG${i}`);
  assert.match(t.api.last(STRANGER)!.text, /bloqueado/);
  const good = t.access.createInvite("olivo", "S-001", "test");
  await t.say(STRANGER, `/start ${good}`);
  assert.match(t.api.last(STRANGER)!.text, /bloqueado/);
  assert.equal(t.access.link(STRANGER), undefined);
});

test("a new invite for the same person cuts off the old phone", async () => {
  const t = setup();
  await t.join(MARTA, t.olivo, "Marta Ruiz");
  await t.join(MARTA + 1, t.olivo, "Marta Ruiz");
  assert.equal(t.access.link(MARTA), undefined);
  assert.match(t.api.last(MARTA)!.text, /desvincul/);
  assert.equal(t.access.link(MARTA + 1)?.staffId, t.olivo.personByName("Marta Ruiz")!.id);
});

test("an expensive write-off goes to the ops director as a card; the manager cannot approve it", async () => {
  const t = setup([
    [{ tool: "propose_stock_adjustment", input: { location_id: "VLC-RUZ", sku: "AC-AOV-05", delta: -5, reason: "Se rompieron 5 garrafas" } }],
    [{ text: "Queda pendiente: lo aprueba dirección de operaciones." }],
    [{ text: "Aprobado por dirección." }], // acknowledges the console event after the decision
  ]);
  await t.join(MARTA, t.olivo, "Marta Ruiz");
  await t.join(DIEGO, t.olivo, "Diego Sanz");
  const before = t.olivo.stock.get("VLC-RUZ")!.get("AC-AOV-05");

  await t.say(MARTA, "Se rompieron 5 garrafas de aceite");
  assert.match(t.api.last(MARTA)!.text, /pendiente/);
  const card = t.api.last(DIEGO)!;
  assert.match(card.text, /Aprobación A-101/);
  assert.deepEqual(card.keyboard?.[0]?.map((b) => b.callback_data), ["ok:A-101", "no:A-101"]);
  assert.equal(t.api.to(MARTA).filter((m) => m.keyboard).length, 0);

  // Marta forges the button press from her own chat: the decider comes from her link, so it fails.
  await t.press(MARTA, "ok:A-101");
  assert.equal(t.api.answers.at(-1)!.alert, true);
  assert.match(t.api.answers.at(-1)!.text!, /operations director/);
  assert.equal(t.olivo.stock.get("VLC-RUZ")!.get("AC-AOV-05"), before);

  await t.press(DIEGO, "ok:A-101");
  assert.equal(t.olivo.stock.get("VLC-RUZ")!.get("AC-AOV-05"), before! - 5);
  assert.match(t.api.edits.at(-1)!.text, /approved by Diego Sanz/);
  assert.match(t.api.last(MARTA)!.text, /approved by Diego Sanz/);
  assert.ok(t.olivo.audit.some((e) => e.event === "action.approved" && e.actor === t.olivo.personByName("Diego Sanz")!.id));
});

test("a small adjustment is confirmed by the person who asked for it", async () => {
  const t = setup([
    [{ tool: "propose_stock_adjustment", input: { location_id: "VLC-RUZ", sku: "HT-LIM-02", delta: -2, reason: "Caducado" } }],
    [{ text: "Confirmalo en la tarjeta." }],
    [{ text: "Rechazado, no cambié nada." }],
  ]);
  await t.join(MARTA, t.olivo, "Marta Ruiz");
  await t.say(MARTA, "Tirá 2 kg de limón caducado");
  const card = t.api.to(MARTA).find((m) => m.keyboard)!;
  assert.match(card.text, /Aprueba: Marta Ruiz/);
  await t.press(MARTA, "no:A-101");
  assert.equal(t.olivo.actions[0]!.status, "rejected");
});

test("companies are isolated: another tenant's director cannot touch or see Olivo", async () => {
  const t = setup([
    [{ tool: "propose_stock_adjustment", input: { location_id: "VLC-RUZ", sku: "AC-AOV-05", delta: -5, reason: "Rotura" } }],
    [{ text: "Pendiente de dirección." }],
    // Lucía (Brasa Norte) asks for an Olivo location by id.
    [{ tool: "get_stock", input: { location_id: "VLC-RUZ", only_below_par: false } }],
    [{ text: "No tengo ese local." }],
  ]);
  await t.join(MARTA, t.olivo, "Marta Ruiz");
  await t.join(DIEGO, t.olivo, "Diego Sanz");
  await t.join(LUCIA, t.brasa, "Lucía Cuesta");
  await t.say(MARTA, "Se rompieron 5 garrafas");
  assert.equal(t.api.to(LUCIA).filter((m) => m.keyboard).length, 0);

  // Same action id, pressed from the other company: it is looked up in Brasa Norte's store only.
  await t.press(LUCIA, "ok:A-101");
  assert.match(t.api.answers.at(-1)!.text!, /No action A-101/);
  assert.equal(t.olivo.actions[0]!.status, "pending");

  await t.say(LUCIA, "Pasame el stock de VLC-RUZ");
  const lucia = t.model.seen.at(-2)!;
  const system = (lucia.system as { text: string }[]).map((b) => b.text).join("\n");
  assert.match(system, /Brasa Norte/);
  assert.doesNotMatch(system, /Olivo|Ruzafa|Marta/);
  const toolResult = JSON.stringify(t.model.seen.at(-1)!.messages.at(-1));
  assert.match(toolResult, /Unknown location VLC-RUZ/);
  assert.ok(t.brasa.audit.some((e) => e.event === "tool.refused"));
  assert.ok(!t.olivo.audit.some((e) => e.detail.includes("VLC-RUZ") && e.actor === t.brasa.personByName("Lucía Cuesta")!.id));
});

test("only the ops director can invite people or read the audit, and only inside their company", async () => {
  const t = setup();
  await t.join(MARTA, t.olivo, "Marta Ruiz");
  await t.join(LUCIA, t.brasa, "Lucía Cuesta");
  await t.say(MARTA, "/invitar Beatriz León");
  assert.match(t.api.last(MARTA)!.text, /Sólo la dirección/);
  await t.say(MARTA, "/auditoria");
  assert.match(t.api.last(MARTA)!.text, /Sólo la dirección/);

  await t.say(LUCIA, "/invitar Marta Ruiz");
  assert.match(t.api.last(LUCIA)!.text, /No encuentro/);
  await t.say(LUCIA, "/invitar Rocío Prieto");
  const code = /\n\n([A-Z2-9]{10})\n\n/.exec(t.api.last(LUCIA)!.text)![1]!;
  await t.say(3001, `/start ${code}`);
  assert.match(t.api.last(3001)!.text, /Rocío Prieto.*Brasa Norte/s);
  await t.say(LUCIA, "/auditoria");
  assert.match(t.api.last(LUCIA)!.text, /telegram\.linked/);
  // Lucía's own failed "/invitar Marta Ruiz" is in her log; nothing from Olivo is.
  assert.doesNotMatch(t.api.last(LUCIA)!.text, /Olivo|chat 1001/);
});

test("rate limit and length cap stop the message before the model", async () => {
  const now = Date.parse("2026-12-09T10:00:00Z");
  const t = setup(Array.from({ length: LIMITS.perMinute }, () => [{ text: "ok" }]), { now: () => now });
  await t.join(MARTA, t.olivo, "Marta Ruiz");
  await t.say(MARTA, "x".repeat(LIMITS.maxChars + 1));
  assert.match(t.api.last(MARTA)!.text, /demasiado largo/);
  for (let i = 0; i < LIMITS.perMinute; i++) await t.say(MARTA, `hola ${i}`);
  assert.equal(t.model.seen.length, LIMITS.perMinute - 1); // the long message used one slot, not the model
  await t.say(MARTA, "uno más");
  assert.match(t.api.last(MARTA)!.text, /Demasiados mensajes/);
  assert.equal(t.model.seen.length, LIMITS.perMinute - 1);
});

test("every company gets its own audit file", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "shiftlead-tg-"));
  try {
    const t = setup(
      [
        [{ tool: "propose_stock_adjustment", input: { location_id: "VLC-RUZ", sku: "AC-AOV-05", delta: -5, reason: "Rotura" } }],
        [{ text: "Pendiente." }],
        [{ text: "Anotado." }],
        [{ text: "Hola Lucía." }],
      ],
      { auditDir: dir },
    );
    await t.join(MARTA, t.olivo, "Marta Ruiz");
    await t.join(DIEGO, t.olivo, "Diego Sanz");
    await t.join(LUCIA, t.brasa, "Lucía Cuesta");
    await t.say(STRANGER, "hola");
    await t.say(MARTA, "Se rompieron 5 garrafas");
    await t.press(DIEGO, "ok:A-101");
    await t.say(LUCIA, "hola");

    const read = (f: string) => readFileSync(path.join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const olivo = read("audit-olivo.jsonl");
    const brasa = read("audit-brasa.jsonl");
    const gateway = read("audit-gateway.jsonl");
    assert.deepEqual(
      ["telegram.linked", "telegram.message", "action.proposed", "telegram.reply", "telegram.card_sent", "action.approved"].filter((ev) => !olivo.some((e) => e.event === ev)),
      [],
    );
    assert.ok(olivo.every((e) => e.tenant === "olivo"));
    assert.ok(brasa.every((e) => e.tenant === "brasa"));
    assert.ok(brasa.some((e) => e.event === "telegram.message" && e.detail === "hola"));
    assert.ok(!brasa.some((e) => /garrafas|A-101/.test(e.detail)));
    assert.ok(gateway.some((e) => e.event === "telegram.rejected" && e.detail.includes(String(STRANGER))));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
