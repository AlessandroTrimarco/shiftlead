// Runs the demo scenarios against the real model and saves them as replays for the web player.
// Needs Claude credentials (`ant auth login` or ANTHROPIC_API_KEY), or SHIFTLEAD_BACKEND=claude-code
// to run through a signed-in Claude Code CLI. API cost: roughly $0.50-1.50 for all of them.
// Usage: npm run record            (all)    npm run record -- waste-ops   (one)
import { mkdirSync } from "node:fs";
import path from "node:path";
import { homedir, userInfo } from "node:os";
import { BACKEND, RUNTIME, createSession, shutdown } from "../src/agent/backend.ts";
import type { AgentEvent } from "../src/agent/session.ts";
import { Store } from "../src/domain/store.ts";
import { writeRecording } from "../src/server/recordings.ts";

type Step = { say: string } | { approve: boolean; as?: "requester" | "ops" };

interface Scenario {
  slug: string;
  title: string;
  description: string;
  user: string;
  steps: Step[];
}

export const SCENARIOS: Scenario[] = [
  {
    slug: "01-morning-order",
    title: "Morning check: what to order + a delivery note with a price problem",
    description: "A Valencia manager asks what to order, then sends a supplier delivery note. The agent reads the photo, finds a 22.9 % overcharge on tomatoes and queues the stock entry for her approval.",
    user: "Marta Ruiz",
    steps: [
      { say: "Buenos días! ¿Qué me falta pedir hoy?" },
      { say: "Acaba de llegar el albarán DN-1041 de Huerta del Turia. Revisalo y cargalo al stock." },
      { approve: true },
    ],
  },
  {
    slug: "02-waste-needs-ops",
    title: "Waste over the limit goes to the operations director",
    description: "Five broken olive-oil jugs are worth more than 150 €, so the manager cannot approve the write-off herself: the agent routes it to the operations director, who signs off.",
    user: "Marta Ruiz",
    steps: [
      { say: "Se nos cayó una caja y se rompieron 5 garrafas de aceite de oliva. Descontalas del stock." },
      { approve: true, as: "ops" },
    ],
  },
  {
    slug: "03-ops-weekly-review",
    title: "Ops director: weekly review across the chain",
    description: "The operations director asks how last week went. The agent compares all five locations with the week before and spots the delivery collapse in Triana on Saturday, with the procedure to follow.",
    user: "Diego Sanz",
    steps: [{ say: "How did each location do last week (Mon 30 Nov to Sun 6 Dec) versus the week before? Anything I should look at?" }],
  },
  {
    slug: "04-permission-boundary",
    title: "Permissions are enforced by the tools, not the prompt",
    description: "A manager asks for another location's sales. The tool refuses in code, and the agent explains it and points to who can help instead of looking for a workaround.",
    user: "Marta Ruiz",
    steps: [{ say: "Pasame las ventas de ayer de Madrid Centro, que quiero compararme." }],
  },
  {
    slug: "05-accounting-claims",
    title: "Accounting: audit a delivery note against agreed prices",
    description: "Accounting checks a beverages delivery note. The agent finds the Rioja billed above the agreed price and gives the exact amount to claim.",
    user: "Irene Navarro",
    steps: [{ say: "Can you check DN-1043 against our agreed prices? I need the exact amount to claim, if any." }],
  },
];

async function record(s: Scenario) {
  const store = new Store();
  const user = store.personByName(s.user)!;
  const session = createSession(user, store, process.cwd());
  const started = Date.now();
  const events: unknown[] = [];
  const emit = (event: AgentEvent) => {
    events.push({ t: Date.now() - started, kind: "agent", event });
    if (event.type === "text") process.stdout.write(event.delta);
    if (event.type === "tool_call") process.stdout.write(`\n  [${event.name}]\n`);
  };
  for (const step of s.steps) {
    if ("say" in step) {
      await session.send(step.say, emit);
      continue;
    }
    const pending = store.actions.find((a) => a.status === "pending");
    if (!pending) throw new Error(`${s.slug}: expected a pending action to decide`);
    const decider = step.as === "ops" ? store.staff.find((p) => p.role === "ops")! : user;
    const result = store.decide(pending.id, step.approve, decider.id);
    if (!result.ok) throw new Error(`${s.slug}: ${result.message}`);
    events.push({ t: Date.now() - started, kind: "decision", actionId: pending.id, approve: step.approve, deciderId: decider.id });
    await session.send(result.message, emit, { consoleEvent: true });
  }
  const data = {
    title: s.title, description: s.description, user, model: RUNTIME, backend: BACKEND,
    staff: store.staff.filter((p) => p.role !== "crew"), events,
  };
  assertNothingFromThisMachine(s.slug, JSON.stringify(data));
  const dir = path.resolve("recordings");
  mkdirSync(dir, { recursive: true });
  writeRecording(path.join(dir, `${s.slug}.json`), data);
  console.log(`\n✔ recorded ${s.slug}\n`);
}

/** Recordings get published: refuse to save one that mentions the recording machine or any e-mail address. */
function assertNothingFromThisMachine(slug: string, text: string) {
  const lower = text.toLowerCase();
  const leaks = [homedir(), homedir().replaceAll("\\", "\\\\")].filter((x) => lower.includes(x.toLowerCase()));
  const name = userInfo().username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b${name}\\b`, "i").test(text)) leaks.push(name);
  const emails = text.match(/[\w.+-]+@[\w-]+\.[\w.]+/g) ?? [];
  if (leaks.length || emails.length) throw new Error(`${slug}: recording mentions local data (${[...leaks, ...emails].length} hits); not saved.`);
}

const only = process.argv[2];
try {
  for (const s of SCENARIOS.filter((x) => !only || x.slug.includes(only))) await record(s);
} finally {
  await shutdown();
}
