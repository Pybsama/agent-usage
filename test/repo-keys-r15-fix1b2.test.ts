// Round-15 P4, fix round 1 batch 2: the E6 `<known>-<suffix>` fold is a
// ledger rule only (the extractor's `repoKeyOf` keys as before), folds only a
// directory-shaped key onto a configured checkout or a session project that is
// no home container or scratch directory, and `canonRepoKey` is idempotent.
import { describe, expect, test } from "bun:test";
import { canonRepoKey, repoAliasMap, repoFoldRoots, repoKeyResolver } from "../src/pipeline-ledger";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";

const H = "/Users/rune";
const PRIV = `${H}/source/private`;
const EMPLOYER = `${H}/source/acme`;
const API = `${EMPLOYER}/meadow-api`;
const GROCERY = `${PRIV}/nm-ai-grocerybot`;

/** The mini's `repoPaths` (2026-10-19), the config every finding was measured with. */
const REPO_PATHS: Record<string, string> = {
  "example-org/meadow-e2e-tests": `${EMPLOYER}/meadow-e2e-tests`,
  "RuneLind/claude-usage": `${PRIV}/claude-usage`,
  "RuneLind/muninn": `${PRIV}/muninn`,
  "RuneLind/huginn": `${PRIV}/huginn`,
  "RuneLind/mimir": `${PRIV}/mimir`,
  "RuneLind/samsung-tv-media": `${PRIV}/samsung-tv-media`,
  "example-org/meadow-api": API,
  [`${EMPLOYER}/meadow-api-claude`]: API,
  "example-org/meadow-web": `${EMPLOYER}/meadow-web`,
  "example-org/meadow-console": `${EMPLOYER}/meadow-console`,
  "example-org/meadow-docker-compose": `${EMPLOYER}/meadow-docker-compose`,
  "example-org/meadow-skattehendelser": `${EMPLOYER}/meadow-skattehendelser`,
  "example-org/meadow-muninn": `${EMPLOYER}/muninn-cloud`,
  "example-org/meadow-gizmo": `${EMPLOYER}/meadow-gizmo`,
  "example-org/meadow-contribution-beregning": `${EMPLOYER}/meadow-contribution-beregning`,
  "example-org/meadow-skjema-api": `${EMPLOYER}/meadow-skjema-api`,
  "example-org/meadow-skjema-web": `${EMPLOYER}/meadow-skjema-web`,
  "example-org/billing-component": `${EMPLOYER}/billing-component`,
};
const aliases = repoAliasMap(REPO_PATHS);

/** Every repo key and project the mini's merge table named (2026-10-19), scratch session ids collapsed. */
const REAL_KEYS = [
  "/private/tmp",
  "/private/tmp/claude-501/S/scratchpad/ci-lint-fix",
  "/private/tmp/claude-501/S/scratchpad/p3fix2/live",
  "/private/tmp/claude-501/S/scratchpad/p4/probe-cwd",
  "/private/tmp/claude-501/S/scratchpad/ver263-r1b2/live",
  "/private/tmp/claude-501/S/scratchpad/wt-142",
  "/private/tmp/claude-501/S/scratchpad/wt-tailscale-bind",
  "/Users/rune/.claude/skills",
  "/Users/rune/source/acme/meadow-api",
  "/Users/rune/source/acme/meadow-api-8359",
  "/Users/rune/source/acme/meadow-api-claude",
  "/Users/rune/source/acme/meadow-console",
  "/Users/rune/source/acme/meadow-console/frontend",
  "/Users/rune/source/acme/meadow-docker-compose",
  "/Users/rune/source/acme/meadow-docker-compose/mock",
  "/Users/rune/source/acme/meadow-dokgen",
  "/Users/rune/source/acme/meadow-e2e-tests",
  "/Users/rune/source/acme/meadow-e2e-tests-claude",
  "/Users/rune/source/acme/meadow-gizmo",
  "/Users/rune/source/acme/meadow-kode-wiki",
  "/Users/rune/source/acme/meadow-skattehendelser",
  "/Users/rune/source/acme/meadow-skjema-api",
  "/Users/rune/source/acme/meadow-skjema-web",
  "/Users/rune/source/acme/meadow-contribution-beregning",
  "/Users/rune/source/acme/meadow-web",
  "/Users/rune/source/acme/muninn-cloud",
  "/Users/rune/source/private/aksje-trader",
  "/Users/rune/source/private/aksje-trader-broker-robust",
  "/Users/rune/source/private/aksje-trader-burnin",
  "/Users/rune/source/private/aksje-trader-contract-fix",
  "/Users/rune/source/private/aksje-trader-fx",
  "/Users/rune/source/private/aksje-trader-label",
  "/Users/rune/source/private/aksje-trader-news-explainer",
  "/Users/rune/source/private/aksje-trader-news-gui",
  "/Users/rune/source/private/aksje-trader-newslog",
  "/Users/rune/source/private/aksje-trader-portfolio-feed",
  "/Users/rune/source/private/antropic-claude-knowledge",
  "/Users/rune/source/private/claude-hivemind",
  "/Users/rune/source/private/claude-usage",
  "/Users/rune/source/private/documents-vector-search",
  "/Users/rune/source/private/grocerybot",
  "/Users/rune/source/private/huginn",
  "/Users/rune/source/private/huginn/huginn-capra",
  "/Users/rune/source/private/huginn/huginn-jarvis",
  "/Users/rune/source/private/huginn/huginn-jarvis/data/wiki",
  "/Users/rune/source/private/huginn/huginn-employer",
  "/Users/rune/source/private/javrvis",
  "/Users/rune/source/private/javrvis-users-table",
  "/Users/rune/source/private/mimir",
  "/Users/rune/source/private/mimir-pr3",
  "/Users/rune/source/private/muninn",
  "/Users/rune/source/private/muninn/models",
  "/Users/rune/source/private/netgate-monitoring",
  "/Users/rune/source/private/nm-ai-grocerybot",
  "/Users/rune/source/private/nm-ai-grocerybot-gate",
  "/Users/rune/source/private/nm-ai-grocerybot-pr14",
  "/Users/rune/source/private/samsung-tv-media",
  "/Users/rune/source/private/torrent-manager",
  "/Users/rune/source/private/yggdrasil",
  "/Users/rune/source/private/youtube-transcripts",
  "example-org/billing-component",
  "example-org/meadow-api",
  "example-org/meadow-console",
  "example-org/meadow-docker-compose",
  "example-org/meadow-dokgen",
  "example-org/meadow-e2e-tests",
  "example-org/meadow-gizmo",
  "example-org/meadow-muninn",
  "example-org/meadow-skjema-api",
  "example-org/meadow-skjema-web",
  "example-org/meadow-contribution-beregning",
  "example-org/meadow-web",
  "RuneLind/aksje-trader",
  "RuneLind/claude-hivemind",
  "RuneLind/claude-skills",
  "RuneLind/claude-usage",
  "RuneLind/documents-vector-search",
  "RuneLind/huginn",
  "RuneLind/mimir",
  "RuneLind/muninn",
  "RuneLind/nm-ai-grocerybot",
  "RuneLind/samsung-tv-media",
  "RuneLind/torrent-manager",
  "RuneLind/yggdrasil",
];
/** The merge table's `project` column: the keys above minus the ones only a `repo` or a confirm named. */
const SESSION_PROJECTS = REAL_KEYS.filter(
  (k) =>
    k.startsWith("/") &&
    k !== "/private/tmp" &&
    !/-(?:8359|broker-robust|burnin|contract-fix|fx|label|news-explainer|news-gui|newslog|portfolio-feed|pr3|gate|pr14)$/.test(k) &&
    k !== `${H}/.claude/skills` &&
    k !== `${PRIV}/huginn/huginn-capra` &&
    !/scratchpad\/(?:ci-lint-fix|wt-142|wt-tailscale-bind)$/.test(k),
);
/** Session projects that are no repository, which the corpus also holds. */
const CONTAINERS = [H, EMPLOYER, "/private/tmp"];

/** Claude transcript entries through one shared state, as the scanner reads a file. */
function composed(commands: string[], cwd: string, local: Set<string>): (number | string | null)[][] {
  const state = newPipelineScanState();
  const isLocal: IsProjectRoot = (p) => local.has(p);
  const ctx = { sourceFile: "t", isProjectRoot: isLocal, isKnownRepo: isLocal, repoKeyOf: repoKeyResolver(REPO_PATHS), fallbackProject: "?", host: "mini" };
  const t0 = Date.UTC(2026, 9, 16, 12);
  return commands
    .flatMap((command, i) =>
      pipelineEventsFromEntry(
        {
          type: "assistant",
          uuid: `u${i}`,
          sessionId: "s1",
          cwd,
          timestamp: new Date(t0 + i * 10_000).toISOString(),
          message: { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command } }] },
        },
        ctx as never,
        state,
      ),
    )
    .filter((e: PipelineEvent) => e.kind === "squash-composed")
    .map((e: PipelineEvent) => [e.prNumber, e.repo]);
}

describe("item 1: the extractor keys a <x>-<suffix> cwd as origin/main does", () => {
  const compose = (n: number) => `pbcopy <<'EOF'\nFix the thing (#${n})\n\nBody.\nEOF`;
  for (const [cwd, slug] of [
    [`${EMPLOYER}/meadow-e2e-tests-claude`, "example-org/meadow-e2e-tests"],
    [`${EMPLOYER}/meadow-api-8359`, "example-org/meadow-api"],
    [`${PRIV}/muninn-config`, "RuneLind/muninn"],
  ] as const) {
    test(`repoKeyOf(${cwd.replace(H, "~")}) is the cwd itself`, () => {
      expect(repoKeyResolver(REPO_PATHS)!(cwd)).toBe(cwd);
    });
    test(`checks -R ${slug}, a compose, then the merge from ${cwd.replace(H, "~")}: the compose keys to the cwd`, () => {
      const local = new Set([...Object.values(REPO_PATHS), cwd]);
      expect(composed([`gh pr checks 77 -R ${slug}`, compose(77), "gh pr merge 77 --squash"], cwd, local)).toEqual([[77, cwd]]);
    });
  }
});

describe("item 2: the suffix fold takes directory keys onto repo checkouts only", () => {
  const roots = repoFoldRoots(aliases, [...SESSION_PROJECTS, ...CONTAINERS]);
  // The store surfaces' shape (checkouts = roots) and the ledger's (4th arg).
  const shapes: [string, (k: string) => string][] = [
    ["store", (k) => canonRepoKey(k, aliases, roots)],
    ["ledger", (k) => canonRepoKey(k, aliases, roots, roots)],
  ];
  for (const [shape, canon] of shapes) {
    test(`${shape}: a file path, a home container's sibling and a scratch dir's sibling never fold`, () => {
      for (const k of [
        `${PRIV}/claude-usage-backup.json`,
        `${PRIV}/claude-usage.json.bak-r12f`,
        `${H}-old`,
        `${EMPLOYER}-old`,
        "/private/tmp-x",
      ]) {
        expect([k, canon(k)]).toEqual([k, k]);
      }
    });
    test(`${shape}: the E6 keys still fold`, () => {
      expect(canon(`${GROCERY}-pr14`)).toBe(GROCERY);
      expect(canon(`${GROCERY}-gate`)).toBe(GROCERY);
      expect(canon(`${API}-8359`)).toBe(API);
      expect(canon(`${PRIV}/aksje-trader-burnin`)).toBe(`${PRIV}/aksje-trader`);
      // A configured checkout that sits within two segments of home folds too.
      const dot = repoAliasMap({ "RuneLind/dotfiles": `${H}/dotfiles` });
      expect(canonRepoKey(`${H}/dotfiles-old`, dot, repoFoldRoots(dot, []))).toBe(`${H}/dotfiles`);
    });
  }
});

describe("item 3: canonRepoKey is idempotent", () => {
  // The ledger's two sets: fold roots hold every key the merge table named
  // (`knownRepos`), the checkout set only the projects.
  const foldRoots = repoFoldRoots(aliases, [...SESSION_PROJECTS, ...CONTAINERS, ...REAL_KEYS]);
  const checkouts = repoFoldRoots(aliases, [...SESSION_PROJECTS, ...CONTAINERS]);
  const canon = (k: string) => canonRepoKey(k, aliases, foldRoots, checkouts);

  test("a -wt- or -worktrees/ fold onto a <known>-<suffix> key folds on to <known>", () => {
    expect(canon(`${API}-8359`)).toBe(API);
    expect(canon(`${API}-8359-wt-fix`)).toBe(API);
    expect(canon(`${API}-8359-worktrees/a`)).toBe(API);
    expect(canon(`${GROCERY}-pr14-wt-x`)).toBe(GROCERY);
  });

  test("canon(canon(x)) === canon(x) over the real keys and their worktree shapes", () => {
    const bad: string[] = [];
    for (const k of REAL_KEYS) {
      for (const x of [k, `${k}-wt-fix`, `${k}-worktrees/a`, `${k}-x`, `${k}/.claude/worktrees/agent-1`]) {
        const once = canon(x);
        if (canon(once) !== once) bad.push(`${x} -> ${once} -> ${canon(once)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
