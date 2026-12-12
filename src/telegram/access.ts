import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A Telegram chat bound to one person of one company. */
export interface Link {
  chatId: number;
  tenant: string;
  staffId: string;
  linkedAt: string;
  telegramUser?: string;
}

interface Invite {
  /** sha256 of the code: a copy of the file does not hand out working invites. */
  hash: string;
  tenant: string;
  staffId: string;
  createdBy: string;
  expiresAt: string;
}

interface State {
  links: Link[];
  invites: Invite[];
}

export const INVITE_TTL_HOURS = 48;
export const MAX_FAILED_CODES = 5;
const LOCKOUT_MS = 60 * 60 * 1000;
// No 0/O, 1/I/L: codes get read out loud and typed on phones.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Who may talk to the bot. Access is by one-time invite code only: there is no sign-up, and a chat
 * that is not linked never reaches the model or the tools. Linking a person to a new chat drops the
 * old chat, so a lost phone is cut off by sending a new invite.
 */
export class AccessRegistry {
  private state: State = { links: [], invites: [] };
  private failures = new Map<number, { count: number; until: number }>();

  constructor(
    private readonly file: string | null,
    private readonly clock: () => number = () => Date.now(),
  ) {
    this.load();
  }

  /** Re-read before every use, so codes made by the CLI while the bot runs are not lost. */
  private load() {
    if (this.file && existsSync(this.file)) this.state = JSON.parse(readFileSync(this.file, "utf8")) as State;
  }

  private save() {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.state, null, 2));
  }

  createInvite(tenant: string, staffId: string, createdBy: string, ttlHours = INVITE_TTL_HOURS): string {
    this.load();
    const bytes = randomBytes(10);
    const code = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
    const now = this.clock();
    // An unredeemed earlier invite for the same person stops working.
    this.state.invites = this.state.invites.filter(
      (i) => Date.parse(i.expiresAt) > now && !(i.tenant === tenant && i.staffId === staffId),
    );
    this.state.invites.push({ hash: sha256(code), tenant, staffId, createdBy, expiresAt: new Date(now + ttlHours * 3600_000).toISOString() });
    this.save();
    return code;
  }

  /** Redeems a code for a chat. Codes are single use; repeated wrong codes lock the chat for an hour. */
  redeem(code: string, chatId: number, telegramUser?: string): { ok: true; link: Link; replaced: number[] } | { ok: false; reason: "locked" | "invalid" | "already_linked" } {
    this.load();
    const now = this.clock();
    const f = this.failures.get(chatId);
    if (f && f.until > now) return { ok: false, reason: "locked" };
    if (this.link(chatId)) return { ok: false, reason: "already_linked" };

    const hash = sha256(code.trim().toUpperCase());
    const invite = this.state.invites.find((i) => i.hash === hash && Date.parse(i.expiresAt) > now);
    if (!invite) {
      const lockoutOver = f !== undefined && f.until !== 0 && f.until <= now;
      const count = (lockoutOver ? 0 : f?.count ?? 0) + 1;
      this.failures.set(chatId, { count, until: count >= MAX_FAILED_CODES ? now + LOCKOUT_MS : 0 });
      return { ok: false, reason: count >= MAX_FAILED_CODES ? "locked" : "invalid" };
    }
    this.failures.delete(chatId);
    this.state.invites = this.state.invites.filter((i) => i !== invite);
    const replaced = this.chatsFor(invite.tenant, invite.staffId);
    this.state.links = this.state.links.filter((l) => !(l.tenant === invite.tenant && l.staffId === invite.staffId));
    const link: Link = { chatId, tenant: invite.tenant, staffId: invite.staffId, linkedAt: new Date(now).toISOString(), telegramUser };
    this.state.links.push(link);
    this.save();
    return { ok: true, link, replaced };
  }

  link(chatId: number): Link | undefined {
    this.load();
    return this.state.links.find((l) => l.chatId === chatId);
  }

  chatsFor(tenant: string, staffId: string): number[] {
    this.load();
    return this.state.links.filter((l) => l.tenant === tenant && l.staffId === staffId).map((l) => l.chatId);
  }

  unlink(chatId: number): Link | undefined {
    this.load();
    const link = this.link(chatId);
    if (!link) return undefined;
    this.state.links = this.state.links.filter((l) => l !== link);
    this.save();
    return link;
  }
}
