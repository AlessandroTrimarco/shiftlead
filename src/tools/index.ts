import { readFile } from "node:fs/promises";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { ExtractedNote, ModelGateway } from "../agent/model.ts";
import { searchProcedures } from "../domain/procedures.ts";
import { addDays, round2 } from "../domain/seed.ts";
import { OPS_APPROVAL_THRESHOLD_EUR, normalize, type Store } from "../domain/store.ts";
import type { Channel, Staff } from "../domain/types.ts";

export interface ToolContext {
  store: Store;
  user: Staff;
  model: Pick<ModelGateway, "extractDeliveryNote">;
  rootDir: string;
  /** Extractions already done this session, so posting a note does not pay for vision twice. */
  noteCache: Map<string, ReconciledNote>;
}

export class ToolError extends Error {}

type Handler = (input: any, ctx: ToolContext) => Promise<unknown>;

interface ToolSpec {
  definition: Anthropic.Beta.Messages.BetaTool;
  schema: z.ZodType;
  /** Writes never execute here: they queue an action that a person approves in the console. */
  writes: boolean;
  run: Handler;
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  schema: z.ZodType,
  writes: boolean,
  run: Handler,
): ToolSpec {
  return {
    definition: {
      name,
      description,
      strict: true,
      eager_input_streaming: true,
      input_schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
    },
    schema,
    writes,
    run,
  };
}

// ---------- permission checks live in code, not in the prompt ----------

function assertLocationAccess(ctx: ToolContext, locationId: string) {
  if (!ctx.store.location(locationId)) throw new ToolError(`Unknown location ${locationId}.`);
  if (ctx.user.role === "manager" && ctx.user.locationId !== locationId) {
    throw new ToolError(`${ctx.user.name} manages ${ctx.user.locationId} and cannot see or change ${locationId}.`);
  }
}

function locationsFor(ctx: ToolContext, requested: string): string[] {
  if (requested === "ALL") {
    if (ctx.user.role === "manager") throw new ToolError("Managers can only query their own location.");
    return ctx.store.locations.map((l) => l.id);
  }
  assertLocationAccess(ctx, requested);
  return [requested];
}

// ---------- tools ----------

const getSales = tool(
  "get_sales",
  "Sales from the POS for one location or ALL, between two dates (inclusive). Returns tickets, revenue and average ticket by channel, the daily series, and the same period one week earlier for comparison. Today's sales are not closed yet.",
  {
    location_id: { type: "string", description: "Location id such as VLC-RUZ, or ALL (ops and accounting only)" },
    date_from: { type: "string", description: "YYYY-MM-DD" },
    date_to: { type: "string", description: "YYYY-MM-DD" },
  },
  z.object({ location_id: z.string(), date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  false,
  async ({ location_id, date_from, date_to }, ctx) => {
    const locs = locationsFor(ctx, location_id);
    const span = Math.round((Date.parse(date_to) - Date.parse(date_from)) / 86_400_000) + 1;
    if (span < 1 || span > 62) throw new ToolError("Date range must be 1 to 62 days.");
    const summarize = (from: string, to: string) => {
      const rows = ctx.store.sales.filter((s) => locs.includes(s.locationId) && s.date >= from && s.date <= to);
      const channels: Channel[] = ["dine_in", "takeaway", "delivery"];
      const byChannel = Object.fromEntries(
        channels.map((c) => {
          const tickets = rows.reduce((a, r) => a + r.tickets[c], 0);
          const revenue = round2(rows.reduce((a, r) => a + r.revenue[c], 0));
          return [c, { tickets, revenue, avg_ticket: tickets ? round2(revenue / tickets) : 0 }];
        }),
      );
      const revenue = round2(rows.reduce((a, r) => a + r.revenue.dine_in + r.revenue.takeaway + r.revenue.delivery, 0));
      const tickets = rows.reduce((a, r) => a + r.tickets.dine_in + r.tickets.takeaway + r.tickets.delivery, 0);
      return { days_with_data: new Set(rows.map((r) => r.date)).size, revenue, tickets, avg_ticket: tickets ? round2(revenue / tickets) : 0, by_channel: byChannel, rows };
    };
    const now = summarize(date_from, date_to);
    const prev = summarize(addDays(date_from, -7), addDays(date_to, -7));
    const daily = [...new Set(now.rows.map((r) => r.date))].sort().map((date) => {
      const d = now.rows.filter((r) => r.date === date);
      return {
        date,
        revenue: round2(d.reduce((a, r) => a + r.revenue.dine_in + r.revenue.takeaway + r.revenue.delivery, 0)),
        delivery_tickets: d.reduce((a, r) => a + r.tickets.delivery, 0),
      };
    });
    const { rows: _a, ...current } = now;
    const { rows: _b, by_channel: _c, ...previous } = prev;
    return {
      locations: locs,
      period: { from: date_from, to: date_to },
      current,
      daily,
      previous_week_same_days: previous,
      change_vs_previous_week_pct: previous.revenue ? round2(((current.revenue - previous.revenue) / previous.revenue) * 100) : null,
      note: date_to >= ctx.store.today ? "Today is still open; its sales are not in the data." : undefined,
    };
  },
);

const getStock = tool(
  "get_stock",
  "Current stock at a location, with par level, agreed price and supplier per item. Set only_below_par to list just what needs ordering.",
  {
    location_id: { type: "string" },
    only_below_par: { type: "boolean" },
  },
  z.object({ location_id: z.string(), only_below_par: z.boolean() }),
  false,
  async ({ location_id, only_below_par }, ctx) => {
    assertLocationAccess(ctx, location_id);
    const m = ctx.store.stock.get(location_id)!;
    const items = ctx.store.items
      .map((i) => {
        const qty = m.get(i.sku) ?? 0;
        return {
          sku: i.sku, name: i.name, unit: i.unit, on_hand: qty, par_level: i.parLevel,
          below_par: qty < i.parLevel, suggested_order: qty < i.parLevel ? round2(i.parLevel - qty) : 0,
          agreed_price: i.agreedPrice, supplier: i.supplier,
        };
      })
      .filter((i) => !only_below_par || i.below_par);
    return { location_id, items };
  },
);

const getShifts = tool(
  "get_shifts",
  "Shift plan for a location on one date: shift id, person, start and end.",
  { location_id: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" } },
  z.object({ location_id: z.string(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  false,
  async ({ location_id, date }, ctx) => {
    assertLocationAccess(ctx, location_id);
    const shifts = ctx.store.shifts
      .filter((s) => s.locationId === location_id && s.date === date)
      .map((s) => ({ shift_id: s.id, staff_id: s.staffId, name: ctx.store.person(s.staffId)?.name, start: s.start, end: s.end }));
    const team = ctx.store.staff.filter((s) => s.locationId === location_id).map((s) => ({ staff_id: s.id, name: s.name, position: s.position }));
    return { location_id, date, shifts, team };
  },
);

export interface ReconciledNote {
  note_id: string;
  location_id: string;
  extracted: ExtractedNote;
  lines: {
    sku: string | null;
    description: string;
    quantity: number;
    unit_price: number;
    agreed_price: number | null;
    price_gap_pct: number | null;
    overcharge_eur: number;
  }[];
  flags: string[];
  already_posted: boolean;
}

/** Deterministic matching after the model reads the image: the model transcribes, code decides. */
export function reconcile(store: Store, noteId: string, locationId: string, extracted: ExtractedNote): ReconciledNote {
  const flags: string[] = [];
  const lines = extracted.lines.map((l) => {
    const bySku = l.supplier_sku ? store.item(l.supplier_sku.trim()) : undefined;
    const byName = bySku ?? store.items.find((i) => normalize(l.description).includes(normalize(i.name).split(" ")[0]!) && normalize(i.supplier) === normalize(extracted.supplier));
    const agreed = byName?.agreedPrice ?? null;
    const gap = agreed ? round2(((l.unit_price - agreed) / agreed) * 100) : null;
    const over = agreed && l.unit_price > agreed ? round2((l.unit_price - agreed) * l.quantity) : 0;
    if (!byName) flags.push(`Line "${l.description}" does not match any catalogue item.`);
    if (gap !== null && gap > 2) flags.push(`${byName!.name}: billed ${l.unit_price.toFixed(2)} € vs agreed ${agreed!.toFixed(2)} € (+${gap} %, ${over.toFixed(2)} € over on this note).`);
    return { sku: byName?.sku ?? null, description: l.description, quantity: l.quantity, unit_price: l.unit_price, agreed_price: agreed, price_gap_pct: gap, overcharge_eur: over };
  });
  return { note_id: noteId, location_id: locationId, extracted, lines, flags, already_posted: store.postedNotes.has(noteId) };
}

const readDeliveryNote = tool(
  "read_delivery_note",
  "Read a supplier delivery note (albarán) photo with vision, match each line to the catalogue and compare prices against the agreed price list. Does not change stock.",
  { note_id: { type: "string", description: "Delivery note id, e.g. DN-1041" } },
  z.object({ note_id: z.string() }),
  false,
  async ({ note_id }, ctx) => readNote(note_id, ctx),
);

async function readNote(noteId: string, ctx: ToolContext): Promise<ReconciledNote> {
  const fixture = ctx.store.deliveryNotes.find((n) => n.id === noteId.toUpperCase());
  if (!fixture) throw new ToolError(`No delivery note ${noteId}. Known: ${ctx.store.deliveryNotes.map((n) => n.id).join(", ")}.`);
  if (ctx.user.role === "manager") assertLocationAccess(ctx, fixture.locationId);
  const cached = ctx.noteCache.get(fixture.id);
  if (cached) return { ...cached, already_posted: ctx.store.postedNotes.has(fixture.id) };
  const png = await readFile(path.join(ctx.rootDir, fixture.file));
  const extracted = await ctx.model.extractDeliveryNote(png, fixture.id);
  const result = reconcile(ctx.store, fixture.id, fixture.locationId, extracted);
  ctx.noteCache.set(fixture.id, result);
  return result;
}

const proposeStockAdjustment = tool(
  "propose_stock_adjustment",
  `Queue a stock adjustment (waste, breakage, count correction) for a person to approve. Nothing changes until it is approved. Adjustments worth more than ${OPS_APPROVAL_THRESHOLD_EUR} € need the operations director.`,
  {
    location_id: { type: "string" },
    sku: { type: "string" },
    delta: { type: "number", description: "Negative to remove stock, positive to add" },
    reason: { type: "string" },
  },
  z.object({ location_id: z.string(), sku: z.string(), delta: z.number().refine((d) => d !== 0), reason: z.string().min(3) }),
  true,
  async ({ location_id, sku, delta, reason }, ctx) => {
    assertLocationAccess(ctx, location_id);
    const item = ctx.store.item(sku);
    if (!item) throw new ToolError(`Unknown sku ${sku}.`);
    const before = ctx.store.stock.get(location_id)!.get(sku) ?? 0;
    const after = round2(before + delta);
    if (after < 0) throw new ToolError(`That would leave ${after} ${item.unit} of ${item.name}; on hand is ${before}.`);
    const value = round2(Math.abs(delta) * item.agreedPrice);
    const action = ctx.store.propose({
      kind: "stock_adjustment",
      requestedBy: ctx.user.id,
      locationId: location_id,
      approver: value > OPS_APPROVAL_THRESHOLD_EUR ? "ops" : "requester",
      summary: `${delta > 0 ? "+" : ""}${delta} ${item.unit} ${item.name} at ${location_id} (${reason})`,
      diff: [`${item.name}: ${before} → ${after} ${item.unit}`, `Value: ${value} €`],
      payload: { locationId: location_id, sku, delta, reason },
    });
    return pendingResult(action.id, action.approver, value);
  },
);

const proposeShiftSwap = tool(
  "propose_shift_swap",
  "Queue a change of who works a shift, for the manager to approve. Checks the 12-hour rest rule and the 9-hour daily cap first.",
  {
    shift_id: { type: "string" },
    to_staff_name: { type: "string", description: "Full or first name of the person taking the shift" },
    reason: { type: "string" },
  },
  z.object({ shift_id: z.string(), to_staff_name: z.string(), reason: z.string() }),
  true,
  async ({ shift_id, to_staff_name, reason }, ctx) => {
    const shift = ctx.store.shifts.find((s) => s.id === shift_id);
    if (!shift) throw new ToolError(`Unknown shift ${shift_id}.`);
    assertLocationAccess(ctx, shift.locationId);
    const to = ctx.store.personByName(to_staff_name);
    if (!to) throw new ToolError(`Nobody called ${to_staff_name}.`);
    if (to.locationId !== shift.locationId) throw new ToolError(`${to.name} works at ${to.locationId}, not ${shift.locationId}.`);
    if (to.id === shift.staffId) throw new ToolError(`${to.name} already has that shift.`);
    const sameDay = ctx.store.shifts.filter((s) => s.staffId === to.id && s.date === shift.date);
    if (sameDay.length) throw new ToolError(`${to.name} already works ${sameDay.map((s) => `${s.start}-${s.end}`).join(", ")} that day (9-hour cap).`);
    const prevNight = ctx.store.shifts.find((s) => s.staffId === to.id && s.date === addDays(shift.date, -1) && s.end === "00:00");
    if (prevNight && shift.start < "12:00") throw new ToolError(`${to.name} closes the night before; taking a ${shift.start} start breaks the 12-hour rest rule.`);
    const from = ctx.store.person(shift.staffId)!;
    const action = ctx.store.propose({
      kind: "shift_swap",
      requestedBy: ctx.user.id,
      locationId: shift.locationId,
      approver: "requester",
      summary: `${shift.date} ${shift.start}-${shift.end}: ${from.name} → ${to.name} (${reason})`,
      diff: [`${shift.date} ${shift.start}-${shift.end}`, `${from.name} → ${to.name}`],
      payload: { shiftId: shift.id, toStaffId: to.id, reason },
    });
    return pendingResult(action.id, action.approver);
  },
);

const proposePostDeliveryNote = tool(
  "propose_post_delivery_note",
  "Queue posting a delivery note: adds its matched lines to the location's stock once approved. Reads the note first if needed. Price flags are kept on the action so accounting can claim the difference.",
  { note_id: { type: "string" } },
  z.object({ note_id: z.string() }),
  true,
  async ({ note_id }, ctx) => {
    if (ctx.user.role === "manager") {
      const f = ctx.store.deliveryNotes.find((n) => n.id === note_id.toUpperCase());
      if (f) assertLocationAccess(ctx, f.locationId);
    }
    const note = await readNote(note_id, ctx);
    if (note.already_posted) throw new ToolError(`${note.note_id} is already posted.`);
    const matched = note.lines.filter((l) => l.sku);
    if (!matched.length) throw new ToolError("No line matched the catalogue; nothing to post.");
    const action = ctx.store.propose({
      kind: "post_delivery_note",
      requestedBy: ctx.user.id,
      locationId: note.location_id,
      approver: "requester",
      summary: `Post ${note.note_id} (${note.extracted.supplier}) to ${note.location_id}`,
      diff: [...matched.map((l) => `+${l.quantity} ${l.description}`), ...note.flags.map((f) => `⚠ ${f}`)],
      payload: { noteId: note.note_id, locationId: note.location_id, lines: matched.map((l) => ({ sku: l.sku, quantity: l.quantity })), flags: note.flags },
    });
    return pendingResult(action.id, action.approver);
  },
);

const searchSops = tool(
  "search_procedures",
  "Search the chain's operating manual (receiving goods, waste, shift changes, allergens, delivery tablet outages). Quote the procedure when you rely on it.",
  { query: { type: "string" } },
  z.object({ query: z.string() }),
  false,
  async ({ query }) => ({ results: searchProcedures(query) }),
);

function pendingResult(actionId: string, approver: "requester" | "ops", value?: number) {
  return {
    status: "pending_approval",
    action_id: actionId,
    approver: approver === "ops" ? "operations director" : "the requester, on the approval card",
    value_eur: value,
    instruction: "Tell the user the action is waiting for approval on the card. Do not call this tool again for the same change.",
  };
}

export const TOOLS: ToolSpec[] = [getSales, getStock, getShifts, readDeliveryNote, searchSops, proposeStockAdjustment, proposeShiftSwap, proposePostDeliveryNote];
export const TOOL_DEFINITIONS = TOOLS.map((t) => t.definition);

export async function runTool(name: string, rawInput: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean; writes: boolean }> {
  const spec = TOOLS.find((t) => t.definition.name === name);
  if (!spec) return { content: `Unknown tool ${name}.`, isError: true, writes: false };
  const parsed = spec.schema.safeParse(rawInput);
  if (!parsed.success) {
    return { content: `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, isError: true, writes: spec.writes };
  }
  try {
    const result = await spec.run(parsed.data, ctx);
    return { content: JSON.stringify(result), isError: false, writes: spec.writes };
  } catch (err) {
    if (err instanceof ToolError) return { content: err.message, isError: true, writes: spec.writes };
    throw err;
  }
}

