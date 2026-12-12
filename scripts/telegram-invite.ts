// One-time invite code for the Telegram bot: npm run telegram:invite -- --tenant olivo --staff "Diego Sanz"
// Use it to bring in the first operations director of each company; after that they invite people with /invitar.
import path from "node:path";
import { parseArgs } from "node:util";
import { Store, normalize } from "../src/domain/store.ts";
import { TENANTS } from "../src/domain/tenants.ts";
import { AccessRegistry, INVITE_TTL_HOURS } from "../src/telegram/access.ts";

const { values } = parseArgs({ options: { tenant: { type: "string" }, staff: { type: "string" } } });
const profile = TENANTS.find((t) => t.id === values.tenant);
if (!profile || !values.staff) {
  console.error(`Usage: --tenant ${TENANTS.map((t) => t.id).join("|")} --staff "Full name" (or S-0XX)`);
  process.exit(1);
}
const store = new Store(undefined, profile);
const who = store.person(values.staff.toUpperCase()) ?? store.staff.find((s) => normalize(s.name) === normalize(values.staff!));
if (!who || who.role === "crew") {
  console.error(`No manager, accounting or ops person called "${values.staff}" in ${profile.company}.`);
  console.error(store.staff.filter((s) => s.role !== "crew").map((s) => `  ${s.id}  ${s.name} (${s.position})`).join("\n"));
  process.exit(1);
}
const access = new AccessRegistry(path.join(process.cwd(), "data", "telegram", "access.json"));
const code = access.createInvite(profile.id, who.id, "cli");
console.log(`${who.name} · ${who.position} · ${profile.company}`);
console.log(`Code (one use, ${INVITE_TTL_HOURS} h): ${code}`);
console.log(`In Telegram, open the bot and send: /start ${code}`);
