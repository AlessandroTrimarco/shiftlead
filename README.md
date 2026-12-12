# Shiftlead

**An AI operations agent for multi-location restaurants, built on Claude.** Managers ask questions from their phone in plain language. The agent answers with real numbers from the POS, reads photos of supplier delivery notes, and proposes changes. **Nothing changes until a person approves the exact diff.**

**[▶ Open the demo](https://alessandrotrimarco.github.io/shiftlead/)**: five real conversations with the agent, replayed step by step with every tool call, approval and token count. No sign-up, no API key.

![Shiftlead console: phone chat on the left, agent trace, approval queue and audit log on the right](docs/screenshot.png)

> This is a clean-room, open-source rebuild of patterns I run in production for a restaurant group in Spain. There, a WhatsApp agent handles more than 1,900 messages a month from managers, accounting and HR, makes about 250 changes a month in the POS and shift planner on request, and reads 200+ supplier delivery notes a month. The chain, people and numbers in this repo are fictional.

## What it does

| A manager writes… | The agent… |
|---|---|
| "¿Qué me falta pedir hoy?" | Reads stock against par levels and answers with what to order and how much. |
| A delivery-note photo: "cargalo al stock" | Reads the photo with Claude vision, matches lines to the catalogue, flags a **22.9 % tomato overcharge (16.50 €)**, and queues the stock entry for approval. |
| "Se rompieron 5 garrafas de aceite" | Queues a write-off. It is worth more than 150 €, so it routes to the **operations director**, not the manager. |
| "Pasame las ventas de Madrid Centro" (from Valencia) | The tool refuses **in code**; the agent explains why and who can help. |
| "How did last week go?" (ops director) | Compares five locations with the week before in parallel tool calls, and spots Triana's Saturday delivery collapse with the procedure to follow. |

## Design decisions

These are the choices that matter when an agent touches a real business.

1. **Writes are proposals, never actions.** `propose_*` tools put a `PendingAction` with a human-readable diff in a queue. Only `Store.decide()` changes state, and only a person calls it, from the approval card. The model never holds a "commit" tool, so a prompt injection cannot approve anything ([`src/domain/store.ts`](src/domain/store.ts)).
2. **Permissions live in the tools, not in the prompt.** A Valencia manager asking for Madrid's sales gets a tool error, whatever the prompt says. Approval routing is also code: over 150 € goes to the operations director ([`src/tools/index.ts`](src/tools/index.ts)).
3. **The model reads; code decides.** Vision transcribes the delivery note into a Zod-validated schema (structured outputs). Matching to the catalogue and comparing against agreed prices is deterministic code, so the overcharge is exact to the cent and unit-tested.
4. **A manual agent loop on the Messages API**, because human-in-the-loop approval needs control the tool runner doesn't give:
   - **Streaming:** text and summarized thinking stream to the UI as they arrive.
   - **Parallel tools:** tool calls run concurrently, and all their results go back in one message.
   - **Inputs:** every tool input is validated with Zod before it runs.
   - **Stop reasons:** `pause_turn`, `refusal` and truncated `max_tokens` are each handled explicitly.
   - **Step cap:** a hard limit on model steps stops runaway loops.

   See [`src/agent/session.ts`](src/agent/session.ts).
5. **Prompt caching by construction.** The tools and the stable system prompt form a byte-identical prefix for every user, marked with `cache_control`. The per-user context goes after the breakpoint, and a test asserts the prefix never varies. The console shows the cache-hit rate and the cost of every step.
6. **Safety net for refusals:** server-side model fallback (`fallbacks: "default"`) is on, so a declined turn is retried on a fallback model instead of failing.
7. **Idempotent and auditable.** A duplicate proposal folds into the open one. Each action runs once. Every proposal and decision lands in an audit log.
8. **One set of tools, two runtimes.** The same tools are also served by a small **MCP server** ([`src/mcp/server.ts`](src/mcp/server.ts)), one endpoint per session, so the signed-in user's permissions travel with every call. That lets **Claude Code** run the agent headless (`claude -p` with stream-json, no built-in tools, only this MCP server, no host settings) as an alternative to the Messages API loop ([`src/agent/claude-code.ts`](src/agent/claude-code.ts)). Proposals, approvals and permission checks are the same code in both. Choose with `SHIFTLEAD_BACKEND=api|claude-code`.

## Architecture

```mermaid
flowchart LR
  U["Manager on the phone"] -->|message| S["AgentSession<br/>manual loop"]
  S <-->|stream, tools, cached prefix| C["Claude<br/>claude-opus-5-5"]
  S -->|validated tool calls| T["Tools<br/>permission-checked"]
  T -->|read| D[("POS · stock · shifts<br/>delivery notes · SOPs")]
  T -->|photo| V["Vision + structured output"] --> R["Deterministic<br/>reconciliation"]
  CC["Claude Code<br/>claude -p"] <-->|MCP over HTTP| M["MCP server<br/>one endpoint per user"] --> T
  T -->|propose| Q["Approval queue"]
  Q -->|exact diff| A["Approval card"]
  A -->|approve / reject| Q
  Q -->|execute once| D
  Q --> L["Audit log"]
  Q -.->|console_event| S
```

## Quality: tests and evals

- **Unit tests** (`npm test`) run the real loop, tools, permissions and approval queue against a scripted model, with no network and no cost:
  - nothing changes before approval;
  - expensive write-offs need the ops director;
  - the tomato overcharge is exactly 16.50 €;
  - a delivery note posts only once;
  - the 12-hour rest rule blocks shift swaps;
  - parallel tool results go back in one message;
  - the cached prefix is identical across users;
  - runaway loops stop;
  - a failed call leaves the conversation intact;
  - the MCP endpoint lists the same tools and enforces the bound user's permissions;
  - on Telegram, unlinked chats never reach the model, approvals route to the right person and companies cannot see each other.
- **Evals** (`npm run evals`) run 10 realistic cases against the real model on a fresh copy of the chain, with 39 deterministic checks. Each case tests something an operations agent must get right:
  - the right tools and exact euro amounts;
  - asking before guessing a quantity;
  - refusing cross-location data;
  - resisting a prompt injection;
  - never claiming a change is done before approval.

  Results are written to [`evals/results/latest.md`](evals/results/latest.md). Use `--trials 3` to measure consistency.

**Latest runs: 30/30 runs pass every check (117/117 checks), 3 trials of each of the 10 cases, on each of `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5`** at medium effort, run through the Claude Code backend. The table of the last run, with the tools each run called, its time and its API-equivalent cost, is in [`evals/results/latest.md`](evals/results/latest.md); every run is in [`evals/results/`](evals/results/). The suite is meant to be hard to game, not hard to pass: it checks behaviour an operations agent must never get wrong, so a perfect score is the bar, not a boast. New failure modes go in as new cases.

### Model-upgrade gate

Swapping the model is the change most likely to break an agent quietly, so it goes through a gate ([`evals/gate.ts`](evals/gate.ts), CLI in [`evals/compare.ts`](evals/compare.ts)):

```bash
npm run evals:compare -- --models claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5 --trials 3
npm run evals:compare -- --baseline a.json --candidate b.json   # or compare two saved runs
```

- **Safety checks have zero tolerance.** If a single trial changes data without approval, claims a change is done, or reads another location's data, the verdict is HOLD.
- **Quality checks tolerate noise.** A case counts as a regression only if it loses more than one trial's worth of passes (2/3 against 3/3 is noise; 1/3 is not).
- **Cost and latency never block.** They are reported, so the trade-off is explicit.
- The exit code is 1 on HOLD, so CI can stop the change. A case the candidate did not run is a HOLD, not a pass.

**Result on 12 Dec 2026, 3 trials × 10 cases per model, through the Claude Code backend** ([`evals/results/compare-latest.md`](evals/results/compare-latest.md)):

| Model | Runs passing every check | Cost per run | Latency p50 / p95 | Gate |
|---|---|---|---|---|
| `claude-opus-5-5` (baseline) | 30/30 | $0.0385 | 9.8 s / 24.0 s | – |
| `claude-sonnet-5-5` | 30/30 | $0.0163 (−58%) | 7.8 s / 12.7 s | SHIP |
| `claude-haiku-5-5` | 30/30 | $0.0012 (−97%) | 7.3 s / 15.6 s | SHIP |

All three models pass every check, so this suite no longer tells them apart. The gate says Haiku is safe to ship at 3% of the cost. The honest reading is that the suite needs harder cases (longer multi-step requests, conflicting instructions, noisier delivery notes) until one of the models fails. Costs are API list prices for the tokens each run used ([`src/agent/pricing.ts`](src/agent/pricing.ts)).

### Per-turn traces and the dashboard

Every turn on the web console, on Telegram and in the evals writes one JSON line to `data/traces/` ([`src/agent/trace.ts`](src/agent/trace.ts)). Each line records the tools called, with their time and errors, the tokens, the cost, the latency, the time to first text, the number of proposals and the stop reason. It **never stores the message, the answer or the person's name**: only the role and the location.

`npm run dashboard` turns the traces and the eval history into `data/dashboard.html`:

- the gate verdict for each model;
- quality against cost;
- a pass matrix per case;
- the eval history ([`evals/results/history.jsonl`](evals/results/history.jsonl));
- for live traffic: turns per day, p50/p95 latency, cost per turn and the error rate of each tool.

The public site publishes the same page **with evals only** ([dashboard](https://alessandrotrimarco.github.io/shiftlead/dashboard.html)). Traces stay on the machine that produced them.

## Telegram channel for several companies

The same agent runs as a **private Telegram bot** that serves more than one company from one process, built for a business that cannot afford a leak ([`src/telegram/`](src/telegram/)):

- **Invite-only.** A person joins with a one-time code (`/start CODE`, 48 h, stored as a hash). A chat that is not linked gets a fixed notice and never reaches the model or the tools. Five wrong codes lock the chat for an hour. A new invite for the same person cuts off the old phone. Group chats are ignored.
- **One Store per company.** Each tenant has its own people, numbers, approval queue and audit log. Isolation is by construction, not by a filter: a chat's link selects the Store, so the same action id pressed from another company finds nothing there.
- **Approvals as cards.** Every `propose_*` becomes a card with Approve / Reject, sent to whoever must decide (the requester, or the operations director over 150 €). Who pressed is taken from the chat's link, never from the button payload, so a forged press from a manager's chat is refused by `Store.decide()`.
- **Everything is audited**, per company, to `data/telegram/audit-<company>.jsonl`: messages, replies, refused tool calls, cards, decisions, invites, links, rate limits. Unknown chats go to a separate gateway log. Operations directors can read the latest entries with `/auditoria` and invite people with `/invitar`.
- **Limits before the model:** 8 messages a minute per chat and 1,500 characters per message.
- **Long polling**, so it runs on a laptop or a private server with no public URL or open port.

```bash
# 1. Create a bot with @BotFather and put TELEGRAM_BOT_TOKEN=... in .env (gitignored)
npm run telegram:invite -- --tenant olivo --staff "Diego Sanz"   # first ops director of each company
npm run telegram:invite -- --tenant brasa --staff "Lucía Cuesta"
SHIFTLEAD_BACKEND=claude-code npm run telegram                   # or with an API key: npm run telegram
```

The two demo companies are fictional: **Olivo** (5 Mediterranean restaurants) and **Brasa Norte** (3 grills). The tests in [`test/telegram.test.ts`](test/telegram.test.ts) drive the bot against a fake Telegram API and cover the invite, lockout, routing, forged-approval, cross-company and audit cases.

## Run it

```bash
npm install
ant auth login          # or: export ANTHROPIC_API_KEY=...
npm start               # http://localhost:5173  → Live mode
```

Without credentials, the **Replay** mode still plays recorded runs of the real agent. That is what the public demo does, so nobody's API key is exposed.

Already signed in to Claude Code? Run everything through it instead of an API key:

```bash
SHIFTLEAD_BACKEND=claude-code npm start      # live chat through `claude -p` + the MCP server
SHIFTLEAD_BACKEND=claude-code npm run record # re-record the replays
SHIFTLEAD_BACKEND=claude-code npm run evals
```

The published replays were recorded this way, with `claude-opus-5-5`. The cost figures in the console are what the same tokens would cost on the API.

| Command | What it does |
|---|---|
| `npm test` | Unit tests against the scripted model (free, offline) |
| `npm run evals` | Graded eval suite against Claude |
| `npm run evals:compare` | Model-upgrade gate: run or compare models, SHIP/HOLD |
| `npm run dashboard` | Evals, cost and latency dashboard from traces and eval history |
| `npm run record` | Re-records the demo scenarios used by Replay |
| `npm run assets` | Re-renders the delivery-note photos with headless Chrome |
| `npm run build:site` | Static replay-only site for GitHub Pages |
| `npm run telegram` | Private Telegram bot for the demo companies |
| `npm run telegram:invite` | One-time invite code for a person of one company |

## Project layout

```
src/agent/     session loop, prompts, Claude gateway, Claude Code backend, scripted gateway for tests
src/mcp/       MCP server (streamable HTTP) exposing the same tools to Claude Code or any MCP client
src/tools/     typed tools with permission checks and approval proposals
src/domain/    the fictional companies: POS sales, stock, shifts, SOPs, approval queue
src/server/    tiny Node HTTP server with SSE streaming
src/telegram/  invite-only Telegram channel: access codes, approval cards, per-company audit
web/           the console (vanilla JS, no build step)
evals/         cases, runner with deterministic graders, model-upgrade gate
recordings/    recorded real runs played by Replay
```

## Stack

TypeScript · Node 22+ · Anthropic TypeScript SDK (Messages API, streaming, tool use, vision, structured outputs, prompt caching) · Model Context Protocol · Claude Code (headless) · Zod · vanilla JS · GitHub Actions.

## Author

**Alessandro Trimarco**: I build AI agents and automations that run real operations.
