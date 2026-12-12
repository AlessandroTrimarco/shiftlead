// The slice of the Telegram Bot API the channel uses. The bot talks to this interface, so tests
// swap in a fake and never touch the network.

export interface TgUser {
  id: number;
  username?: string;
  first_name?: string;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
}

export interface TgMessage {
  message_id: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export type InlineKeyboard = { text: string; callback_data: string }[][];

export interface TelegramApi {
  getUpdates(offset: number, timeoutSec: number): Promise<TgUpdate[]>;
  sendMessage(chatId: number, text: string, keyboard?: InlineKeyboard): Promise<{ message_id: number }>;
  editMessageText(chatId: number, messageId: number, text: string): Promise<void>;
  answerCallbackQuery(callbackId: string, text?: string, alert?: boolean): Promise<void>;
  sendChatAction(chatId: number, action: "typing"): Promise<void>;
  getMe(): Promise<TgUser>;
}

/** Long-polling client over HTTPS. No webhook, so it runs on a laptop with no public address. */
export class HttpTelegramApi implements TelegramApi {
  constructor(private readonly token: string) {}

  private async call<T>(method: string, body: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
    // The token is part of the URL, so errors name the method only, never the URL.
    if (!json.ok) throw new Error(`Telegram ${method} failed: ${json.description ?? res.status}`);
    return json.result as T;
  }

  getUpdates(offset: number, timeoutSec: number) {
    return this.call<TgUpdate[]>(
      "getUpdates",
      { offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query"] },
      (timeoutSec + 10) * 1000,
    );
  }
  sendMessage(chatId: number, text: string, keyboard?: InlineKeyboard) {
    return this.call<{ message_id: number }>("sendMessage", {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  }
  async editMessageText(chatId: number, messageId: number, text: string) {
    await this.call("editMessageText", { chat_id: chatId, message_id: messageId, text });
  }
  async answerCallbackQuery(callbackId: string, text?: string, alert = false) {
    await this.call("answerCallbackQuery", { callback_query_id: callbackId, text, show_alert: alert });
  }
  async sendChatAction(chatId: number, action: "typing") {
    await this.call("sendChatAction", { chat_id: chatId, action });
  }
  getMe() {
    return this.call<TgUser>("getMe", {});
  }
}
