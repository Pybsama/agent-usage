// The plan ROLLUP: the payload `GET /api/plans` serves, built through the real
// store and the real plan files rather than from hand-written props.
//
// The discipline this campaign works under is "render the real payload and
// mutate your own fix": a `PlansPayload` typed by hand here would let
// `readPlansRollupInput` be deleted with the suite green. So every assertion
// below runs off `test/plan-fixture.ts` — a seeded `SqliteStore` and six written
// plan files — through `LivePlanIndex.refresh` → `corpus()` →
// `PlanRollupIndex.refresh`, which is the exact path the ingest tick takes.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPipelineLedger } from "../src/pipeline-ledger";
import { LivePlanIndex } from "../src/planlive";
import {
  canonicalRepoUrls,
  filterPlansSince,
  planPrUrl,
  PlanRollupIndex,
  PLANS_MAX_DAYS,
  type PlanRollupStore,
  type PlansPayload,
} from "../src/planrollup";
import { dispatchedUSD } from "../src/rework";
import { SqliteStore, type CampaignUsage } from "../src/store";
import { emptyTotals } from "../src/aggregate";
import {
  ANCIENT_SLUG,
  CAMPAIGN,
  CAMPAIGN_SLUG,
  CENSUS_BIG_MODEL,
  CENSUS_SMALL_MODEL,
  EXEC,
  LATE,
  READER_SLUG,
  titleTheLateSession,
  FACTLESS_CAMPAIGN,
  LINKED_REPO,
  ORPHAN_CAMPAIGN,
  ORPHAN_CAMPAIGN_AT,
  PRIOR,
  SLATED_SLUG,
  UNLINKED_REPO,
  seedAncientLeg,
  seedCampaignLeg,
  seedCensusFoldLegs,
  seedFactlessCampaign,
  seedNumberlessMerge,
  seedOrphanCampaign,
  seedPlanMerges,
  seedPlanStore,
  writeAncientPlanFile,
  writeCampaignPlanFile,
  writePlanDir,
  WINDOW_SINCE,
} from "./plan-fixture";

describe("planPrUrl: the link, and the guess that must never happen", () => {
  test("a mapped repo links; the SAME repo under its other spelling links too", () => {
    // `repoPaths` is what makes `example-org/meadow-e2e-tests` and the checkout path
    // one repo to the ledger, and the ledger canonicalizes BEFORE the merge
    // reaches this map. A `repoUrls` entry written against either spelling has
    // to survive that, or the config would be silently ineffective.
    const urls = canonicalRepoUrls(
      { "example-org/meadow-e2e-tests": "example-org/meadow-e2e-tests" },
      { "example-org/meadow-e2e-tests": "/Users/rune/source/acme/meadow-e2e-tests" },
    );
    expect(planPrUrl(urls, "/Users/rune/source/acme/meadow-e2e-tests", 313)).toBe(
      "https://github.com/example-org/meadow-e2e-tests/pull/313",
    );
    expect(planPrUrl(urls, "example-org/meadow-e2e-tests", 313)).toBe(
      "https://github.com/example-org/meadow-e2e-tests/pull/313",
    );
  });

  test("an unmapped repo is UNLINKED — never guessed from the directory name", () => {
    const urls = canonicalRepoUrls({ "/Users/rune/source/private/muninn": "RuneLind/muninn" });
    expect(planPrUrl(urls, "/Users/rune/source/private/muninn", 436)).toBe(
      "https://github.com/RuneLind/muninn/pull/436",
    );
    // The defect this whole map exists to prevent: the prototype emitted
    // `RuneLind/<basename>` for every repo it did not know, which is a plausible
    // link to somebody else's repository on a page that audits merges.
    expect(planPrUrl(urls, "/Users/rune/source/private/huginn", 12)).toBeNull();
    expect(planPrUrl(urls, "/Users/other/muninn", 12)).toBeNull();
  });

  test("no PR number, or a value that is not owner/repo, is null rather than a broken href", () => {
    const urls = canonicalRepoUrls({ a: "o/r" });
    expect(planPrUrl(urls, "a", null)).toBeNull();
    // `parseConfig` refuses these, so this is the second line of the same rule:
    // the function may not build an href out of anything but a coordinate.
    expect(planPrUrl(new Map([["a", "https://github.com/o/r"]]), "a", 3)).toBeNull();
    expect(planPrUrl(new Map([["a", "/Users/x/r"]]), "a", 3)).toBeNull();
  });

  test("the CANONICAL key wins over an alias key, whatever the JSON order", () => {
    // Both entries name one repo: `coord/one` canonicalizes ONTO `/checkout`,
    // and `/checkout` IS the canonical key. The one that is already canonical
    // wins — the alternative rule ("first wins") makes the answer depend on
    // `Object.entries` order, i.e. on how the operator's JSON happens to be
    // typed, which is not a rule anybody can reason about.
    const paths = { "coord/one": "/checkout" };
    const aliasFirst = canonicalRepoUrls(
      { "coord/one": "coord/one", "/checkout": "other/two" },
      paths,
    );
    const canonicalFirst = canonicalRepoUrls(
      { "/checkout": "other/two", "coord/one": "coord/one" },
      paths,
    );
    expect(aliasFirst.get("/checkout")).toBe("other/two");
    expect(canonicalFirst.get("/checkout")).toBe("other/two");
    // ...and one repo resolves to ONE coordinate whichever spelling is asked.
    expect(aliasFirst.get("coord/one")).toBe("other/two");
    expect(canonicalFirst.get("coord/one")).toBe("other/two");
  });

  test("a key with a trailing slash is the same key — `repoPaths` values are trimmed", () => {
    // `parseConfig` strips trailing slashes off every `repoPaths` VALUE
    // (`src/config.ts`), and the ledger keys merges by the trimmed path. A
    // `repoUrls` key written with the slash the shell's tab-completion adds was
    // silently inert: the entry existed, and every PR of that repo rendered
    // unlinked.
    const urls = canonicalRepoUrls({ "/Users/rune/source/private/muninn/": "RuneLind/muninn" });
    expect(planPrUrl(urls, "/Users/rune/source/private/muninn", 436)).toBe(
      "https://github.com/RuneLind/muninn/pull/436",
    );
  });

  test("a worktree key folds onto its checkout, exactly as the ledger folds a merge", () => {
    // The ledger canonicalizes `<root>/.claude/worktrees/<id>` onto `<root>`
    // BEFORE any keying (`stripWorktree`, `src/pipeline-ledger.ts`), so a
    // `repoUrls` key copied out of a worktree path has to fold the same way or
    // the map is not the parity its docblock claims.
    const urls = canonicalRepoUrls({
      "/Users/rune/source/private/muninn/.claude/worktrees/agent-7": "RuneLind/muninn",
    });
    expect(planPrUrl(urls, "/Users/rune/source/private/muninn", 436)).toBe(
      "https://github.com/RuneLind/muninn/pull/436",
    );
  });
});

describe("the payload types live in the browser-safe module", () => {
  test("`src/plans.ts` value-imports nothing from `./store`", () => {
    // PR 4's `src/plansview.ts` renders `PlansPayload` in the BROWSER. A
    // value-level `import { X } from "./store"` anywhere in its type home drags
    // `bun:sqlite` into `/app.js`, which does not resolve in a browser — and
    // `src/planrollup.ts` (the tick-side builder) has exactly that import for
    // `UNLINKED_AGENT`, which is why the types moved.
    //
    // A DECLARATION-LEVEL guard, like `test/stylesheet.test.ts`'s: the bundle
    // check cannot see it, because a type-only import is erased either way and
    // a value import would only fail at PR 4's first `bun build`.
    // EVERY form that survives to runtime, not just `import`: `export { X } from
    // "./store";` re-exports a VALUE and drags the same `bun:sqlite` in, and a
    // bare `import "./store";` drags it in for the side effect alone — both slid
    // past an `^import…from` anchor untouched. The `type` keyword must sit
    // directly after the keyword: an inline `{ type X }` specifier is erased too,
    // but a mixed list (`{ type X, Y }`) is not, and this file has no reason to
    // write either.
    const src = readFileSync(new URL("../src/plans.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/^import\s+"\.\/store";/m);
    const storeImports = [...src.matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s+"\.\/store";/gm)];
    expect(storeImports.length).toBeGreaterThan(0);
    for (const m of storeImports) expect(m[1]).toBe("type ");
    // ...and the payload types are actually here, not re-exported from a module
    // that is not (a guard that passes on an empty file is not a guard).
    for (const decl of ["interface PlansPayload", "interface PlanRollupRow", "interface PlanRollupPr"]) {
      expect(src).toContain(decl);
    }
  });
});

describe("the rollup, built the way the ingest tick builds it", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-plan-rollup-"));
  let store: SqliteStore;
  let index: LivePlanIndex;
  let rollup: PlanRollupIndex;
  let payload: PlansPayload;
  let planDir = "";

  beforeAll(() => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    seedPlanMerges(store);
    seedAncientLeg(store);
    seedCampaignLeg(store);
    seedOrphanCampaign(store);
    seedFactlessCampaign(store);
    planDir = writePlanDir(dir);
    writeAncientPlanFile(planDir);
    writeCampaignPlanFile(planDir);
    index = new LivePlanIndex({ planDir, muninnUrl: "http://muninn.test:3010" });
    rollup = new PlanRollupIndex({
      planDir,
      muninnUrl: "http://muninn.test:3010",
      repoUrls: { [LINKED_REPO]: "RuneLind/claude-usage" },
    });
    index.refresh(store);
    rollup.refresh(store, index.corpus());
    payload = rollup.payload();
  });

  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("one row per plan FILE, backlog rows included", () => {
    // Eight files, and the row set is the file set — a plan nothing has executed
    // is the backlog, which is half of what a plan page is for.
    expect(payload.plans.length).toBe(8);
    expect(payload.configured).toBe(true);
    expect(payload.totals.plans).toBe(8);
    expect(payload.totals.backlog + payload.totals.executed).toBe(8);
    expect(payload.plans.map((p) => p.slug)).toContain(ANCIENT_SLUG);
  });

  test("the plan file's own frontmatter, slate and muninn link ride along", () => {
    const row = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    expect(row.title).toBe("The live strip demo plan");
    expect(row.planStatus).toBe("ready");
    expect(row.slate).toEqual([1, 2, 3]);
    expect(row.total).toBe(3);
    expect(row.url).toBe(`http://muninn.test:3010/wiki?wiki=mimir&page=${SLATED_SLUG}`);
    expect(row.relPath).toBe(`plans/${SLATED_SLUG}.mdx`);
  });

  test("every attributed session is a leg, and the merges land on the leg that made them", () => {
    const row = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    // PRIOR planned, EXEC built, LATE is the third (titleless at seed time, so
    // it is attributed by path references alone).
    expect(row.legs.length).toBeGreaterThanOrEqual(2);
    expect(row.handovers).toBeGreaterThanOrEqual(1);
    expect(row.merges).toBe(2);
    expect(row.landed).toBe(2);
    expect(row.mergeUnconfirmed).toBe(0);
    const execLeg = row.legs.find((l) => l.sessionId === EXEC)!;
    expect(row.prs.every((pr) => pr.legIndex === execLeg.index)).toBe(true);
  });

  test("`reworkRounds` is derived from the row's OWN merges, and a merge with no round costs nothing", () => {
    // The field the rounds order ranks on beside `maxRounds`. It is arithmetic
    // over `prs`, which the payload already carries — no query of its own — and
    // the clamp is what keeps a merge with no readable round (`rounds: 0`, which
    // is every merge in this fixture) from subtracting a wave that never
    // happened. The end-to-end reading, on a plan whose merges DID come back,
    // is pinned in test/plansview.test.ts against the labelled fixture.
    for (const row of payload.plans) {
      expect(row.reworkRounds).toBe(row.prs.reduce((a, pr) => a + Math.max(0, pr.rounds - 1), 0));
      expect(row.reworkRounds).toBeGreaterThanOrEqual(0);
    }
    const slated = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    expect(slated.prs.map((pr) => pr.rounds)).toEqual([0, 0]);
    expect(slated.reworkRounds).toBe(0);
  });

  test("a repo with no `repoUrls` entry renders an unlinked number, and says so", () => {
    const row = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    const linked = row.prs.find((p) => p.repo === LINKED_REPO)!;
    const unlinked = row.prs.find((p) => p.repo === UNLINKED_REPO)!;
    expect(linked.url).toBe("https://github.com/RuneLind/claude-usage/pull/41");
    expect(linked.prNumber).toBe(41);
    // The number survives; only the link is missing. A page can still say "#42".
    expect(unlinked.url).toBeNull();
    expect(unlinked.prNumber).toBe(42);
    expect(payload.totals.unlinkedPrs).toBe(1);
    expect(payload.unlinkedRepos).toEqual([UNLINKED_REPO]);
  });

  test("the census covers the MERGE-BEARING legs; cost and span cover all of them", () => {
    // The plan's route budget: `campaignUsage` is the unbounded IN-query, so it
    // is asked only about sessions that merged something — while cost, tokens
    // and the legs themselves come from the full attributed set, because 102
    // corpus sessions merge nothing and are still real legs.
    const row = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    expect(row.censusLegs).toBe(1);
    expect(row.legs.length).toBeGreaterThan(row.censusLegs);
    expect(row.census.map((c) => c.agentType).sort()).toEqual(["opus-finder", "opus-implementer"]);
    // ...and the non-merging legs are still in the money.
    const legsCost = row.legs.reduce((a, l) => a + l.costUSD, 0);
    expect(row.costUSD).toBeCloseTo(legsCost, 10);
    expect(row.costUSD).toBeGreaterThan(row.legs.find((l) => l.sessionId === EXEC)!.costUSD);
  });

  test("the build-vs-rework split rides the row in DOLLARS, and the main loop is the remainder", () => {
    const row = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    // Two `Implement PR n` dispatches on the build side; `Fix round 3 PR 156`
    // ran on an `opus-finder`, which answers `review` before the prose is read.
    expect(row.rework.buildUSD).toBeGreaterThan(0);
    expect(row.rework.reviewUSD).toBeGreaterThan(0);
    expect(row.rework.fixUSD).toBe(0);
    expect(row.rework.reworkUSD).toBeCloseTo(row.rework.reviewUSD + row.rework.fixUSD, 12);
    // WHAT THIS RECONSTRUCTION ACTUALLY GUARDS, since `mainLoopUSD` is defined
    // as the leg totals minus the dispatches and would otherwise close by
    // construction: that the CLAMP never fired on this fixture, and that no
    // leg's spend was folded in twice or dropped. Either failure breaks the
    // identity; neither is visible in the numbers on their own.
    expect(dispatchedUSD(row.rework) + row.rework.mainLoopUSD).toBeCloseTo(row.costUSD, 10);
    expect(row.rework.mainLoopUSD).toBeGreaterThan(0);
    // ...and the load-bearing half, which the plan-level identity CANNOT see: a
    // negative leg hides inside a positive plan, and the clamp is per PLAN. Read
    // the dispatch spend back per session and check every leg's own remainder,
    // so `mainLoopUSD` is the un-clamped sum rather than a clamp result that
    // happens to look like one. (0 of 295 real legs are negative today — the
    // clamp is a contract against two queries disagreeing, not a live correction.)
    for (const p of payload.plans) {
      let unclamped = 0;
      for (const leg of p.legs) {
        const spent = store.planDispatchSpend([leg.sessionId]).reduce((a, d) => a + d.costUSD, 0);
        expect(leg.costUSD - spent).toBeGreaterThanOrEqual(0);
        unclamped += leg.costUSD - spent;
      }
      expect(p.rework.mainLoopUSD).toBeCloseTo(unclamped, 10);
    }
    // EVERY row on the wire carries the same EIGHT-key shape, all non-negative —
    // a plan nothing executed gets a split of zeroes rather than a missing
    // field, so a reader never has to branch on its absence.
    const keys = ["buildUSD", "fixUSD", "mainLoopUSD", "planReviewUSD", "reviewUSD", "reworkUSD", "scoutUSD", "untypedUSD"];
    for (const p of payload.plans) {
      expect(Object.keys(p.rework).sort()).toEqual(keys);
      for (const v of Object.values(p.rework)) expect(v).toBeGreaterThanOrEqual(0);
    }
  });

  test("an unattributed campaign lands in `unplannedCampaigns`; an attributed one does not", () => {
    // THE FOLD'S OWN GATE. The campaign cards moved off `#/pipeline` and onto
    // this payload, and the only way a campaign could lose its surface in that
    // move is a session no plan claims. Both halves are asserted together
    // because they are one partition: a card is on a leg or in this list, never
    // both and never neither.
    // Newest LAST MERGE first, which is the ledger's own order: the orphan
    // merged on the 11th and the factless one on the 10th.
    expect(payload.unplannedCampaigns.map((c) => c.sessionId)).toEqual([
      ORPHAN_CAMPAIGN,
      FACTLESS_CAMPAIGN,
    ]);
    const onLegs = payload.plans.flatMap((p) =>
      p.legs.filter((l) => l.campaign).map((l) => l.sessionId),
    );
    expect(onLegs).toEqual([CAMPAIGN]);
    // The unplanned card is a WHOLE card: the ledger's fields joined to the
    // spend half, including the census, which needed those session ids adding to
    // the `campaignUsage` IN-list — they have no leg to be merge-bearing on.
    const orphan = payload.unplannedCampaigns[0]!;
    expect(orphan.merges).toBe(1);
    expect(orphan.campaignIndex).toBe(3);
    expect(orphan.campaignTotal).toBe(5);
    expect(orphan.census.map((c) => c.agentType)).toEqual(["opus-finder"]);
    expect(orphan.totalTokens).toBeGreaterThan(0);
    // ...and the attributed card really is on the plan the join gave it.
    const leg = payload.plans
      .find((p) => p.slug === CAMPAIGN_SLUG)!
      .legs.find((l) => l.sessionId === CAMPAIGN)!;
    expect(leg.campaign!.merges).toBe(2);
    expect(leg.campaign!.campaignTotal).toBe(4);
  });

  test("an ATTRIBUTED campaign with no usage rows still gets a surface", () => {
    // THE HOLE THE PARTITION HAD. `FACTLESS_CAMPAIGN` is attributed (its title
    // names the plan) and has no `messages` rows, so `buildPlanRows` drops it
    // and there is no leg for its card to hang off. Splitting on "is this
    // session attributed?" therefore put the card on NEITHER surface: not on a
    // leg, not in `unplannedCampaigns`. The split is made on whether a leg
    // actually TOOK the card instead, so the unclaimed one lands here.
    expect(payload.unplannedCampaigns.map((c) => c.sessionId)).toContain(FACTLESS_CAMPAIGN);
    // ...and it really has no leg anywhere, which is what makes it unclaimed.
    const legIds = payload.plans.flatMap((p) => p.legs.map((l) => l.sessionId));
    expect(legIds).not.toContain(FACTLESS_CAMPAIGN);
  });

  test("every ledger campaign is on exactly one surface — the partition, counted", () => {
    // The invariant the fix is really about, asserted against the LEDGER rather
    // than against a list written here: cards on legs plus unplanned cards is
    // every campaign session the ledger found, with no id on both.
    const ledger = buildPipelineLedger(
      store.pipelineLedgerInput(
        new Date(Date.now() - PLANS_MAX_DAYS * 86_400_000).toISOString(),
        {},
      ),
    );
    const onLegs = payload.plans.flatMap((p) =>
      p.legs.flatMap((l) => (l.campaign ? [l.campaign.sessionId] : [])),
    );
    const unplanned = payload.unplannedCampaigns.map((c) => c.sessionId);
    expect(ledger.campaigns.length).toBeGreaterThan(0);
    expect(onLegs.length + unplanned.length).toBe(ledger.campaigns.length);
    expect([...new Set([...onLegs, ...unplanned])].sort()).toEqual(
      ledger.campaigns.map((c) => c.sessionId).sort(),
    );
  });

  test("`?since` drops an unplanned card on its LAST merge, and keeps it whole", () => {
    // The same rule a plan ROW takes: activity in the window keeps it, and what
    // is kept is not sliced. A card's activity is its merges, so the date read
    // is `endedAt` — keying on `startedAt` would hide a campaign that began
    // before the window and merged inside it.
    const after = new Date(Date.parse(ORPHAN_CAMPAIGN_AT) + 60_000).toISOString();
    const before = new Date(Date.parse(ORPHAN_CAMPAIGN_AT) - 60_000).toISOString();
    expect(filterPlansSince(payload, after).unplannedCampaigns).toHaveLength(0);
    const kept = filterPlansSince(payload, before).unplannedCampaigns;
    expect(kept).toHaveLength(1);
    expect(kept[0]).toBe(payload.unplannedCampaigns[0]);
    // `since === null` is the default and must not even copy the list.
    expect(filterPlansSince(payload, null).unplannedCampaigns).toBe(payload.unplannedCampaigns);
  });

  test("NOT ONE PERCENTAGE anywhere in the payload", () => {
    // `PIPELINE_PRECISION_BAR_MET` says the ledger's compliance numbers may not
    // be rendered as percentages. This payload stays compatible with that rule
    // by carrying no ratio at all: a client cannot divide what is not there.
    const offenders: string[] = [];
    const walk = (value: unknown, path: string): void => {
      if (Array.isArray(value)) {
        value.forEach((v, i) => walk(v, `${path}[${i}]`));
        return;
      }
      if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          if (/percent|pct|ratio|share|coverage/i.test(k)) offenders.push(`${path}.${k}`);
          walk(v, `${path}.${k}`);
        }
      }
    };
    walk(JSON.parse(JSON.stringify(payload)), "$");
    expect(offenders).toEqual([]);
  });

  test("`?since` filters PLANS and leaves every per-plan number whole", () => {
    // A fixed window, not one relative to now: the fixture's legs carry fixed
    // dates (see `WINDOW_SINCE`).
    const since = WINDOW_SINCE;
    const windowed = filterPlansSince(payload, since);
    // The ancient plan's only leg ran before the window opens: it drops out, and
    // so does every backlog plan (no activity is not activity).
    expect(windowed.plans.map((p) => p.slug)).not.toContain(ANCIENT_SLUG);
    expect(payload.plans.map((p) => p.slug)).toContain(ANCIENT_SLUG);
    expect(windowed.since).toBe(since);
    expect(windowed.totals.plans).toBe(windowed.plans.length);
    // ...and a plan that IS shown is shown whole — byte for byte the same row.
    const before = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    const after = windowed.plans.find((p) => p.slug === SLATED_SLUG)!;
    expect(after).toBe(before);
  });

  test("`?since` compares INSTANTS, not ISO strings — an expanded year selects nothing", () => {
    // Called with a RAW string, deliberately: `parsePipelineSince` clamps the
    // expanded-year form to `9999-12-31T23:59:59.999Z` before either route
    // reaches this function, so the route path cannot exercise the compare and
    // a test that went through it would pin the parser instead. This function is
    // exported and the parser is not its contract.
    //
    // ISO 8601's expanded-year form starts with a `+`, which sorts BELOW every
    // digit, so a string compare read the largest instant JavaScript can
    // represent as older than every plan in the corpus: the narrowest window
    // there is returned every row, and `preStandardization` flipped to true on a
    // window that starts 273 millennia after the rules were standardized.
    const windowed = filterPlansSince(payload, "+275760-09-13T00:00:00.000Z");
    expect(payload.plans.length).toBeGreaterThan(0);
    expect(windowed.plans).toEqual([]);
    expect(windowed.totals.plans).toBe(0);
    expect(windowed.preStandardization).toBe(false);
  });

  test("the memo is one build: two payloads share their rows", () => {
    // The property the request budget rests on. `payload()` copies the envelope
    // (so `generatedAt` can move) and hands out the SAME row objects, and
    // `filterPlansSince` filters them rather than rebuilding.
    const again = rollup.payload();
    expect(again.plans[0]).toBe(payload.plans[0]);
    expect(again.refreshedAt).toBe(payload.refreshedAt);
    expect(again.refreshMs).toBe(payload.refreshMs);
    expect(typeof payload.refreshMs).toBe("number");
  });

  test("no corpus means no rollup — absence is the off switch, not a stale page", () => {
    const off = new PlanRollupIndex({ muninnUrl: null });
    off.refresh(store, null);
    const empty = off.payload();
    // No `planDir` at all: the feature is off, and the flag says so.
    expect(empty.configured).toBe(false);
    expect(empty.plans).toEqual([]);
    expect(empty.refreshedAt).toBeNull();
    expect(empty.maxDays).toBe(PLANS_MAX_DAYS);
    // A CONFIGURED index whose directory is emptied drops what it had, rather
    // than serving yesterday's plans after the wiki was unmounted.
    const dropped = new PlanRollupIndex({ planDir });
    dropped.refresh(store, index.corpus());
    expect(dropped.payload().plans.length).toBe(8);
    dropped.refresh(store, null);
    expect(dropped.payload().plans).toEqual([]);
    // ...and it still says CONFIGURED, which is the honest report of a plans
    // directory that has been emptied, renamed or unmounted: the operator sees
    // "configured, nothing there" rather than "feature off".
    expect(dropped.payload().configured).toBe(true);
    expect(dropped.payload().refreshedAt).toBeNull();
  });
});

describe("the operator's to-do list, the census fold and the configured flag", () => {
  // Its own store: these rows change the slated plan's merge and leg counts,
  // and the describe above pins those.
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-plan-rollup-2-"));
  let store: SqliteStore;
  let index: LivePlanIndex;
  let payload: PlansPayload;

  beforeAll(() => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    seedPlanMerges(store);
    seedNumberlessMerge(store);
    seedCensusFoldLegs(store);
    const planDir = writePlanDir(dir);
    index = new LivePlanIndex({ planDir, muninnUrl: null });
    index.refresh(store);
    const rollup = new PlanRollupIndex({
      planDir,
      repoUrls: { [LINKED_REPO]: "RuneLind/claude-usage" },
    });
    rollup.refresh(store, index.corpus());
    payload = rollup.payload();
  });

  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a NUMBERLESS merge is not an unlinked repo — the to-do list stays finishable", () => {
    // `planPrUrl` returns null for BOTH "no `repoUrls` entry" and "this merge
    // carries no PR number", and the to-do list conflated them: one bare
    // `gh pr merge` in a fully configured repo kept that repo on the operator's
    // list forever, with nothing they could add to clear it.
    const row = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    const bare = row.prs.find((pr) => pr.prNumber === null)!;
    expect(bare.repo).toBe(LINKED_REPO);
    expect(bare.url).toBeNull();
    // The repo IS configured, so it is NOT on the list...
    expect(payload.unlinkedRepos).toEqual([UNLINKED_REPO]);
    // ...and only the merge nothing could link because of CONFIG is counted.
    expect(payload.totals.unlinkedPrs).toBe(1);
    // The information is not lost, it is just a different fact.
    expect(payload.totals.numberlessMerges).toBe(1);
  });

  test("the folded census keeps `models` most-tokens-first across legs", () => {
    // `CampaignCensusRow.models` is documented "most tokens first"
    // (`src/store.ts`). The fold appended each leg's missing models in LEG
    // order, so a 200-token model from an earlier leg outranked a 2M-token one
    // from a later leg on the row a page would print.
    const row = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    const impl = row.census.find((c) => c.agentType === "opus-implementer")!;
    expect(impl.models.slice(0, 2)).toEqual([CENSUS_BIG_MODEL, CENSUS_SMALL_MODEL]);
    expect(impl.modelTokens[CENSUS_BIG_MODEL]).toBeGreaterThan(
      impl.modelTokens[CENSUS_SMALL_MODEL]!,
    );
  });

  test("`configured` is the INDEX's flag, not a constant the builder writes", () => {
    // A `PlanRollupIndex` with no `planDir` that is nevertheless handed a corpus
    // reported `configured: true` — `buildPlansRollup` hardcoded it — so the
    // one payload field that says "this host has a plans directory" was a lie
    // whenever the two were configured apart.
    const unconfigured = new PlanRollupIndex({ muninnUrl: null });
    unconfigured.refresh(store, index.corpus());
    expect(unconfigured.payload().plans.length).toBeGreaterThan(0);
    expect(unconfigured.payload().configured).toBe(false);
  });
});

describe("a refresh that THROWS, and the two queries it should not repeat", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-plan-rollup-3-"));
  let store: SqliteStore;
  let index: LivePlanIndex;
  let planDir = "";

  beforeAll(() => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    seedPlanMerges(store);
    planDir = writePlanDir(dir);
    index = new LivePlanIndex({ planDir, muninnUrl: null });
    index.refresh(store);
  });

  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The real store, with two methods counted and one made slow or broken. */
  const spyStore = (
    over: Partial<PlanRollupStore> = {},
  ): PlanRollupStore & { titleCalls: number; spendCalls: number } => {
    const spy = {
      titleCalls: 0,
      spendCalls: 0,
      pipelineLedgerInput: (...a: Parameters<SqliteStore["pipelineLedgerInput"]>) =>
        store.pipelineLedgerInput(...a),
      sessionNames: (ids: readonly string[]) => {
        spy.titleCalls++;
        return store.sessionNames(ids);
      },
      planSessionAggregates: (ids: string[]) => store.planSessionAggregates(ids),
      planDispatchSpend: (ids: string[]) => {
        spy.spendCalls++;
        return store.planDispatchSpend(ids);
      },
      planVerdictTimes: (ids: string[]) => store.planVerdictTimes(ids),
      campaignUsage: (ids: string[]) => store.campaignUsage(ids),
      ...over,
    };
    // A CAST AND NOT AN ANNOTATION, which is why the guard below has to exist:
    // when `PlanRollupStore` swapped `planDispatches` for `planDispatchSpend`,
    // this literal kept the old key and `tsc` said nothing — the whole suite
    // failed at RUNTIME with "planDispatchSpend is not a function".
    return spy as PlanRollupStore & { titleCalls: number; spendCalls: number };
  };

  test("a failed refresh SAYS SO instead of advertising the last success", () => {
    // Swallowing the throw is right — taking the ingest loop down over a stale
    // rollup is the larger wrong — but the index then kept reporting the last
    // successful `refreshedAt`/`lastDurationMs`, and the tick log is deduped on
    // the counts, so a rollup failing every single tick printed NOTHING. The
    // only evidence was one stderr line an hour of ticks ago.
    const rollup = new PlanRollupIndex({ planDir });
    rollup.refresh(store, index.corpus());
    const good = rollup.payload();
    expect(rollup.lastError).toBeNull();
    expect(good.refreshError).toBeNull();

    rollup.refresh(
      spyStore({
        campaignUsage: () => {
          throw new Error("database disk image is malformed");
        },
      }),
      index.corpus(),
    );
    expect(rollup.lastError).toContain("database disk image is malformed");
    // The duration is the honest one: there is no last duration, because the
    // last refresh did not finish.
    expect(rollup.lastDurationMs).toBeNull();
    const stale = rollup.payload();
    expect(stale.refreshError).toContain("database disk image is malformed");
    // The rows are still served — a stale page beats a blank one — but nothing
    // in the payload claims they are fresh.
    expect(stale.plans.length).toBe(good.plans.length);
    expect(stale.refreshMs).toBeNull();

    // ...and a refresh that works again clears it.
    rollup.refresh(store, index.corpus());
    expect(rollup.lastError).toBeNull();
    expect(rollup.payload().refreshError).toBeNull();
  });

  test("`sessionNames` is asked ONCE per refresh, and `refreshedAt` is stamped when the build ENDS", () => {
    const spy = spyStore({
      // 40 ms of build, so "stamped at the start" and "stamped at the end" are
      // distinguishable instants rather than the same millisecond.
      planSessionAggregates: (ids: string[]) => {
        const until = Date.now() + 40;
        while (Date.now() < until) {
          /* the build is synchronous; so is this */
        }
        return store.planSessionAggregates(ids);
      },
    });
    const rollup = new PlanRollupIndex({ planDir });
    const startedMs = Date.now();
    rollup.refresh(spy, index.corpus());
    const payload = rollup.payload();
    // Two calls over overlapping id sets is one query too many: the second is a
    // superset of the first.
    expect(spy.titleCalls).toBe(1);
    expect(rollup.lastDurationMs).toBeGreaterThanOrEqual(40);
    // `refreshedAt` says when the rollup was rebuilt. Stamped at the START it
    // is off by the build's own duration — the one number it is measured with.
    expect(Date.parse(payload.refreshedAt!) - startedMs).toBeGreaterThanOrEqual(35);
  });

  test("ONE dispatch read per refresh, and the round reading never re-asks the live path's query", () => {
    // The fold's whole point: the labels and the money come off the SAME rows.
    // A second `planDispatches` beside `planDispatchSpend` measured a second
    // full scan of `messages ⋈ agent_links` over every attributed session — the
    // shape this PR replaced. `planDispatches` is not on `PlanRollupStore` at
    // all, so a store that only has the wide one still builds a whole payload.
    const spy = spyStore();
    const rollup = new PlanRollupIndex({ planDir });
    rollup.refresh(spy, index.corpus());
    expect(spy.spendCalls).toBe(1);
    expect(rollup.payload().plans.length).toBeGreaterThan(0);
    expect("planDispatches" in spy).toBe(false);
  });

  test("the folded `models` breaks a token tie by NAME", () => {
    // The store's own tiebreak is unreachable through its public API (SQLite's
    // GROUP BY scan already yields models name-ordered), so THIS is the layer
    // where a tie is real: the fold's accumulator keys are in leg-encounter
    // order, and the zeta model arrives a whole leg before the alpha one.
    // Deleting the name tiebreak from the fold's re-sort must turn this red.
    const tied = (sid: string, model: string): [string, CampaignUsage] => [
      sid,
      {
        totals: emptyTotals(),
        census: [
          {
            agentType: "opus-implementer",
            dispatches: 1,
            models: [model],
            modelTokens: { [model]: 500 },
            totalTokens: 500,
            costUSD: 1,
          },
        ],
      },
    ];
    const rollup = new PlanRollupIndex({ planDir });
    rollup.refresh(
      spyStore({
        // PRIOR is the earlier leg of `SLATED_SLUG`, EXEC the later — so the
        // zeta model enters the accumulator a whole leg before the alpha one.
        campaignUsage: () =>
          new Map([tied(PRIOR, "claude-zeta-9"), tied(EXEC, "claude-alpha-9")]),
      }),
      index.corpus(),
    );
    const row = rollup.payload().plans.find((p) => p.slug === SLATED_SLUG)!;
    const impl = row.census.find((c) => c.agentType === "opus-implementer")!;
    expect(impl.modelTokens["claude-zeta-9"]).toBe(impl.modelTokens["claude-alpha-9"]!);
    expect(impl.models).toEqual(["claude-alpha-9", "claude-zeta-9"]);
  });

  test("a model literally named `constructor` folds as a NUMBER, not a prototype member", () => {
    // `modelTokens` keys are transcript-derived model names. On a
    // prototype-inheriting accumulator, `prev.modelTokens["constructor"] ?? 0`
    // reads Object's constructor function and the sum concatenates into a
    // string, silently mis-ranking the model. The fold's `Object.create(null)`
    // accumulator is the fix; reverting it must turn this red. "constructor"
    // must first appear in the LATER leg — as an own key from leg 1 even the
    // broken copy reads a number, and nothing fails.
    const leg = (sid: string, model: string, tokens: number): [string, CampaignUsage] => [
      sid,
      {
        totals: emptyTotals(),
        census: [
          {
            agentType: "opus-implementer",
            dispatches: 1,
            models: [model],
            modelTokens: { [model]: tokens },
            totalTokens: tokens,
            costUSD: 1,
          },
        ],
      },
    ];
    const rollup = new PlanRollupIndex({ planDir });
    rollup.refresh(
      spyStore({
        campaignUsage: () =>
          new Map([leg(PRIOR, "claude-normal-1", 500), leg(EXEC, "constructor", 2_000_000)]),
      }),
      index.corpus(),
    );
    const row = rollup.payload().plans.find((p) => p.slug === SLATED_SLUG)!;
    const impl = row.census.find((c) => c.agentType === "opus-implementer")!;
    expect(typeof impl.modelTokens["constructor"]).toBe("number");
    expect(impl.modelTokens["constructor"]).toBe(2_000_000);
    expect(impl.models).toEqual(["constructor", "claude-normal-1"]);
  });
});

describe("verdict-missing reviews ride the rollup beside the findings (ruling E3)", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-plan-rollup-vm-"));
  let store: SqliteStore;
  let payload: PlansPayload;

  beforeAll(() => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    seedPlanMerges(store);
    // Two reviews of #41 (09:45): one counted, one with no closing line.
    for (const [agentId, findingsCount] of [
      ["vm-counted", 2],
      ["vm-missing", null],
    ] as const) {
      store.upsertReviewRun({
        agentId,
        host: "mini",
        sessionId: EXEC,
        timestamp: "2026-08-14T09:40:00.000Z",
        findingsCount,
        empirical: true,
        verdictQuote: findingsCount === null ? "Looks fine overall." : `Verdict: ${findingsCount} findings`,
        source: "text",
        markersVersion: 5,
      });
    }
    const planDir = writePlanDir(dir);
    const index = new LivePlanIndex({ planDir, muninnUrl: "http://muninn.test:3010" });
    const rollup = new PlanRollupIndex({ planDir, muninnUrl: "http://muninn.test:3010" });
    index.refresh(store);
    rollup.refresh(store, index.corpus());
    payload = rollup.payload();
  });

  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("the PR, its plan row and the totals each carry the verdict-missing count", () => {
    const row = payload.plans.find((p) => p.slug === SLATED_SLUG)!;
    const pr41 = row.prs.find((p) => p.prNumber === 41)!;
    expect(pr41.findings).toBe(2);
    expect(pr41.verdictMissing).toBe(1);
    expect(row.verdictMissing).toBe(1);
    expect(payload.totals.verdictMissing).toBe(1);
  });
});

describe("a renamed leg: the label is the display name, the join stays on the prompt title", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-plan-rollup-names-"));
  const MERGER = "renamed-merger-0001";
  let store: SqliteStore;

  beforeAll(() => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    seedPlanMerges(store);
    // LATE is attributed by its prompt TITLE alone (two path references).
    titleTheLateSession(store);
    // A name that names ANOTHER plan: a join that read display names would
    // move the leg there.
    store.upsertCustomTitle(LATE, `/fable-orchestrate plans/${READER_SLUG}.mdx`);
    store.upsertCustomTitle(EXEC, "exec-leg-name");
    // A merge session with NO path references: the rollup's own extension
    // attributes it by title alone (`readPlansRollupInput`'s `missing`).
    for (const [messageId, timestamp] of [
      ["rm-a", "2026-08-14T10:50:00.000Z"],
      ["rm-b", "2026-08-14T11:10:00.000Z"],
    ] as const) {
      store.upsert({
        dedupKey: `${messageId} r`,
        requestId: "r",
        messageId,
        timestamp,
        model: "claude-opus-4-8",
        project: "/Users/rune/source/private/claude-usage",
        sessionId: MERGER,
        sourceFile: "/nowhere.jsonl",
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
      });
    }
    store.upsertSessionMeta({
      sessionId: MERGER,
      title: `/fable-orchestrate plans/${SLATED_SLUG}.mdx — merge PR 3`,
      createdAt: "2026-08-14T10:50:00.000Z",
    });
    store.upsertCustomTitle(MERGER, `/fable-orchestrate plans/${READER_SLUG}.mdx`);
    for (const kind of ["merge-cmd", "merge-ok"] as const) {
      store.upsertPipelineEvent({
        sessionId: MERGER,
        uuid: `tu-77-${kind}`,
        toolUseId: "tu-77",
        seq: 0,
        timestamp: "2026-08-14T11:00:00.000Z",
        project: LINKED_REPO,
        kind,
        prNumber: kind === "merge-cmd" ? 77 : null,
        repo: LINKED_REPO,
        quote: "gh pr merge 77 --squash",
        markersVersion: 5,
      });
    }
  });

  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("leg titles are display names and LATE stays on its prompt title's plan", () => {
    const planDir = writePlanDir(dir);
    const index = new LivePlanIndex({ planDir, muninnUrl: null });
    index.refresh(store);
    const rollup = new PlanRollupIndex({ planDir, muninnUrl: null });
    rollup.refresh(store, index.corpus());
    const plans = rollup.payload().plans;
    const slated = plans.find((p) => p.slug === SLATED_SLUG)!;
    const legOf = (id: string) => slated.legs.find((l) => l.sessionId === id);
    expect(legOf(LATE)?.title).toBe(`/fable-orchestrate plans/${READER_SLUG}.mdx`);
    expect(legOf(EXEC)?.title).toBe("exec-leg-name");
    expect(legOf(MERGER)?.title).toBe(`/fable-orchestrate plans/${READER_SLUG}.mdx`);
    const reader = plans.find((p) => p.slug === READER_SLUG)!;
    expect(reader.legs.some((l) => l.sessionId === LATE || l.sessionId === MERGER)).toBe(false);
  });
});
