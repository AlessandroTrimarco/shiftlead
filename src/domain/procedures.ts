import { normalize } from "./store.ts";

export interface Procedure {
  id: string;
  title: string;
  body: string;
}

/** The chain's operating manual (fictional). Small enough to search with plain scoring, no vector DB needed. */
export const PROCEDURES: Procedure[] = [
  {
    id: "SOP-01",
    title: "Recepción de mercancía y albaranes",
    body:
      "Contar y pesar cada línea delante del repartidor. Fresco: temperatura máxima 4 °C, congelado −18 °C; si llega fuera de rango se rechaza la línea y se anota en el albarán. " +
      "Si el precio del albarán supera el precio pactado, se recibe igual pero se marca para que contabilidad reclame. El albarán se sube el mismo día; sin albarán subido no se suma stock.",
  },
  {
    id: "SOP-02",
    title: "Mermas y desperdicio",
    body:
      "Toda merma se registra como ajuste de stock negativo con motivo (caducidad, rotura, error de preparación). Mermas por encima de 150 € en un solo ajuste las aprueba el director de operaciones. " +
      "Nunca se ajusta stock para cuadrar un inventario sin contar físicamente.",
  },
  {
    id: "SOP-03",
    title: "Cambios de turno",
    body:
      "Un cambio de turno entre compañeros lo confirma el encargado del local. La persona que entra no puede superar 9 horas en el día ni encadenar cierre y apertura (descanso mínimo de 12 horas). " +
      "El cambio queda registrado en el planificador antes de empezar el turno.",
  },
  {
    id: "SOP-04",
    title: "Alérgenos",
    body:
      "Las 14 familias de alérgenos se informan siempre por escrito. Ante duda del cliente, el plato no se sirve. La burrata y la mozzarella contienen lácteos; la masa contiene gluten; el arroz negro contiene moluscos.",
  },
  {
    id: "SOP-05",
    title: "Caída de la tablet de delivery",
    body:
      "Si la tablet de delivery se cae, el encargado pausa las plataformas desde el móvil en menos de 10 minutos y avisa a operaciones. " +
      "Un día con delivery por debajo del 40 % de lo normal se revisa al día siguiente con el registro de la tablet.",
  },
];

export function searchProcedures(query: string, limit = 2): Procedure[] {
  const terms = normalize(query).split(/[^a-z0-9ñ]+/).filter((t) => t.length > 2);
  return PROCEDURES.map((p) => {
    const hay = normalize(`${p.title} ${p.title} ${p.body}`);
    const score = terms.reduce((acc, t) => acc + (hay.match(new RegExp(t, "g"))?.length ?? 0), 0);
    return { p, score };
  })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.p);
}
