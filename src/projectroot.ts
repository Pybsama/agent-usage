// The one `IsProjectRoot` predicate that reads the filesystem.
//
// Split out of `project.ts` rather than kept beside its siblings: `project.ts`
// is reached from the browser bundle (`parse.ts` -> `normalizeProject`,
// `pipeline-ledger.ts` -> `stripWorktree`), and this single `existsSync` was
// enough to put a stubbed `node:fs` into `/app.js`. The rest of `project.ts` is
// string arithmetic and belongs on both sides of the seam; this does not.

import { existsSync } from "node:fs";

import type { IsProjectRoot } from "./project";

/** Default predicate: a directory is a project root if it contains `.git`. */
export const gitProjectRoot: IsProjectRoot = (path: string) =>
  existsSync(`${path}/.git`);
