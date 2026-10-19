// Round-15 P4, fix round 1 batch 3: the probe's open list rides the merged
// list's `--limit`, so an open list at the limit is reported as truncated the
// way the merged list is.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_EXPORT_FILE, formatExportLog, runConfirmExport } from "../src/confirm-export";

const T0 = "2026-10-19T12:00:00.000Z";
const openEntry = (pr: number, login: string) => ({ number: pr, state: "OPEN", headRefName: `b${pr}`, author: { login } });

async function exportWith(openCount: number) {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-r15-fix1b3-"));
  try {
    const out = join(dir, CONFIRM_EXPORT_FILE);
    // Colleagues' PRs fill the list: the limit cuts gh's raw answer, before the user filter.
    const openList = Array.from({ length: openCount }, (_, i) => openEntry(100 - i, i === 0 ? "RuneLind" : "colleague"));
    const result = await runConfirmExport({
      out,
      slugs: ["example-org/meadow-api"],
      owners: ["example-org"],
      host: "macpro",
      sinceIso: "2026-07-21T00:00:00Z",
      whoami: async () => ({ ok: true, login: "RuneLind" }),
      runGh: async () => ({ ok: true, out: "[]", openOut: JSON.stringify(openList) }),
      now: () => Date.parse(T0),
      limit: 3,
    });
    return { result, lines: formatExportLog(result, out, "2026-07-21T00:00:00Z", T0) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("item 1: an open list at --limit is reported", () => {
  test("gh's raw open list at the limit gets a TRUNCATED line, though the user's slice is one PR", async () => {
    const { result, lines } = await exportWith(3);
    expect(result.written!.open).toEqual({ "example-org/meadow-api": [{ pr: 100, headRef: "b100", author: "RuneLind" }] });
    expect(result.repos[0]!.truncated).toBeUndefined();
    expect(lines.slice(1)).toEqual([`${T0} confirm-export: example-org/meadow-api: open list TRUNCATED at --limit 3`]);
    expect(result.repos[0]!.openTruncated).toBe(3);
  });

  test("an open list under the limit reports nothing", async () => {
    const { result, lines } = await exportWith(2);
    expect(result.repos[0]!.openTruncated).toBeUndefined();
    expect(lines).toHaveLength(1);
  });
});
