import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";

export const MODEL = process.env.SHIFTLEAD_MODEL ?? "claude-opus-5-5";
/** Chat turns are short operational questions: medium effort keeps them fast without losing tool judgment. */
export const EFFORT = (process.env.SHIFTLEAD_EFFORT ?? "medium") as "low" | "medium" | "high";

export type TurnParams = BetaMessageStreamParams;
export type TurnMessage = Anthropic.Beta.Messages.BetaMessage;

export type StreamUpdate =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string };

export const ExtractedNoteSchema = z.object({
  supplier: z.string(),
  note_number: z.string(),
  date: z.string().describe("YYYY-MM-DD"),
  lines: z.array(
    z.object({
      supplier_sku: z.string().nullable().describe("The supplier's product code if printed, else null"),
      description: z.string(),
      quantity: z.number(),
      unit: z.string(),
      unit_price: z.number().describe("Price per unit in EUR, before VAT"),
    }),
  ),
  total_before_vat: z.number().nullable(),
});
export type ExtractedNote = z.infer<typeof ExtractedNoteSchema>;

/**
 * Everything the agent needs from a model, behind one interface. Production uses Claude;
 * tests and the offline demo plug in a scripted gateway with the same shape.
 */
export interface ModelGateway {
  readonly name: string;
  turn(params: TurnParams, onUpdate: (u: StreamUpdate) => void): Promise<TurnMessage>;
  /** noteId is only a label for logs and test doubles; the model reads the image. */
  extractDeliveryNote(png: Buffer, noteId: string): Promise<ExtractedNote>;
}

export class ClaudeGateway implements ModelGateway {
  readonly name = MODEL;
  private client = new Anthropic();

  async turn(params: TurnParams, onUpdate: (u: StreamUpdate) => void): Promise<TurnMessage> {
    const stream = this.client.beta.messages.stream(params);
    stream.on("streamEvent", (event) => {
      if (event.type !== "content_block_delta") return;
      if (event.delta.type === "text_delta") onUpdate({ type: "text", delta: event.delta.text });
      else if (event.delta.type === "thinking_delta") onUpdate({ type: "thinking", delta: event.delta.thinking });
    });
    return stream.finalMessage();
  }

  async extractDeliveryNote(png: Buffer, noteId: string): Promise<ExtractedNote> {
    const response = await this.client.messages.parse({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: "low", format: zodOutputFormat(ExtractedNoteSchema) },
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
            {
              type: "text",
              text:
                "Transcribe this supplier delivery note (albarán) exactly as printed. One entry per product line. " +
                "Use the printed unit price before VAT. If a field is not printed, use null.",
            },
          ],
        },
      ],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) {
      throw new Error(`Could not read ${noteId} (stop_reason: ${response.stop_reason}).`);
    }
    return response.parsed_output;
  }
}
