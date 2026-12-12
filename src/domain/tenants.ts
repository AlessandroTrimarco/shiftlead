// Fictional companies used by the demo. Every name, number and supplier here is made up.
// Each tenant is a separate company: its own Store, its own people, its own audit log.
import type { DeliveryNoteFixture, Location } from "./types.ts";

export interface TenantProfile {
  /** Short id used in invite codes, audit files and logs. */
  id: string;
  company: string;
  /** Completes "a chain of N ..." in the system prompt. */
  kind: string;
  locations: Location[];
  /** Relative sales volume per location (1 = average). */
  size: Record<string, number>;
  ops: string;
  accounting: string;
  managers: Record<string, string>;
  crewNames: string[];
  seeds: { sales: number; stock: number };
  deliveryNotes: DeliveryNoteFixture[];
}

export const LOCATIONS: Location[] = [
  { id: "MAD-CEN", name: "Olivo Madrid Centro", city: "Madrid" },
  { id: "MAD-CHA", name: "Olivo Chamberí", city: "Madrid" },
  { id: "VLC-RUZ", name: "Olivo Ruzafa", city: "Valencia" },
  { id: "SVQ-TRI", name: "Olivo Triana", city: "Sevilla" },
  { id: "BIO-ABA", name: "Olivo Abando", city: "Bilbao" },
];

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

export const OLIVO: TenantProfile = {
  id: "olivo",
  company: "Olivo",
  kind: "Mediterranean restaurants in Spain",
  locations: LOCATIONS,
  size: { "MAD-CEN": 1.25, "MAD-CHA": 0.95, "VLC-RUZ": 1.0, "SVQ-TRI": 0.85, "BIO-ABA": 1.1 },
  ops: "Diego Sanz",
  accounting: "Irene Navarro",
  managers: {
    "MAD-CEN": "Javier Romero",
    "MAD-CHA": "Beatriz León",
    "VLC-RUZ": "Marta Ruiz",
    "SVQ-TRI": "Antonio Delgado",
    "BIO-ABA": "Ane Urrutia",
  },
  crewNames: [
    "Álvaro Gil", "Nerea Ortega", "Pablo Ibáñez", "Sara Molina", "Hugo Cano", "Lara Vidal", "Iker Sáez",
    "Noa Pastor", "Marc Ferrer", "Elena Rubio", "Jon Etxeberria", "Paula Lozano", "Rubén Soler", "Inés Campos",
    "Adrián Vega", "Carla Benítez", "Unai Goikoetxea", "Alba Morales", "Óscar Peña", "Julia Herrero",
  ],
  seeds: { sales: 42, stock: 7 },
  deliveryNotes: DELIVERY_NOTES,
};

/** A second, unrelated company, so the Telegram channel can show that tenants never see each other. */
export const BRASA_NORTE: TenantProfile = {
  id: "brasa",
  company: "Brasa Norte",
  kind: "grill restaurants in northern Spain",
  locations: [
    { id: "GIJ-PLA", name: "Brasa Norte Gijón Playa", city: "Gijón" },
    { id: "OVI-CAT", name: "Brasa Norte Catedral", city: "Oviedo" },
    { id: "SDR-PUE", name: "Brasa Norte Puerto Chico", city: "Santander" },
  ],
  size: { "GIJ-PLA": 1.15, "OVI-CAT": 0.9, "SDR-PUE": 1.0 },
  ops: "Lucía Cuesta",
  accounting: "Tomás Arias",
  managers: { "GIJ-PLA": "Rocío Prieto", "OVI-CAT": "Andrés Valle", "SDR-PUE": "Miriam Toca" },
  crewNames: [
    "Xuan Fernández", "Covadonga Díaz", "Pelayo Suárez", "Aitana Riaño", "Bruno Lastra", "Olaya Menéndez",
    "Iván Cobo", "Laura Ceballos", "Mario Pando", "Sheila Ruiz", "Dani Corral", "Nuria Villa",
  ],
  seeds: { sales: 1913, stock: 311 },
  deliveryNotes: [],
};

export const TENANTS: TenantProfile[] = [OLIVO, BRASA_NORTE];
