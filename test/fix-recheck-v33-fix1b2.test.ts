/**
 * MARKERS v33, fix round 1 batch 2 (PR #279): how a re-check's scope pairs with
 * a verify line's, the re-check row's label, and the per-item row's plurals.
 * Since v39 the pairing is read through the re-check dedup: the
 * `recheck-unstated` flag is retired (round-20 D1).
 */
import { describe, expect, test } from "bun:test";
import {
  dedupRecheckStatements,
  type LedgerRecheckEvent,
} from "../src/pipeline-ledger";

const AFTER = "2026-10-20T10:00:00.000Z";
const rc = (scope: string, sessionId = "s1", timestamp = AFTER): LedgerRecheckEvent => ({
  sessionId,
  timestamp,
  quote: `re-check (${scope} fix round 1 batch 2): 2 remaining, 1 still apply, 1 dropped, 0 rewritten`,
});
// v39 (round-20 D1): the \`recheck-unstated\` flag is retired, so a scope's
// pairing is read where it still decides a count: the re-check dedup.
const pairs = (a: string, b: string) => dedupRecheckStatements([rc(a), rc(b)]).rechecks.length === 1;

describe("(1) a re-check's scope pairs with a verify line's", () => {
  test("two repos with one PR number are two re-checks, and one does not answer the other", () => {
    expect(dedupRecheckStatements([rc("meadow-api #250"), rc("meadow-web #250")]).rechecks.length).toBe(2);
    expect(pairs("meadow-web #250", "meadow-api #250")).toBe(false);
  });

});

