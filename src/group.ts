// Grouping for the Projects table.
//
// `normalizeProject` (project.ts) already answers "which project does this
// message belong to", and it answers it precisely — a session started in
// `<repo>/bots/jarvis` is its own project, exactly as Claude Code files it.
// That precision is what produces 195 rows, ~90 of them throwaway benchmark
// scratch dirs under one repo, and three rows all labelled "jarvis" because
// the table shows only the last path segment.
//
// So this module is presentation-only: it folds those rows into a two- or
// three-level tree WITHOUT changing attribution. Every concrete project keeps
// its own path, its own detail page, and its own numbers; the tree just decides
// which rows nest under which header.
//
// Two rules, applied in order:
//
//   1. Repo root — a path is charged to the first directory below its
//      containing folder (`~/source/private/muninn/benchmarks/scratch/X` →
//      `~/source/private/muninn`). The containing folder (`source/private`,
//      `source/acme`, `private`, …) becomes the top-level group.
//   2. Name buckets — repos in the same group whose names match a bucket
//      pattern merge into one node, so `javrvis`, `javrvis-users-table`,
//      `jarvis-search-dashboard` and `presentation-jarvis` read as one
//      "jarvis" line instead of four scattered ones.
//
// Ephemeral session scratchpads (`/private/tmp/claude-<uid>/…`) are pulled out
// into their own top-level "scratchpad" group ahead of both rules, so throwaway
// worktree/bot runs stop scattering as bare leaves in "other".

/** The fields of a project summary that grouping needs (see webclient.ts). */
export interface GroupableProject {
  project: string;
  costUSD: number;
  costThisWeek: number;
  totalTokens: number;
  sessionCount: number;
  hosts: string[];
  lastActivity: string;
}

/** A row in the grouped Projects table. Leaves have no children. */
export interface ProjectNode {
  /** Stable across renders — used as the expand/collapse identity. */
  key: string;
  label: string;
  /** Full path, when this node is exactly one concrete project (row links). */
  project?: string;
  /** Concrete projects underneath (1 for a leaf). */
  count: number;
  children: ProjectNode[];
  costUSD: number;
  costThisWeek: number;
  totalTokens: number;
  sessionCount: number;
  hosts: string[];
  lastActivity: string;
}

/**
 * Repo names merged into a single node within their group. Matching is on the
 * repo name only, never the full path, so `muninn/bots/jarvis` stays under
 * `muninn` (rule 1 already charged it there) rather than jumping buckets.
 */
export const NAME_BUCKETS: { name: string; match: RegExp }[] = [
  // "javrvis" is a real (misspelled) repo name, not a typo in this list.
  { name: "jarvis", match: /jarvis|javrvis/i },
];

/** Leading `/Users/<name>` or `/home/<name>`, if the path has one. */
const HOME_RE = /^(\/(?:Users|home)\/[^/]+)(?=\/|$)/;

/**
 * A Claude Code session scratchpad: `/private/tmp/claude-<uid>/…`. These are
 * ephemeral per-session temp dirs holding throwaway git worktrees (`…-wt`) and
 * bot checkouts (`bots/<name>`); a subagent run with its cwd inside one gets
 * attributed as a standalone project, so without special-casing they scatter as
 * bare `jarvis`/`pr258-review` leaves in "other". `$1` is the path below the
 * temp root.
 */
const SCRATCHPAD_RE = /^\/private\/tmp\/claude-[^/]+\/(.+)$/;

/** A dash-encoded owning-project segment, e.g. `-Users-rune-source-private-mimir`. */
const ENCODED_OWNER_RE = /^-(?:Users|home)-/;

/** A session-id segment (the UUID directory under the encoded owner). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Group holding the ephemeral session scratchpads (see `SCRATCHPAD_RE`). */
export const SCRATCHPAD_GROUP = "scratchpad";

/** Group holding everything that doesn't sit in a recognizable workspace. */
const OTHER = "other";

/** Label for a node whose path is the group/repo directory itself. */
const ROOT_LABEL = "(root)";

export interface Classification {
  /** Top-level group, e.g. "source/private", "private", "other". */
  group: string;
  /** Directory the project is charged to (may equal the project path). */
  repoPath: string;
  /** Display name for the repo, e.g. "muninn". */
  repoLabel: string;
}

/**
 * Decide which group and repo a project path belongs to.
 *
 * `~/source` is treated as a pure workspace holder and skipped, so the group is
 * the folder inside it (`source/private`, `source/acme`) rather than one giant
 * "source". A path directly under the home dir groups by its first segment
 * (`~/private/airthings` → group "private"). Dot-directories, paths outside a
 * home dir (`/private/tmp/...` scratchpads, `/private/var/...` probes) and the
 * bare home dir itself all land in "other", each as its own leaf.
 */
export function classifyProject(path: string): Classification {
  const other = (): Classification => ({
    group: OTHER,
    repoPath: path,
    repoLabel: lastSegment(path),
  });

  // Ephemeral session scratchpads get their own group, each keeping its own
  // path/attribution but labelled with the owning repo (when the temp path
  // encodes one) plus the meaningful tail, so `mimir/main-wt/bots/jarvis` reads
  // as one recognizable row instead of a bare `jarvis` in "other".
  const scratch = path.match(SCRATCHPAD_RE)?.[1];
  if (scratch) {
    return { group: SCRATCHPAD_GROUP, repoPath: path, repoLabel: scratchpadLabel(scratch) };
  }

  const home = path.match(HOME_RE)?.[1];
  if (!home || !path.startsWith(home + "/")) return other();

  const segs = path.slice(home.length + 1).split("/").filter(Boolean);
  if (!segs.length || segs[0]!.startsWith(".")) return other();

  // `~/source/<folder>/<repo>/…` — skip the workspace holder.
  const inSource = segs[0] === "source";
  const rest = inSource ? segs.slice(1) : segs;
  const prefix = inSource ? `${home}/source` : home;
  const groupPrefix = inSource ? "source/" : "";
  if (!rest.length) return other(); // `~/source` itself
  if (rest[0]!.startsWith(".")) return other();

  const group = groupPrefix + rest[0]!;
  if (rest.length === 1) {
    // The group directory itself was used as a cwd — keep it in its own group
    // as a distinctly labelled leaf rather than exiling it to "other".
    return { group, repoPath: path, repoLabel: ROOT_LABEL };
  }
  return {
    group,
    repoPath: `${prefix}/${rest[0]}/${rest[1]}`,
    repoLabel: rest[1]!,
  };
}

function lastSegment(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : p;
}

/**
 * Readable label for a scratchpad path (the part below `/private/tmp/claude-*`).
 * When the first segment dash-encodes an owning project, decode its repo name
 * and drop the session-id + `scratchpad` scaffolding, so
 * `-Users-rune-source-private-mimir/<uuid>/scratchpad/main-wt/bots/jarvis`
 * becomes `mimir/main-wt/bots/jarvis`; otherwise the tail stands on its own
 * (`mdx-mermaid-wt/bots/jarvis`). The repo decode is last-token-only, so a repo
 * name containing dashes shows just its final token — acceptable for a label,
 * since the row's tooltip/detail page always carry the full path.
 */
function scratchpadLabel(rest: string): string {
  let segs = rest.split("/").filter(Boolean);
  let owner = "";
  if (segs[0] && ENCODED_OWNER_RE.test(segs[0])) {
    owner = segs[0].replace(/^-/, "").split("-").pop() ?? "";
    segs = segs.slice(1);
    if (segs[0] && UUID_RE.test(segs[0])) segs = segs.slice(1);
    if (segs[0] === "scratchpad") segs = segs.slice(1);
  }
  const tail = segs.join("/");
  return owner ? (tail ? `${owner}/${tail}` : owner) : tail || rest;
}

/** The bucket a repo name belongs to, or null when it stands alone. */
export function bucketFor(repoLabel: string): string | null {
  for (const b of NAME_BUCKETS) if (b.match.test(repoLabel)) return b.name;
  return null;
}

/** Path of `child` relative to `base`, or "" when they are the same path. */
function relativeTo(base: string, child: string): string {
  return child === base ? "" : child.slice(base.length + 1);
}

/** Fold a project's totals into an accumulator node. */
function accumulate(node: ProjectNode, p: GroupableProject): void {
  node.count += 1;
  node.costUSD += p.costUSD;
  node.costThisWeek += p.costThisWeek;
  node.totalTokens += p.totalTokens;
  node.sessionCount += p.sessionCount;
  for (const h of p.hosts) if (!node.hosts.includes(h)) node.hosts.push(h);
  // Strings, not Dates: these are ISO-8601 UTC, so lexical max is chronological
  // max and we avoid parsing once per project per render.
  if (p.lastActivity > node.lastActivity) node.lastActivity = p.lastActivity;
}

function emptyNode(key: string, label: string): ProjectNode {
  return {
    key,
    label,
    count: 0,
    children: [],
    costUSD: 0,
    costThisWeek: 0,
    totalTokens: 0,
    sessionCount: 0,
    hosts: [],
    lastActivity: "",
  };
}

/**
 * Build the grouped tree.
 *
 * Shape: group → (bucket →) repo → concrete project. A repo holding a single
 * concrete project collapses to a leaf that links straight to it; a repo
 * holding several keeps them as children, labelled by their path relative to
 * the repo (`bots/jarvis`, `benchmarks/scratch/…`) so same-named leaves under
 * different repos stay distinguishable. Totals on every interior node are the
 * sum of its subtree.
 *
 * A node may carry BOTH `project` and `children` — a repo whose own root was
 * used as a cwd and which also has subdirectory projects. Such a row links to
 * its own detail page and expands; the caller is responsible for giving the
 * two actions separate click targets.
 */
export function buildProjectTree(projects: GroupableProject[]): ProjectNode[] {
  const groups = new Map<string, ProjectNode>();
  // Repo accumulators, keyed by group + repo path, plus the concrete projects
  // charged to each so we can decide leaf-vs-parent once the pass is done.
  const repos = new Map<
    string,
    { node: ProjectNode; group: string; bucket: string | null; repoPath: string; items: GroupableProject[] }
  >();

  // Map-key separator: a NUL, the one byte that cannot appear in a path, so
  // `group + SEP + repoPath` stays unambiguous even for paths containing
  // spaces (there is a real "~/private/TV Shows/…" project). Written as an
  // escape — a literal NUL here would make git treat this file as binary.
  const SEP = "\u0000";

  for (const p of projects) {
    const { group, repoPath, repoLabel } = classifyProject(p.project);

    let g = groups.get(group);
    if (!g) {
      g = emptyNode(`g:${group}`, group);
      groups.set(group, g);
    }
    accumulate(g, p);

    const repoKey = `${group}${SEP}${repoPath}`;
    let r = repos.get(repoKey);
    if (!r) {
      r = {
        node: emptyNode(`r:${repoPath}`, repoLabel),
        group,
        // Scratchpad leaves stay flat under their group — a repoLabel like
        // `mimir/main-wt/bots/jarvis` would otherwise trip the jarvis bucket and
        // nest owner-mixed rows under a bogus "jarvis" node.
        bucket: group === SCRATCHPAD_GROUP ? null : bucketFor(repoLabel),
        repoPath,
        items: [],
      };
      repos.set(repoKey, r);
    }
    accumulate(r.node, p);
    r.items.push(p);
  }

  // Bucket accumulators live between group and repo, one per (group, bucket).
  const buckets = new Map<string, ProjectNode>();

  for (const r of repos.values()) {
    // A repo covering exactly its own path is a leaf that links to it.
    if (r.items.length === 1 && r.items[0]!.project === r.repoPath) {
      r.node.project = r.repoPath;
    } else if (r.items.length === 1) {
      // A single project deeper than the repo root (the root itself was never
      // used as a cwd) — still a leaf, but label the full relative path so it
      // doesn't read as a bare "jarvis".
      const only = r.items[0]!;
      r.node.project = only.project;
      r.node.label = `${r.node.label}/${relativeTo(r.repoPath, only.project)}`;
    } else {
      // A repo that is ALSO a project in its own right (the common case: the
      // repo root was used as a cwd, and subdirectories were too) links to its
      // own detail page as well as expanding. Without this the biggest
      // projects — muninn, meadow-api-claude — would be reachable only by
      // expanding and hunting for the "(root)" child.
      if (r.items.some((p) => p.project === r.repoPath)) r.node.project = r.repoPath;
      r.node.children = r.items.map((p) => {
        const rel = relativeTo(r.repoPath, p.project);
        const leaf = emptyNode(`p:${p.project}`, rel || ROOT_LABEL);
        accumulate(leaf, p);
        leaf.project = p.project;
        return leaf;
      });
    }

    let parent = groups.get(r.group)!;
    if (r.bucket) {
      const bKey = `${r.group}${SEP}${r.bucket}`;
      let b = buckets.get(bKey);
      if (!b) {
        b = emptyNode(`b:${r.group}:${r.bucket}`, r.bucket);
        buckets.set(bKey, b);
        parent.children.push(b);
      }
      // Roll the repo's already-summed totals up into the bucket.
      b.count += r.node.count;
      b.costUSD += r.node.costUSD;
      b.costThisWeek += r.node.costThisWeek;
      b.totalTokens += r.node.totalTokens;
      b.sessionCount += r.node.sessionCount;
      for (const h of r.node.hosts) if (!b.hosts.includes(h)) b.hosts.push(h);
      if (r.node.lastActivity > b.lastActivity) b.lastActivity = r.node.lastActivity;
      parent = b;
    }
    parent.children.push(r.node);
  }

  // A bucket that caught only one repo adds a pointless level — drop it.
  for (const g of groups.values()) {
    g.children = g.children.flatMap((c) =>
      c.key.startsWith("b:") && c.children.length === 1 ? c.children : [c],
    );
  }

  return [...groups.values()];
}

export type NodeSortKey = "label" | "lastActivity" | "costThisWeek" | "costUSD";

/** Sort a tree in place-ish (returns new arrays), recursively, by one key. */
export function sortTree(
  nodes: ProjectNode[],
  key: NodeSortKey,
  dir: 1 | -1,
): ProjectNode[] {
  const sorted = [...nodes].sort((a, b) => {
    const av = a[key];
    const bv = b[key];
    const cmp =
      typeof av === "number" && typeof bv === "number"
        ? av - bv
        : String(av).localeCompare(String(bv));
    return cmp * dir;
  });
  for (const n of sorted) n.children = sortTree(n.children, key, dir);
  return sorted;
}

/** Every node key at depth 0 — the default-expanded set. */
export function topLevelKeys(nodes: ProjectNode[]): string[] {
  return nodes.map((n) => n.key);
}

/**
 * Keys of every node that can expand (has children), at any depth.
 *
 * This is the set "Expand all" fills and the set an all-expanded check must
 * test against — counting *rendered rows* instead would report a tree with one
 * open group as fully expanded.
 */
export function expandableKeys(nodes: ProjectNode[]): string[] {
  const out: string[] = [];
  const walk = (ns: ProjectNode[]): void => {
    for (const n of ns) {
      if (n.children.length) out.push(n.key);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}
