// The one rule for "is this directory entry a transcript file", shared by the
// three JSONL walkers (`scan.ts`, `codex-ingest.ts`, `codex-usage.ts`).
//
// All three used to spell it `entry.isFile() && entry.name.endsWith(".jsonl")`,
// and all three therefore SILENTLY SKIPPED A SYMLINK. `readdirSync(…,
// { withFileTypes: true })` does not follow links — a `Dirent` for one answers
// false to `isFile()` AND to `isDirectory()` — so a transcript linked into a
// scanned tree (which is how a second machine's rollouts, an archived project
// and this repo's own fixture trees have all been wired at one time or another)
// contributed nothing, with no error and no count anywhere to notice it by.
//
// Resolved rather than assumed: a symlink is accepted only when it points at a
// real file INSIDE THE ROOT BEING WALKED. What that costs, spelled honestly:
// per SYMLINK a `realpath` and a `stat` on the link's target, and per WALK one
// `realpath` on the root — taken in `jsonlEntryTest` before the first entry is
// read, so it is paid whether or not the tree holds a link. Nothing at all on a
// regular entry. It is also what keeps a dangling link out of the caller's list
// rather than leaving it to fail at read time, where two of the three callers
// would count it as an unreadable transcript.
//
// WHY THE ROOT TEST IS NOT OPTIONAL. `data/remote/<host>/` is filled by
// `rsync -a`, which mirrors a symlink verbatim rather than its target. A link
// in macpro's `~/.claude/projects/` naming `/Users/rune/.claude/projects/…`
// therefore arrives in the macpro mirror as an absolute path that RESOLVES ON
// THE MINI — so accepting it walks a MINI transcript under the macpro root, and
// `store.ts`'s `host = excluded.host` upsert relabels every row it produced.
// Measured before this test existed: `mini 224` became `macpro 224`, and back
// again on the next tick that read the real root. That is the 2026-07-07
// host-corruption class this repo's CLAUDE.md forbids, so containment is the
// condition, not a nicety. Same-root aliases — the fixture trees and archived
// projects the paragraph above is about — are inside the root and stay accepted.
//
// DIRECTORY symlinks are deliberately NOT followed here: this predicate answers
// about files, the callers recurse on `isDirectory()` themselves, and following
// linked directories is how a walker meets a cycle.

import { lstatSync, realpathSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { sep } from "node:path";

/**
 * Paths already refused for escaping their root, so a tick every five minutes
 * does not reprint the same line forever. Bounded: past the cap the walker goes
 * quiet rather than growing a set in a long-lived serve process, since the
 * lines are a heads-up and not an audit trail.
 */
const escapedSeen = new Set<string>();
const ESCAPED_LOG_MAX = 64;

function warnEscaped(fullPath: string, resolved: string): void {
  if (escapedSeen.has(fullPath) || escapedSeen.size >= ESCAPED_LOG_MAX) return;
  escapedSeen.add(fullPath);
  console.warn(`walk: skipping ${fullPath} -> ${resolved} (resolves outside the root)`);
}

/**
 * Is `resolved` the root itself or something under it? Path-segment exact.
 *
 * `+ sep` is the whole of that exactness, and the pair that makes it
 * load-bearing is on this machine: the mirror roots are `data/remote/<host>/`,
 * and `mac` is a prefix of `macpro`. A bare `startsWith` accepts a link from
 * the `mac` root into `macpro`'s tree — the same host relabel, between two
 * mirrors instead of between a mirror and the local root.
 *
 * The `=== resolvedRoot` disjunct cannot fire from the only caller, which asks
 * only about paths that just answered `statSync(…).isFile()` while a walked
 * root is a directory. It is the predicate's definition rather than a live
 * branch, kept so the name is true of any caller.
 */
function insideRoot(resolved: string, resolvedRoot: string): boolean {
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + sep);
}

/**
 * The entry predicate for ONE walk of `root`, over `realpath(root)` taken here
 * and closed over.
 *
 * A factory rather than a `(entry, path, resolvedRoot)` argument because the
 * resolved root is the one thing a caller must not get wrong: an UNRESOLVED
 * root passed in refuses every honest link on this machine (`/var/folders/…`
 * against a target that resolved through `/private`) and would do it silently.
 * Closing over it makes "resolve the root once, at the top of the walk" the
 * only way to call this at all.
 *
 * There is deliberately NO cache across walks. The obvious one — remember
 * `realpath` per root string — is wrong for the case that root is ITSELF a
 * symlink and is repointed between two walks (an archive rotation, a mirror
 * switched over): the second walk would judge its links against the tree the
 * FIRST walk had, which is how a link that now escapes gets accepted with no
 * warn line. That is the 2026-07-07 relabel class again, so the answer is one
 * `realpath` per walk and no state between them.
 *
 * A root whose `realpath` throws falls back to the caller's own spelling. That
 * refuses links rather than accepting them (the unresolved spelling matches
 * nothing a `realpath`'d target starts with, unless the two agree already), so
 * the failure direction is a missed transcript and never a relabelled host. In
 * practice the walkers never see it: a root that cannot be resolved cannot be
 * `readdir`'d either, so there are no entries to ask about.
 */
export function jsonlEntryTest(root: string): (entry: Dirent, fullPath: string) => boolean {
  let resolvedRoot: string;
  try {
    resolvedRoot = realpathSync(root);
  } catch {
    resolvedRoot = root;
  }
  return (entry, fullPath) => isJsonlEntry(entry, fullPath, resolvedRoot);
}

/**
 * Whether a directory entry is a `.jsonl` file — through a symlink if need be,
 * and only while the link stays inside `resolvedRoot` (see the header).
 *
 * `resolvedRoot` is the realpath of the directory the walk STARTED at, not of
 * the directory this entry sits in: a link one level down that reaches back up
 * into the same tree is an alias within the root and is fine, and it is only
 * leaving the root that relabels hosts.
 */
function isJsonlEntry(entry: Dirent, fullPath: string, resolvedRoot: string): boolean {
  if (!entry.name.endsWith(".jsonl")) return false;
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) {
    // NEITHER a file nor a link nor a directory — which on Linux is not
    // "something exotic", it is `DT_UNKNOWN`: a filesystem whose `readdir` does
    // not carry the type at all (some network and fuse mounts, and older
    // reiserfs/xfs layouts) answers false to every `is*()` on the `Dirent`, and
    // an ordinary transcript there would be skipped with no way to notice.
    // `lstat` asks the question `readdir` declined to answer. macOS always
    // types its entries, so nothing here runs on the machines this repo has CI
    // for — the fallback is why it is spelled as a plain `lstat` rather than as
    // anything cleverer.
    //
    // The `isDirectory()` line is EQUIVALENT to falling through — `lstat` on a
    // directory answers neither file nor link, so `!st.isSymbolicLink()` below
    // returns the same `false`, modulo a replace-between-readdir-and-lstat race
    // (the directory swapped for a link in that window would be resolved by the
    // `lstat` path and refused by this one) — and is kept for the `lstat` it
    // saves on a TYPED filesystem, where the only entry that reaches it is a
    // directory named `*.jsonl`.
    if (entry.isDirectory()) return false;
    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      return false;
    }
    if (st.isFile()) return true;
    if (!st.isSymbolicLink()) return false;
  }
  try {
    // `realpath` on both sides, because containment is a question about the
    // filesystem and not about strings: `/tmp` is a link to `/private/tmp` on
    // this machine, and comparing an unresolved root against a resolved target
    // would refuse every honest link under it.
    const resolved = realpathSync(fullPath);
    if (!statSync(resolved).isFile()) return false;
    if (!insideRoot(resolved, resolvedRoot)) {
      warnEscaped(fullPath, resolved);
      return false;
    }
    return true;
  } catch {
    // Dangling, or a link into something this process cannot stat. Not a file.
    return false;
  }
}

/**
 * Forget the refused-link log — the only state this module keeps between walks.
 * Tests only; a walk never needs it.
 */
export function resetEscapedLogForTest(): void {
  escapedSeen.clear();
}
