import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `docs/architecture.md` is the only index of what `src/` holds, so a module
 * absent from it is invisible to every reader who starts at the docs.
 *
 * IT ASKS FOR A TABLE ROW, NOT A MENTION, and the difference is not academic:
 * the first cut of this test looked the backticked path up ANYWHERE on the page
 * and passed with `src/providers.ts` having no row at all — the page names it in
 * a paragraph of the next section down, "The provider dimension". 66 rows, 67
 * modules, green. A row is what a reader scanning the index sees; a sentence in
 * someone else's section is not, and only the row form can tell them apart.
 *
 * The path is still matched BACKTICKED rather than as a bare basename, for the
 * reason the first cut got right: `format.ts` is a substring of `live-format.ts`
 * and `search.ts` of `backfill-search.ts`, so a basename check passes vacuously
 * for exactly the modules most likely to be forgotten.
 */
test("every src module has a row in docs/architecture.md's module table", () => {
  const repo = join(import.meta.dir, "..");
  const doc = readFileSync(join(repo, "docs", "architecture.md"), "utf8");
  const rows = new Set(
    doc
      .split("\n")
      .map((line) => /^\| `(src\/[^`]+\.ts)` \|/.exec(line)?.[1])
      .filter((path): path is string => path !== undefined),
  );
  const missing = readdirSync(join(repo, "src"))
    .filter((f) => f.endsWith(".ts"))
    .filter((f) => !rows.has(`src/${f}`));
  expect(missing).toEqual([]);
});
