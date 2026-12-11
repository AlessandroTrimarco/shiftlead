import { DELIVERY_NOTES } from "../domain/seed.ts";
import type { ExtractedNote, ModelGateway, StreamUpdate, TurnMessage, TurnParams } from "./model.ts";

export type ScriptedBlock = { text: string } | { tool: string; input: Record<string, unknown> };

/**
 * A stand-in for Claude that plays back a fixed list of assistant turns. Used by the unit tests
 * to exercise the real loop, tools, permissions and approval queue without network or cost.
 */
export class ScriptedGateway implements ModelGateway {
  readonly name = "scripted";
  readonly seen: TurnParams[] = [];
  private i = 0;

  constructor(private turns: ScriptedBlock[][]) {}

  async turn(params: TurnParams, onUpdate: (u: StreamUpdate) => void): Promise<TurnMessage> {
    this.seen.push(structuredClone(params));
    const blocks = this.turns[this.i++];
    if (!blocks) throw new Error("Script ran out of turns");
    let n = 0;
    const content = blocks.map((b) => {
      if ("text" in b) {
        onUpdate({ type: "text", delta: b.text });
        return { type: "text" as const, text: b.text, citations: null };
      }
      return { type: "tool_use" as const, id: `toolu_${this.i}_${n++}`, name: b.tool, input: b.input, caller: { type: "direct" as const } };
    });
    const hasTool = content.some((c) => c.type === "tool_use");
    return {
      id: `msg_${this.i}`,
      type: "message",
      role: "assistant",
      model: "scripted",
      content,
      stop_reason: hasTool ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } as unknown as TurnMessage;
  }

  /** Returns the ground truth of the fixture, so reconciliation logic can be tested exactly. */
  async extractDeliveryNote(_png: Buffer, noteId: string): Promise<ExtractedNote> {
    const note = DELIVERY_NOTES.find((n) => n.id === noteId);
    if (!note) throw new Error(`No fixture ${noteId}`);
    return {
      supplier: note.supplier,
      note_number: note.id,
      date: note.date,
      lines: note.lines.map((l) => ({ supplier_sku: l.sku, description: l.description, quantity: l.quantity, unit: "", unit_price: l.unitPrice })),
      total_before_vat: null,
    };
  }
}
