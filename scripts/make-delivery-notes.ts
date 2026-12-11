// Renders the fictional delivery notes in assets/delivery-notes/ as PNG "photos" with headless Chrome.
// Usage: npm run assets   (set CHROME_PATH if Chrome is not in the default location)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DELIVERY_NOTES, LOCATIONS, round2 } from "../src/domain/seed.ts";

const CHROME =
  process.env.CHROME_PATH ??
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find(existsSync);
if (!CHROME) throw new Error("Chrome not found; set CHROME_PATH.");

const SUPPLIERS: Record<string, { cif: string; address: string; color: string; tilt: number }> = {
  "Huerta del Turia": { cif: "B-46 000 001", address: "Camí de la Font 12, 46120 Alboraia (Valencia)", color: "#2f6b3a", tilt: -1.6 },
  "Lácteos Cantábrico": { cif: "B-39 000 002", address: "Polígono Las Arenas 4, 39600 Camargo (Cantabria)", color: "#1f4f8a", tilt: 1.2 },
  "Distribuciones Levante": { cif: "B-03 000 003", address: "Av. de la Industria 88, 28823 Coslada (Madrid)", color: "#8a2a1f", tilt: -0.8 },
};

const out = path.resolve("assets/delivery-notes");
mkdirSync(out, { recursive: true });
const tmp = path.join(os.tmpdir(), "shiftlead-notes");
mkdirSync(tmp, { recursive: true });

for (const note of DELIVERY_NOTES) {
  const s = SUPPLIERS[note.supplier]!;
  const loc = LOCATIONS.find((l) => l.id === note.locationId)!;
  const base = round2(note.lines.reduce((a, l) => a + l.quantity * l.unitPrice, 0));
  const vat = round2(base * 0.1);
  const eur = (n: number) => n.toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rows = note.lines
    .map((l) => `<tr><td>${l.sku}</td><td>${l.description}</td><td class="n">${eur(l.quantity)}</td><td class="n">${eur(l.unitPrice)}</td><td class="n">${eur(round2(l.quantity * l.unitPrice))}</td></tr>`)
    .join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:1100px;height:1400px;background:radial-gradient(circle at 30% 20%,#9c7b5b,#6d533b);font-family:"Courier New",monospace;overflow:hidden}
    .paper{position:absolute;left:90px;top:80px;width:900px;min-height:1180px;background:#fbf8f1;box-shadow:0 18px 40px rgba(0,0,0,.45);transform:rotate(${s.tilt}deg);padding:56px 60px;box-sizing:border-box;color:#222}
    .paper:after{content:"";position:absolute;inset:0;background:linear-gradient(115deg,rgba(255,255,255,.0) 55%,rgba(0,0,0,.05));pointer-events:none}
    h1{font-family:Georgia,serif;color:${s.color};margin:0;font-size:38px}
    .sub{font-size:16px;margin-top:6px;color:#444}
    .box{display:flex;justify-content:space-between;margin:34px 0 26px;font-size:18px}
    .box div{border:2px solid #333;padding:12px 16px;width:46%}
    .t{font-weight:bold;font-size:24px;letter-spacing:2px;margin:10px 0}
    table{width:100%;border-collapse:collapse;font-size:19px}
    th{border-bottom:2px solid #333;text-align:left;padding:8px 6px}
    td{border-bottom:1px dashed #999;padding:10px 6px}
    .n{text-align:right}
    .tot{margin-top:28px;margin-left:auto;width:360px;font-size:20px}
    .tot div{display:flex;justify-content:space-between;padding:4px 0}
    .tot .g{border-top:2px solid #333;font-weight:bold;margin-top:6px;padding-top:8px}
    .sign{margin-top:70px;display:flex;justify-content:space-between;font-size:16px;color:#555}
    .stamp{position:absolute;right:90px;bottom:150px;border:4px solid rgba(160,30,30,.55);color:rgba(160,30,30,.6);font-size:26px;padding:8px 18px;transform:rotate(-12deg);font-weight:bold}
  </style></head><body><div class="paper">
    <h1>${note.supplier}</h1>
    <div class="sub">CIF ${s.cif} · ${s.address}</div>
    <div class="box">
      <div><div class="t">ALBARÁN</div>Nº ${note.id}<br>Fecha: ${note.date.split("-").reverse().join("/")}</div>
      <div><b>Cliente</b><br>${loc.name}<br>Código cliente: OLV-${loc.id}</div>
    </div>
    <table><tr><th>Código</th><th>Descripción</th><th class="n">Cant.</th><th class="n">Precio</th><th class="n">Importe</th></tr>${rows}</table>
    <div class="tot"><div><span>Base imponible</span><span>${eur(base)} €</span></div><div><span>IVA 10%</span><span>${eur(vat)} €</span></div><div class="g"><span>TOTAL</span><span>${eur(round2(base + vat))} €</span></div></div>
    <div class="sign"><span>Entregado por: ____________</span><span>Recibido (firma y sello): ____________</span></div>
    <div class="stamp">RECIBIDO</div>
  </div></body></html>`;
  const htmlPath = path.join(tmp, `${note.id}.html`);
  writeFileSync(htmlPath, html);
  const png = path.join(out, `${note.id}.png`);
  rmSync(png, { force: true });
  execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--window-size=1100,1400", `--screenshot=${png}`, pathToFileURL(htmlPath).href], { stdio: "ignore" });
  console.log("wrote", path.relative(process.cwd(), png));
}
