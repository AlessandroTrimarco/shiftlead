// Fictional chain used by the demo. Every name, number and supplier here is made up.
import type { DailySales, DeliveryNoteFixture, Item, Location, Shift, Staff } from "./types.ts";

/** The demo runs on a fixed "today" so recordings, tests and evals are reproducible. */
export const TODAY = "2026-12-09";

export const LOCATIONS: Location[] = [
  { id: "MAD-CEN", name: "Olivo Madrid Centro", city: "Madrid" },
  { id: "MAD-CHA", name: "Olivo Chamberí", city: "Madrid" },
  { id: "VLC-RUZ", name: "Olivo Ruzafa", city: "Valencia" },
  { id: "SVQ-TRI", name: "Olivo Triana", city: "Sevilla" },
  { id: "BIO-ABA", name: "Olivo Abando", city: "Bilbao" },
];

export const ITEMS: Item[] = [
  { sku: "HT-TOM-01", name: "Tomate pera", unit: "kg", agreedPrice: 2.4, supplier: "Huerta del Turia", parLevel: 40 },
  { sku: "HT-LIM-02", name: "Limón", unit: "kg", agreedPrice: 1.9, supplier: "Huerta del Turia", parLevel: 12 },
  { sku: "HT-PIM-03", name: "Pimiento rojo", unit: "kg", agreedPrice: 2.8, supplier: "Huerta del Turia", parLevel: 15 },
  { sku: "AC-AOV-05", name: "Aceite de oliva virgen extra 5L", unit: "garrafa", agreedPrice: 38.5, supplier: "Almazara Coronado", parLevel: 8 },
  { sku: "MO-H00-25", name: "Harina 00 25kg", unit: "saco", agreedPrice: 21.0, supplier: "Molinos del Ebro", parLevel: 6 },
  { sku: "LC-MOZ-1", name: "Mozzarella fior di latte", unit: "kg", agreedPrice: 9.6, supplier: "Lácteos Cantábrico", parLevel: 18 },
  { sku: "LC-BUR-1", name: "Burrata 125g", unit: "ud", agreedPrice: 2.15, supplier: "Lácteos Cantábrico", parLevel: 40 },
  { sku: "CA-POL-1", name: "Pechuga de pollo", unit: "kg", agreedPrice: 7.2, supplier: "Cárnicas Segura", parLevel: 25 },
  { sku: "MA-GAM-1", name: "Gamba roja", unit: "kg", agreedPrice: 34.0, supplier: "Mariscos Atlántico", parLevel: 6 },
  { sku: "AR-BOM-5", name: "Arroz bomba 5kg", unit: "saco", agreedPrice: 17.5, supplier: "Arrocera Albufera", parLevel: 5 },
  { sku: "DL-RIO-75", name: "Rioja crianza 75cl", unit: "botella", agreedPrice: 6.9, supplier: "Distribuciones Levante", parLevel: 36 },
  { sku: "DL-CER-30", name: "Cerveza barril 30L", unit: "barril", agreedPrice: 74.0, supplier: "Distribuciones Levante", parLevel: 4 },
  { sku: "DL-AGU-50", name: "Agua mineral 50cl (pack 24)", unit: "pack", agreedPrice: 5.8, supplier: "Distribuciones Levante", parLevel: 10 },
  { sku: "PK-BOX-M", name: "Caja delivery mediana", unit: "ud", agreedPrice: 0.42, supplier: "Envases Norte", parLevel: 300 },
];

const crewNames = [
  "Álvaro Gil", "Nerea Ortega", "Pablo Ibáñez", "Sara Molina", "Hugo Cano", "Lara Vidal", "Iker Sáez",
  "Noa Pastor", "Marc Ferrer", "Elena Rubio", "Jon Etxeberria", "Paula Lozano", "Rubén Soler", "Inés Campos",
  "Adrián Vega", "Carla Benítez", "Unai Goikoetxea", "Alba Morales", "Óscar Peña", "Julia Herrero",
];

const managers: Record<string, string> = {
  "MAD-CEN": "Javier Romero",
  "MAD-CHA": "Beatriz León",
  "VLC-RUZ": "Marta Ruiz",
  "SVQ-TRI": "Antonio Delgado",
  "BIO-ABA": "Ane Urrutia",
};

export function buildStaff(): Staff[] {
  const staff: Staff[] = [
    { id: "S-001", name: "Diego Sanz", role: "ops", locationId: null, position: "Director de operaciones" },
    { id: "S-002", name: "Irene Navarro", role: "accounting", locationId: null, position: "Contabilidad" },
  ];
  let n = 3;
  let c = 0;
  for (const loc of LOCATIONS) {
    staff.push({ id: `S-${String(n++).padStart(3, "0")}`, name: managers[loc.id]!, role: "manager", locationId: loc.id, position: "Encargado/a" });
    for (let i = 0; i < 4; i++) {
      const name = crewNames[c++ % crewNames.length]!;
      staff.push({ id: `S-${String(n++).padStart(3, "0")}`, name, role: "crew", locationId: loc.id, position: i === 0 ? "Cocina" : i === 1 ? "Cocina" : "Sala" });
    }
  }
  return staff;
}

/** Small deterministic PRNG so the seeded chain is identical on every run. */
export function mulberry32(seed: number) {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const SIZE: Record<string, number> = { "MAD-CEN": 1.25, "MAD-CHA": 0.95, "VLC-RUZ": 1.0, "SVQ-TRI": 0.85, "BIO-ABA": 1.1 };
// Monday .. Sunday multipliers (index = getUTCDay(), 0 = Sunday)
const WEEKDAY = [1.25, 0.7, 0.75, 0.85, 0.95, 1.3, 1.45];

export function buildSales(days = 70): DailySales[] {
  const rand = mulberry32(42);
  const out: DailySales[] = [];
  for (let d = days - 1; d >= 1; d--) {
    const date = addDays(TODAY, -d);
    const wd = new Date(`${date}T12:00:00Z`).getUTCDay();
    for (const loc of LOCATIONS) {
      const base = 210 * SIZE[loc.id]! * WEEKDAY[wd]! * (0.9 + rand() * 0.2);
      // One planted anomaly for the demo: delivery in Triana collapses last Saturday (tablet offline).
      const tabletDown = loc.id === "SVQ-TRI" && date === addDays(TODAY, -4);
      const tickets = {
        dine_in: Math.round(base * 0.55),
        takeaway: Math.round(base * 0.15),
        delivery: tabletDown ? Math.round(base * 0.03) : Math.round(base * 0.3),
      };
      const avg = { dine_in: 24 + rand() * 3, takeaway: 17 + rand() * 2, delivery: 21 + rand() * 2 };
      out.push({
        date,
        locationId: loc.id,
        tickets,
        revenue: {
          dine_in: round2(tickets.dine_in * avg.dine_in),
          takeaway: round2(tickets.takeaway * avg.takeaway),
          delivery: round2(tickets.delivery * avg.delivery),
        },
      });
    }
  }
  return out;
}

export function buildStock(): Map<string, Map<string, number>> {
  const rand = mulberry32(7);
  const stock = new Map<string, Map<string, number>>();
  for (const loc of LOCATIONS) {
    const m = new Map<string, number>();
    for (const item of ITEMS) {
      const ratio = 0.35 + rand() * 1.0; // some items land below par on purpose
      const qty = item.parLevel * ratio;
      // Weighed goods keep one decimal; everything counted by the unit is a whole number.
      m.set(item.sku, item.unit === "kg" ? Math.round(qty * 10) / 10 : Math.round(qty));
    }
    stock.set(loc.id, m);
  }
  // Planted for the demo: Ruzafa is almost out of tomato and burrata.
  stock.get("VLC-RUZ")!.set("HT-TOM-01", 6);
  stock.get("VLC-RUZ")!.set("LC-BUR-1", 9);
  return stock;
}

export function buildShifts(staff: Staff[]): Shift[] {
  const shifts: Shift[] = [];
  let n = 1;
  for (let d = -1; d <= 7; d++) {
    const date = addDays(TODAY, d);
    for (const loc of LOCATIONS) {
      const crew = staff.filter((s) => s.locationId === loc.id && s.role === "crew");
      crew.forEach((s, i) => {
        // Rotating day off: each crew member rests one weekday.
        if ((i + d + 7) % 5 === 0) return;
        const morning = (i + d) % 2 === 0;
        shifts.push({
          id: `SH-${String(n++).padStart(4, "0")}`,
          date,
          locationId: loc.id,
          staffId: s.id,
          start: morning ? "10:00" : "17:00",
          end: morning ? "17:00" : "00:00",
        });
      });
    }
  }
  return shifts;
}

export const DELIVERY_NOTES: DeliveryNoteFixture[] = [
  {
    id: "DN-1041",
    file: "assets/delivery-notes/DN-1041.png",
    supplier: "Huerta del Turia",
    locationId: "VLC-RUZ",
    date: "2026-12-09",
    lines: [
      { sku: "HT-TOM-01", description: "Tomate pera cat. I", quantity: 30, unitPrice: 2.95 },
      { sku: "HT-LIM-02", description: "Limón Verna", quantity: 8, unitPrice: 1.9 },
      { sku: "HT-PIM-03", description: "Pimiento rojo California", quantity: 10, unitPrice: 2.8 },
    ],
  },
  {
    id: "DN-1042",
    file: "assets/delivery-notes/DN-1042.png",
    supplier: "Lácteos Cantábrico",
    locationId: "BIO-ABA",
    date: "2026-12-08",
    lines: [
      { sku: "LC-MOZ-1", description: "Mozzarella fior di latte", quantity: 12, unitPrice: 9.6 },
      { sku: "LC-BUR-1", description: "Burrata 125 g", quantity: 48, unitPrice: 2.15 },
    ],
  },
  {
    id: "DN-1043",
    file: "assets/delivery-notes/DN-1043.png",
    supplier: "Distribuciones Levante",
    locationId: "MAD-CEN",
    date: "2026-12-09",
    lines: [
      { sku: "DL-CER-30", description: "Cerveza barril 30 L", quantity: 3, unitPrice: 74.0 },
      { sku: "DL-RIO-75", description: "Rioja Crianza 75 cl", quantity: 24, unitPrice: 7.45 },
      { sku: "DL-AGU-50", description: "Agua mineral 50 cl pack 24", quantity: 6, unitPrice: 5.8 },
    ],
  },
];

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
