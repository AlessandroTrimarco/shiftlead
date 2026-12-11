import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Writes one recording and refreshes recordings/index.json, which the web player lists. */
export function writeRecording(file: string, data: Record<string, unknown>) {
  writeFileSync(file, JSON.stringify({ ...data, recordedAt: new Date().toISOString() }, null, 1));
  const dir = path.dirname(file);
  const index = readdirSync(dir)
    .filter((f) => f.endsWith(".json") && f !== "index.json")
    .sort()
    .map((f) => {
      const r = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      return { file: f, title: r.title, description: r.description, user: r.user?.name, model: r.model };
    });
  writeFileSync(path.join(dir, "index.json"), JSON.stringify(index, null, 1));
}
