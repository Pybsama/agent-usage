// Where the `gh` CLI lives. A LEAF module — it imports nothing from src/ — so
// `merge-confirm.ts` and `confirm-export.ts` can both use it without importing
// each other (test/import-cycles.test.ts pins that).

import { existsSync } from "node:fs";

/**
 * Where `gh` is looked for after `PATH` (fix round 1). The mini's launchd job
 * runs with launchd's default `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, and
 * Homebrew installs `gh` under `/opt/homebrew/bin` (Apple silicon) or
 * `/usr/local/bin` (Intel), so a bare `"gh"` argv was `Executable not found`
 * on the one host the `gh` path exists for.
 */
export const GH_FALLBACK_PATHS = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"] as const;

/** The `gh` binary: `PATH` first, then `GH_FALLBACK_PATHS`, or null. */
export function resolveGhBinary(
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
  isFile: (path: string) => boolean = existsSync,
): string | null {
  const onPath = which("gh");
  if (onPath) return onPath;
  for (const path of GH_FALLBACK_PATHS) if (isFile(path)) return path;
  return null;
}
