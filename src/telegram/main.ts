// Runs the agent as a private Telegram bot for the demo companies.
//   1. Create a bot with @BotFather and put TELEGRAM_BOT_TOKEN=... in .env (never commit it).
//   2. npm run telegram:invite -- --tenant olivo --staff "Diego Sanz"   → one-time code
//   3. npm run telegram   (long polling: no public URL, no open port)
import { existsSync } from "node:fs";
import path from "node:path";
import { BACKEND, RUNTIME, createSession, shutdown } from "../agent/backend.ts";
import { Store } from "../domain/store.ts";
import { TENANTS } from "../domain/tenants.ts";
import { AccessRegistry } from "./access.ts";
import { HttpTelegramApi } from "./api.ts";
import { TelegramBot } from "./bot.ts";

const ROOT = process.cwd();
if (existsSync(path.join(ROOT, ".env"))) process.loadEnvFile(path.join(ROOT, ".env"));

export const DATA_DIR = path.join(ROOT, "data", "telegram");

async function main() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error("Missing TELEGRAM_BOT_TOKEN. Create a bot with @BotFather and add the token to .env.");
    process.exit(1);
  }
  if (BACKEND === "api" && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.warn("No ANTHROPIC_API_KEY: the api backend will try the default credentials. SHIFTLEAD_BACKEND=claude-code uses a signed-in Claude Code instead.");
  }
  const api = new HttpTelegramApi(token);
  const me = await api.getMe();
  const bot = new TelegramBot({
    runtime: RUNTIME,
    api,
    access: new AccessRegistry(path.join(DATA_DIR, "access.json")),
    tenants: TENANTS.map((t) => new Store(undefined, t)),
    createSession: (user, store) => createSession(user, store, ROOT),
    auditDir: DATA_DIR,
    botUsername: me.username,
  });
  console.log(`@${me.username} running · ${RUNTIME} · companies: ${TENANTS.map((t) => t.company).join(", ")}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log("Stopping…");
    await shutdown();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  let offset = 0;
  while (!stopping) {
    try {
      const updates = await api.getUpdates(offset, 30);
      for (const u of updates) {
        offset = Math.max(offset, u.update_id + 1);
        void bot.dispatch(u);
      }
    } catch (err) {
      console.error(String((err as Error).message));
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
