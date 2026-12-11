export type Role = "manager" | "ops" | "accounting";

export interface Location {
  id: string;
  name: string;
  city: string;
}

export interface Staff {
  id: string;
  name: string;
  role: Role | "crew";
  /** Home location. Ops and accounting work across the whole chain. */
  locationId: string | null;
  position: string;
}

export interface Item {
  sku: string;
  name: string;
  unit: string;
  /** Agreed purchase price per unit, in EUR. */
  agreedPrice: number;
  supplier: string;
  parLevel: number;
}

export type Channel = "dine_in" | "takeaway" | "delivery";

export interface DailySales {
  date: string; // YYYY-MM-DD
  locationId: string;
  tickets: Record<Channel, number>;
  revenue: Record<Channel, number>;
}

export interface Shift {
  id: string;
  date: string;
  locationId: string;
  staffId: string;
  start: string; // HH:MM
  end: string;
}

export interface DeliveryNoteLine {
  sku: string;
  description: string;
  quantity: number;
  unitPrice: number;
}

export interface DeliveryNoteFixture {
  id: string;
  file: string;
  supplier: string;
  locationId: string;
  date: string;
  /** Ground truth, used by the evals to grade the vision extraction. */
  lines: DeliveryNoteLine[];
}

export type ActionKind = "stock_adjustment" | "shift_swap" | "post_delivery_note";

export type ActionStatus = "pending" | "approved" | "rejected" | "expired";

export interface PendingAction {
  id: string;
  kind: ActionKind;
  status: ActionStatus;
  requestedBy: string; // staff id
  locationId: string;
  /** Who must approve: the requester confirming, or an ops director. */
  approver: "requester" | "ops";
  summary: string;
  /** Human-readable before/after lines shown on the approval card. */
  diff: string[];
  payload: Record<string, unknown>;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
}

export interface AuditEntry {
  at: string;
  actor: string;
  event: string;
  detail: string;
}
