// Pins the import graph around `src/gh.ts`. `confirm-export.ts` once imported
// `resolveGhBinary` from `merge-confirm.ts`, which imports `confirm-export.ts`
// — a cycle (review 5, F7). The helper moved to the leaf `gh.ts`; this reads
// the import statements of src/ as text so a re-added import fails here, not
// only in a reviewer's head. Type-only imports count: they are edges too.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..", "src");

/**
 * Relative module specifiers of one source file (static, re-export and
 * dynamic), with comments stripped first so prose quoting an import is not an
 * edge, and a `.js`/`.ts` suffix dropped so `./x.js` is the module `./x`.
 */
function relativeImports(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']+)["']/gm;
  for (const m of code.matchAll(re)) out.push(m[1]!.replace(/\.(?:js|ts)$/, ""));
  return out;
}

/** src module name (no extension) → the src modules it imports. */
function srcGraph(): Map<string, string[]> {
  const g = new Map<string, string[]>();
  for (const f of readdirSync(SRC)) {
    if (!f.endsWith(".ts")) continue;
    const deps = relativeImports(readFileSync(join(SRC, f), "utf8"))
      .filter((s) => s.startsWith("./"))
      .map((s) => s.slice(2));
    g.set(f.replace(/\.ts$/, ""), deps);
  }
  return g;
}

/** Whether `to` is reachable from `from` along import edges. */
function reaches(g: Map<string, string[]>, from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [...(g.get(from) ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (n === to) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...(g.get(n) ?? []));
  }
  return false;
}

describe("import graph: gh.ts leaf, no confirm-export <-> merge-confirm cycle", () => {
  const g = srcGraph();

  test("the parser sees the edges it must see", () => {
    expect(relativeImports(`import { a } from "./x";\nimport type { B } from "./y";\nexport { c } from "./z";\nconst m = await import("./w");\nimport "./side";`))
      .toEqual(["./x", "./y", "./z", "./w", "./side"]);
    // A suffixed specifier is the same module; prose quoting an import is not one.
    expect(relativeImports(`import type { G } from "./merge-confirm.js";\nimport { h } from "./h.ts";`))
      .toEqual(["./merge-confirm", "./h"]);
    expect(relativeImports(`// it took this from "./merge-confirm"\n/* or from "./old" */\nconst u = "https://x"; import { k } from "./k";`))
      .toEqual(["./k"]);
    expect(g.get("merge-confirm")).toContain("confirm-export");
    expect(g.get("merge-confirm")).toContain("gh");
    expect(g.get("confirm-export")).toContain("gh");
  });

  test("gh.ts imports nothing from src/", () => {
    expect(g.get("gh")).toEqual([]);
  });

  test("confirm-export does not reach merge-confirm", () => {
    expect(g.get("confirm-export")).not.toContain("merge-confirm");
    expect(reaches(g, "confirm-export", "merge-confirm")).toBe(false);
  });
});
