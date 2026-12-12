import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { ChatSession } from "../agent/backend.ts";
import { EFFORT } from "../agent/model.ts";
import type { AgentEvent } from "../agent/session.ts";
import { startTrace } from "../agent/trace.ts";
import { normalize, type Store } from "../domain/store.ts";
import type { PendingAction, Staff } from "../domain/types.ts";
import type { AccessRegistry, Link } from "./access.ts";
import { INVITE_TTL_HOURS } from "./access.ts";
import type { InlineKeyboard, TelegramApi, TgCallbackQuery, TgMessage, TgUpdate } from "./api.ts";

export const LIMITS = {
  /** Messages per chat in a sliding minute. Each one can cost a model call. */
  perMinute: 8,
  maxChars: 1500,
  /** Telegram rejects messages over 4096 characters. */
  chunk: 3900,
};

const PRIVATE_NOTICE = "Este asistente es privado. Pedile un código de invitación a tu responsable y mandá /start CÓDIGO.";
const HELP = [
  "Escribime como a un compañero: ventas, stock, turnos, mermas.",
  "Nada cambia sin aprobación: cada cambio llega como tarjeta con Aprobar / Rechazar.",
  "",
  "/pendientes  cambios que esperan tu aprobación",
  "/yo  con quién estás hablando",
  "/salir  desvincular este chat",
  "Dirección de operaciones: /auditoria, /invitar Nombre",
].join("\n");

export interface BotOptions {
  api: TelegramApi;
  access: AccessRegistry;
  /** One Store per company. The chat's link decides which one it reaches, never the message. */
  tenants: Store[];
  createSession: (user: Staff, store: Store) => ChatSession;
  /** Folder for the JSONL audit files, one per company. null keeps them in memory (tests). */
  auditDir: string | null;
  botUsername?: string;
  now?: () => number;
  /** Model label written to the per-turn traces. */
  runtime?: string;
}

interface Card {
  chatId: number;
  messageId: number;
  text: string;
}

/**
 * Telegram channel for the agent, built for a company that cannot afford a leak:
 * - only chats linked by a one-time invite reach the model; everyone else gets a fixed notice;
 * - each company has its own Store, so one tenant's people, numbers and actions are unreachable from another;
 * - changes stay proposals until the right person presses Approve, and who pressed is taken from the
 *   chat's link, not from the button;
 * - every message, card, decision and refusal is appended to that company's audit file.
 */
export class TelegramBot {
  private readonly tenants = new Map<string, Store>();
  private readonly sessions = new Map<string, ChatSession>();
  private readonly cards = new Map<string, Card[]>();
  private readonly announced = new Set<string>();
  private readonly flushed = new Map<string, number>();
  private readonly recent = new Map<number, number[]>();
  private readonly queues = new Map<number, Promise<void>>();
  /** Audit lines for events with no company (unknown chats). Also written to audit-gateway.jsonl. */
  readonly gatewayLog: { at: string; event: string; detail: string }[] = [];
  private readonly now: () => number;

  constructor(private readonly o: BotOptions) {
    for (const s of o.tenants) this.tenants.set(s.tenant.id, s);
    this.now = o.now ?? (() => Date.now());
    if (o.auditDir) mkdirSync(o.auditDir, { recursive: true });
  }

  store(tenant: string): Store | undefined {
    return this.tenants.get(tenant);
  }

  /** Updates from different chats run concurrently; updates from one chat keep their order. */
  dispatch(update: TgUpdate): Promise<void> {
    const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id ?? update.callback_query?.from.id ?? 0;
    const prev = this.queues.get(chatId) ?? Promise.resolve();
    const next = prev.then(() => this.handleUpdate(update)).catch((err) => this.gateway("telegram.error", String((err as Error).message)));
    this.queues.set(chatId, next);
    return next;
  }

  async handleUpdate(update: TgUpdate): Promise<void> {
    if (update.callback_query) await this.onCallback(update.callback_query);
    else if (update.message) await this.onMessage(update.message);
  }

  // ---------- messages ----------

  private async onMessage(msg: TgMessage) {
    const chatId = msg.chat.id;
    if (msg.chat.type !== "private") {
      // Groups would let anyone in the group read answers meant for one person.
      this.gateway("telegram.rejected", `chat ${chatId}: ${msg.chat.type} chats are not served`);
      return;
    }
    const text = (msg.text ?? "").trim();
    const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/i.exec(text);
    if (start) return this.onStart(chatId, start[1], msg.from?.username);

    const link = this.o.access.link(chatId);
    const ctx = link && this.resolve(link);
    if (!ctx) {
      this.gateway("telegram.rejected", `chat ${chatId}: not linked`);
      await this.reply(chatId, PRIVATE_NOTICE);
      return;
    }
    const { store, user } = ctx;
    const audit = (event: string, detail: string) => store.log(user.id, event, detail);

    if (!text) {
      audit("telegram.ignored", "non-text message");
      await this.reply(chatId, "Por ahora sólo leo mensajes de texto.");
      return this.flush(store);
    }
    if (!this.allow(chatId)) {
      audit("telegram.rate_limited", `${text.length} chars`);
      await this.reply(chatId, "Demasiados mensajes seguidos. Esperá un minuto y seguimos.");
      return this.flush(store);
    }
    if (text.length > LIMITS.maxChars) {
      audit("telegram.too_long", `${text.length} chars`);
      await this.reply(chatId, `Mensaje demasiado largo (máximo ${LIMITS.maxChars} caracteres).`);
      return this.flush(store);
    }

    const command = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
    if (command) {
      audit("telegram.command", text.slice(0, 200));
      await this.onCommand(chatId, link!, store, user, command[1]!.toLowerCase(), (command[2] ?? "").trim());
      return this.flush(store);
    }

    audit("telegram.message", text);
    await this.o.api.sendChatAction(chatId, "typing").catch(() => {});
    const session = this.session(store, user);
    let answer = "";
    let failure = "";
    const trace = startTrace({ channel: "telegram", runtime: this.o.runtime ?? "unknown", effort: EFFORT, user, prompt: text });
    try {
      await session.send(text, trace.wrap((e: AgentEvent) => {
        if (e.type === "text") answer += e.delta;
        else if (e.type === "error") failure = e.message;
        else if (e.type === "stop" && e.reason === "refusal") failure = "No puedo ayudar con ese pedido.";
        else if (e.type === "tool_result" && e.isError) audit("tool.refused", `${e.name}: ${e.content.slice(0, 200)}`);
      }));
      trace.finish();
    } catch (err) {
      trace.finish(err);
      audit("telegram.agent_error", String((err as Error).message).slice(0, 200));
      failure = "No pude responder ahora. Probá de nuevo en un momento.";
    }
    const out = (answer.trim() || failure || "Listo.").trim();
    audit("telegram.reply", out);
    await this.reply(chatId, out);
    await this.announceNewActions(store);
    this.flush(store);
  }

  private async onStart(chatId: number, code: string | undefined, username?: string) {
    const existing = this.o.access.link(chatId);
    const ctx = existing && this.resolve(existing);
    if (!code) {
      if (ctx) return this.reply(chatId, `Hola ${ctx.user.name}. ${HELP}`);
      this.gateway("telegram.rejected", `chat ${chatId}: /start without code`);
      return this.reply(chatId, PRIVATE_NOTICE);
    }
    const r = this.o.access.redeem(code, chatId, username);
    if (!r.ok) {
      this.gateway("telegram.invite_failed", `chat ${chatId}: ${r.reason}`);
      const why = {
        locked: "Demasiados códigos incorrectos. Este chat queda bloqueado una hora.",
        invalid: "Código inválido o vencido. Pedile uno nuevo a tu responsable.",
        already_linked: "Este chat ya está vinculado. Mandá /salir primero si querés cambiar de persona.",
      }[r.reason];
      return this.reply(chatId, why);
    }
    const linked = this.resolve(r.link);
    if (!linked) {
      this.o.access.unlink(chatId);
      return this.reply(chatId, "Ese código ya no es válido.");
    }
    linked.store.log(linked.user.id, "telegram.linked", `chat ${chatId}${username ? ` (@${username})` : ""}`);
    for (const old of r.replaced) {
      if (old === chatId) continue;
      linked.store.log(linked.user.id, "telegram.unlinked", `chat ${old} replaced by a new invite`);
      await this.reply(old, "Este chat se desvinculó: tu acceso pasó a otro dispositivo.").catch(() => {});
    }
    this.flush(linked.store);
    const where = linked.user.locationId ? linked.store.location(linked.user.locationId)?.name : "toda la cadena";
    await this.reply(chatId, `Listo, ${linked.user.name}. Estás conectado a ${linked.store.tenant.company} (${where}).\n\n${HELP}`);
  }

  private async onCommand(chatId: number, link: Link, store: Store, user: Staff, cmd: string, arg: string) {
    switch (cmd) {
      case "ayuda":
      case "help":
        return this.reply(chatId, HELP);
      case "yo":
        return this.reply(chatId, `${user.name} · ${user.position} · ${store.tenant.company}${user.locationId ? ` · ${store.location(user.locationId)?.name}` : ""}`);
      case "pendientes": {
        const mine = store.actions.filter((a) => a.status === "pending" && canDecide(user, a));
        if (mine.length === 0) return this.reply(chatId, "No tenés cambios esperando aprobación.");
        for (const a of mine) await this.sendCard(store, a, [chatId]);
        return;
      }
      case "auditoria": {
        if (user.role !== "ops") return this.reply(chatId, "Sólo la dirección de operaciones ve la auditoría.");
        const last = store.audit.slice(-12).map((e) => `${e.at.slice(5, 16).replace("T", " ")} ${store.person(e.actor)?.name ?? e.actor} · ${e.event} · ${e.detail.slice(0, 80)}`);
        return this.reply(chatId, last.length ? `Últimos registros de ${store.tenant.company}:\n\n${last.join("\n")}` : "La auditoría está vacía.");
      }
      case "invitar": {
        if (user.role !== "ops") return this.reply(chatId, "Sólo la dirección de operaciones puede invitar gente.");
        const who = findStaff(store, arg);
        if (!who) return this.reply(chatId, "No encuentro a esa persona en tu empresa. Usá el nombre completo o el código S-0XX.");
        if (who.role === "crew") return this.reply(chatId, `${who.name} es personal de sala o cocina; el asistente es para encargados, contabilidad y dirección.`);
        const code = this.o.access.createInvite(store.tenant.id, who.id, user.id);
        store.log(user.id, "telegram.invite_created", `for ${who.id} ${who.name}`);
        const deepLink = this.o.botUsername ? `\nO que abra: https://t.me/${this.o.botUsername}?start=${code}` : "";
        return this.reply(chatId, `Código para ${who.name} (un solo uso, vence en ${INVITE_TTL_HOURS} h):\n\n${code}\n\nQue abra el bot y mande /start ${code}${deepLink}`);
      }
      case "salir": {
        this.o.access.unlink(chatId);
        this.sessions.delete(`${link.tenant}:${link.staffId}`);
        store.log(user.id, "telegram.unlinked", `chat ${chatId} by the user`);
        return this.reply(chatId, "Chat desvinculado. Para volver necesitás un código nuevo.");
      }
      default:
        return this.reply(chatId, `No conozco /${cmd}.\n\n${HELP}`);
    }
  }

  // ---------- approvals ----------

  private async announceNewActions(store: Store) {
    for (const a of store.actions) {
      const key = `${store.tenant.id}:${a.id}`;
      if (a.status !== "pending" || this.announced.has(key)) continue;
      this.announced.add(key);
      const targets = this.approverChats(store, a);
      if (targets.length === 0) {
        store.log("system", "telegram.no_approver", `${a.id}: nobody who can approve it has Telegram linked`);
        for (const c of this.o.access.chatsFor(store.tenant.id, a.requestedBy)) {
          await this.reply(c, `${a.id} quedó en la cola, pero nadie que pueda aprobarlo tiene Telegram vinculado todavía.`);
        }
        continue;
      }
      await this.sendCard(store, a, targets);
    }
  }

  private approverChats(store: Store, a: PendingAction): number[] {
    const people = a.approver === "ops" ? store.staff.filter((s) => s.role === "ops") : store.staff.filter((s) => s.id === a.requestedBy);
    return people.flatMap((p) => this.o.access.chatsFor(store.tenant.id, p.id));
  }

  private async sendCard(store: Store, a: PendingAction, chats: number[]) {
    const requester = store.person(a.requestedBy)?.name ?? a.requestedBy;
    const who = a.approver === "ops" ? "dirección de operaciones" : requester;
    const text = [`Aprobación ${a.id}`, a.summary, "", ...a.diff, "", `Pidió: ${requester} · Aprueba: ${who}`].join("\n");
    const keyboard: InlineKeyboard = [[
      { text: "Aprobar", callback_data: `ok:${a.id}` },
      { text: "Rechazar", callback_data: `no:${a.id}` },
    ]];
    const key = `${store.tenant.id}:${a.id}`;
    const list = this.cards.get(key) ?? [];
    for (const chatId of chats) {
      const sent = await this.o.api.sendMessage(chatId, text, keyboard);
      list.push({ chatId, messageId: sent.message_id, text });
      store.log("system", "telegram.card_sent", `${a.id} to ${store.person(this.o.access.link(chatId)?.staffId ?? "")?.name ?? `chat ${chatId}`}`);
    }
    this.cards.set(key, list);
  }

  private async onCallback(cq: TgCallbackQuery) {
    const chatId = cq.message?.chat.id ?? cq.from.id;
    const link = this.o.access.link(chatId);
    const ctx = link && this.resolve(link);
    // In a private chat the person pressing is the chat owner; anything else is not ours.
    if (!ctx || cq.from.id !== chatId) {
      this.gateway("telegram.callback_rejected", `chat ${chatId} from ${cq.from.id}`);
      return this.o.api.answerCallbackQuery(cq.id, "No autorizado.", true);
    }
    const { store, user } = ctx;
    const m = /^(ok|no):(A-\d+)$/.exec(cq.data ?? "");
    if (!m) return this.o.api.answerCallbackQuery(cq.id);
    const approve = m[1] === "ok";
    const actionId = m[2]!;
    // The decider is the linked person, and the action is looked up only in that person's company.
    const r = store.decide(actionId, approve, user.id);
    if (!r.ok) {
      store.log(user.id, "telegram.decision_refused", `${actionId}: ${r.message}`);
      await this.o.api.answerCallbackQuery(cq.id, r.message, true);
      return this.flush(store);
    }
    await this.o.api.answerCallbackQuery(cq.id, approve ? "Aprobado" : "Rechazado");
    const key = `${store.tenant.id}:${actionId}`;
    for (const card of this.cards.get(key) ?? []) {
      await this.o.api.editMessageText(card.chatId, card.messageId, `${card.text}\n\n→ ${r.message}`).catch(() => {});
    }
    this.cards.delete(key);
    const action = store.actions.find((a) => a.id === actionId)!;
    if (action.requestedBy !== user.id) {
      for (const c of this.o.access.chatsFor(store.tenant.id, action.requestedBy)) await this.reply(c, r.message);
    }
    // The requester's conversation learns the outcome, as with the web console's console_event.
    const requester = store.person(action.requestedBy);
    const session = requester && this.sessions.get(`${store.tenant.id}:${requester.id}`);
    if (session) await session.send(r.message, () => {}, { consoleEvent: true }).catch(() => {});
    this.flush(store);
  }

  // ---------- plumbing ----------

  private resolve(link: Link): { store: Store; user: Staff } | undefined {
    const store = this.tenants.get(link.tenant);
    const user = store?.person(link.staffId);
    if (!store || !user || user.role === "crew") return undefined;
    return { store, user };
  }

  private session(store: Store, user: Staff): ChatSession {
    const key = `${store.tenant.id}:${user.id}`;
    let s = this.sessions.get(key);
    if (!s) {
      s = this.o.createSession(user, store);
      this.sessions.set(key, s);
    }
    return s;
  }

  private allow(chatId: number): boolean {
    const now = this.now();
    const times = (this.recent.get(chatId) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= LIMITS.perMinute) {
      this.recent.set(chatId, times);
      return false;
    }
    times.push(now);
    this.recent.set(chatId, times);
    return true;
  }

  private async reply(chatId: number, text: string) {
    for (let i = 0; i < text.length; i += LIMITS.chunk) await this.o.api.sendMessage(chatId, text.slice(i, i + LIMITS.chunk));
  }

  private gateway(event: string, detail: string) {
    const entry = { at: new Date(this.now()).toISOString(), event, detail };
    this.gatewayLog.push(entry);
    if (this.o.auditDir) appendFileSync(path.join(this.o.auditDir, "audit-gateway.jsonl"), `${JSON.stringify(entry)}\n`);
  }

  /** Appends the company's new audit entries to its own file. Files are never shared between companies. */
  private flush(store: Store) {
    const from = this.flushed.get(store.tenant.id) ?? 0;
    const fresh = store.audit.slice(from);
    this.flushed.set(store.tenant.id, store.audit.length);
    if (!this.o.auditDir || fresh.length === 0) return;
    const lines = fresh.map((e) => JSON.stringify({ tenant: store.tenant.id, ...e })).join("\n");
    appendFileSync(path.join(this.o.auditDir, `audit-${store.tenant.id}.jsonl`), `${lines}\n`);
  }
}

function canDecide(user: Staff, a: PendingAction): boolean {
  if (user.role === "ops") return true;
  return a.approver === "requester" && a.requestedBy === user.id;
}

function findStaff(store: Store, arg: string): Staff | undefined {
  if (!arg) return undefined;
  const byId = store.person(arg.toUpperCase());
  if (byId) return byId;
  const n = normalize(arg);
  return store.staff.find((s) => normalize(s.name) === n);
}
