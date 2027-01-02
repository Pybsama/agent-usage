// A prompt can predate every retained transcript. Keep only the earliest local
// calendar day, never a prompt, project, session id or an estimate of its cost.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { ymd } from "./format";

export async function firstPromptDay(path: string): Promise<string | null> {
  let earliest = Infinity;
  try {
    if (!(await stat(path)).isFile()) return null;
    const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    for await (const line of lines) {
      try {
        const ts = JSON.parse(line)?.timestamp;
        // history.jsonl uses Unix milliseconds. Rows need not be in date order.
        // A seconds value would otherwise suggest a gap reaching back to 1970.
        if (Number.isSafeInteger(ts) && ts >= 1e12 && ts < earliest) earliest = ts;
      } catch {
        // The last row may still be in flight. A parse error could quote a prompt.
      }
    }
  } catch {
    // No readable history means we have no evidence of a gap.
    return null;
  }
  const first = new Date(earliest);
  return Number.isFinite(first.getTime()) ? ymd(first) : null;
}
