import { ITEMS, TODAY, buildSales, buildShifts, buildStaff, buildStock, round2 } from "./seed.ts";
import { OLIVO, type TenantProfile } from "./tenants.ts";
import type {
  ActionKind, AuditEntry, DailySales, DeliveryNoteFixture, Item, Location, PendingAction, Shift, Staff,
} from "./types.ts";

/** Euro value above which a stock adjustment needs an ops director, not just the requester. */
export const OPS_APPROVAL_THRESHOLD_EUR = 150;

/**
 * In-memory system of record for the demo chain: the POS/ERP, the shift planner and the
 * approval queue. Every write goes through `propose()` and only changes state in `decide()`,
 * which is called by a human, never by the model.
 */
export class Store {
  readonly today = TODAY;
  readonly items: Item[] = ITEMS;
  readonly locations: Location[];
  readonly staff: Staff[];
  readonly sales: DailySales[];
  readonly stock: Map<string, Map<string, number>>;
  readonly shifts: Shift[];
  readonly deliveryNotes: DeliveryNoteFixture[];
  readonly postedNotes = new Set<string>();
  readonly actions: PendingAction[] = [];
  readonly audit: AuditEntry[] = [];
  private seq = 100;
  private clock: () => string;

  /** One Store is one company. Two tenants never share a Store, so isolation does not depend on a filter. */
  constructor(clock: () => string = () => new Date().toISOString(), readonly tenant: TenantProfile = OLIVO) {
    this.clock = clock;
    this.locations = tenant.locations;
    this.staff = buildStaff(tenant);
    this.sales = buildSales(70, tenant);
    this.stock = buildStock(tenant);
    this.shifts = buildShifts(this.staff, tenant);
    this.deliveryNotes = tenant.deliveryNotes;
  }

  location(id: string): Location | undefined {
    return this.locations.find((l) => l.id === id);
  }
  item(sku: string): Item | undefined {
    return this.items.find((i) => i.sku === sku);
  }
  person(id: string): Staff | undefined {
    return this.staff.find((s) => s.id === id);
  }
  personByName(name: string): Staff | undefined {
    const n = normalize(name);
    return this.staff.find((s) => normalize(s.name) === n) ?? this.staff.find((s) => normalize(s.name).includes(n));
  }

  log(actor: string, event: string, detail: string) {
    this.audit.push({ at: this.clock(), actor, event, detail });
  }

  propose(input: {
    kind: ActionKind;
    requestedBy: string;
    locationId: string;
    summary: string;
    diff: string[];
    payload: Record<string, unknown>;
    approver: "requester" | "ops";
  }): PendingAction {
    // Idempotency: the same proposal twice returns the open one instead of queuing a duplicate.
    const dup = this.actions.find(
      (a) => a.status === "pending" && a.kind === input.kind && JSON.stringify(a.payload) === JSON.stringify(input.payload),
    );
    if (dup) return dup;
    const action: PendingAction = { id: `A-${++this.seq}`, status: "pending", createdAt: this.clock(), ...input };
    this.actions.push(action);
    this.log(input.requestedBy, "action.proposed", `${action.id} ${action.summary}`);
    return action;
  }

  /** Called from the approval card. Returns a short result line for the conversation. */
  decide(actionId: string, approve: boolean, deciderId: string): { ok: boolean; message: string } {
    const action = this.actions.find((a) => a.id === actionId);
    if (!action) return { ok: false, message: `No action ${actionId}.` };
    if (action.status !== "pending") return { ok: false, message: `${actionId} is already ${action.status}.` };
    const decider = this.person(deciderId);
    if (!decider) return { ok: false, message: "Unknown approver." };
    if (action.approver === "ops" && decider.role !== "ops") {
      return { ok: false, message: `${actionId} needs an operations director (value over ${OPS_APPROVAL_THRESHOLD_EUR} €).` };
    }
    if (action.approver === "requester" && decider.id !== action.requestedBy && decider.role !== "ops") {
      return { ok: false, message: `${actionId} must be confirmed by the person who asked for it.` };
    }
    action.decidedAt = this.clock();
    action.decidedBy = decider.id;
    if (!approve) {
      action.status = "rejected";
      this.log(decider.id, "action.rejected", action.id);
      return { ok: true, message: `${action.id} rejected by ${decider.name}. Nothing was changed.` };
    }
    const result = this.execute(action);
    action.status = "approved";
    this.log(decider.id, "action.approved", `${action.id} → ${result}`);
    return { ok: true, message: `${action.id} approved by ${decider.name}. ${result}` };
  }

  private execute(action: PendingAction): string {
    const p = action.payload;
    switch (action.kind) {
      case "stock_adjustment": {
        const m = this.stock.get(String(p.locationId))!;
        const sku = String(p.sku);
        const after = round2((m.get(sku) ?? 0) + Number(p.delta));
        m.set(sku, after);
        return `Stock of ${this.item(sku)?.name} is now ${after} ${this.item(sku)?.unit}.`;
      }
      case "shift_swap": {
        const shift = this.shifts.find((s) => s.id === p.shiftId)!;
        shift.staffId = String(p.toStaffId);
        return `Shift ${shift.id} on ${shift.date} ${shift.start}-${shift.end} now belongs to ${this.person(shift.staffId)?.name}.`;
      }
      case "post_delivery_note": {
        const m = this.stock.get(String(p.locationId))!;
        const lines = p.lines as { sku: string; quantity: number }[];
        for (const l of lines) m.set(l.sku, round2((m.get(l.sku) ?? 0) + l.quantity));
        this.postedNotes.add(String(p.noteId));
        return `${p.noteId} posted: ${lines.length} lines added to stock at ${this.location(String(p.locationId))?.name}.`;
      }
    }
  }
}

export function normalize(s: string): string {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
}
