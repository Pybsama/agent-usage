/**
 * The plan rollup's per-session memo (review 5, P4c).
 *
 * `planSessionAggregates`, `planDispatchSpend` and `campaignUsage` are each a
 * per-session `GROUP BY` over `messages`, the last two joined to `agent_types`
 * and `AGENT_LINK_LATEST`. Profiled 2026-11-24 they were 1,334 of the rollup's
 * 1,766 ms, while almost none of the 731 sessions they read had changed since
 * the last tick. This memo keeps each session's answer and recomputes only the
 * sessions something has written to since.
 *
 * WHAT INVALIDATES A SESSION:
 *
 *   * a changing `messages` upsert, which marks the row's new AND old
 *     `session_id` — the upsert rewrites tokens, model, project, host, agent_id
 *     and session_id in place, so neither a rowid nor an insert watermark sees it;
 *   * a changing `agent_links`/`agent_types` upsert, which marks the agent, and
 *     the agent is traced to the memoized sessions holding its rows through a
 *     reverse index filled with each session (`sessionAgentIds`);
 *   * ANY commit by another connection (`PRAGMA data_version` moved): the whole
 *     memo is dropped. The ingest CLI, the backfill scripts and a second serve
 *     write the same file, and say nothing about which sessions they touched.
 *
 * The data_version check runs at the start of every read AND again after the
 * query for the missing sessions: a foreign commit landing between the two
 * would otherwise hand back cached pre-commit sessions beside post-commit fresh
 * ones. When it moved, the memo is dropped and the whole id set re-read, at
 * most once, and the next read then starts cold. The accepted re-read is what
 * the unmemoized method would have returned: for `planSessionAggregates` and
 * `planDispatchSpend` one query, so one snapshot; `campaignUsage` runs two
 * autocommit statements (totals and census, then `dispatchRows`), so a commit
 * between them mixes two snapshots — exactly as the memo-off path does.
 * Note what moves `data_version`: any commit by another connection, and also
 * merely OPENING a `SqliteStore` on the file (its open runs pragmas and the
 * migration checks) and its `close()` (a TRUNCATE checkpoint) — so a read-only
 * CLI verb in another process costs one cold rebuild too.
 *
 * Results are the unmemoized methods' answers for the same ids, in the same
 * order (maps by session id ascending, which is SQLite's group order; the
 * dispatch array re-sorted with `compareDispatchSpend`). Cached objects are
 * handed out by reference, as the rollup never mutates its input.
 */
import {
  compareDispatchSpend,
  type CampaignUsage,
  type PlanDispatchSpendRow,
  type PlanSessionAggregate,
  type SessionDirtSink,
  type SqliteStore,
} from "./store";

/** The store surface the memo reads and listens to. */
export type SessionMemoStore = Pick<
  SqliteStore,
  | "planSessionAggregates"
  | "planDispatchSpend"
  | "campaignUsage"
  | "sessionAgentIds"
  | "subscribeSessionDirt"
  | "dataVersion"
>;

/** A memoized session nobody asked about for this many reads is dropped. */
const IDLE_READS = 64;

export class SessionAggregateMemo {
  private readonly sink: SessionDirtSink;
  private readonly unsubscribe: () => void;
  private dataVersion: number | null = null;
  private readonly aggregates = new Map<string, PlanSessionAggregate | null>();
  private readonly spend = new Map<string, PlanDispatchSpendRow[]>();
  private readonly usage = new Map<string, CampaignUsage | null>();
  /** Reverse index: agent -> memoized sessions holding its Claude rows. */
  private readonly sessionsByAgent = new Map<string, Set<string>>();
  private readonly agentsBySession = new Map<string, string[]>();
  private readonly lastRead = new Map<string, number>();
  private reads = 0;
  /** Sessions recomputed by the last read call — for tests and the profile. */
  lastMisses = 0;

  constructor(private readonly store: SessionMemoStore) {
    ({ sink: this.sink, unsubscribe: this.unsubscribe } = store.subscribeSessionDirt());
  }

  /** Stop listening to the store; the memo must not be read afterwards. */
  dispose(): void {
    this.unsubscribe();
    this.clear();
  }

  /** Drop everything — the out-of-process path, and a test's control arm. */
  clear(): void {
    this.aggregates.clear();
    this.spend.clear();
    this.usage.clear();
    this.sessionsByAgent.clear();
    this.agentsBySession.clear();
    this.lastRead.clear();
  }

  planSessionAggregates(sessionIds: string[]): Map<string, PlanSessionAggregate> {
    const ids = this.fill(sessionIds, this.aggregates, (missing) => {
      const fresh = this.store.planSessionAggregates(missing);
      for (const s of missing) this.aggregates.set(s, fresh.get(s) ?? null);
    });
    const out = new Map<string, PlanSessionAggregate>();
    for (const s of ids) {
      const a = this.aggregates.get(s);
      if (a) out.set(s, a);
    }
    return out;
  }

  planDispatchSpend(sessionIds: string[]): PlanDispatchSpendRow[] {
    const ids = this.fill(sessionIds, this.spend, (missing) => {
      this.indexAgents(missing);
      const bySession = new Map<string, PlanDispatchSpendRow[]>();
      for (const r of this.store.planDispatchSpend(missing)) {
        const list = bySession.get(r.sessionId) ?? [];
        list.push(r);
        bySession.set(r.sessionId, list);
      }
      for (const s of missing) this.spend.set(s, bySession.get(s) ?? []);
    });
    const out: PlanDispatchSpendRow[] = [];
    for (const s of ids) out.push(...this.spend.get(s)!);
    return out.sort(compareDispatchSpend);
  }

  campaignUsage(sessionIds: string[]): Map<string, CampaignUsage> {
    const ids = this.fill(sessionIds, this.usage, (missing) => {
      this.indexAgents(missing);
      const fresh = this.store.campaignUsage(missing);
      for (const s of missing) this.usage.set(s, fresh.get(s) ?? null);
    });
    const out = new Map<string, CampaignUsage>();
    for (const s of ids) {
      const u = this.usage.get(s);
      if (u) out.set(s, u);
    }
    return out;
  }

  /**
   * `begin`, then load the ids `cache` lacks. If another connection committed
   * while they loaded, the cached rest is from an older snapshot: drop it all
   * and load every id again, once (see the header).
   */
  private fill(sessionIds: string[], cache: Map<string, unknown>, load: (missing: string[]) => void): string[] {
    const ids = this.begin(sessionIds);
    for (let retried = false; ; retried = true) {
      const missing = ids.filter((s) => !cache.has(s));
      this.lastMisses = missing.length;
      if (!missing.length) return ids;
      load(missing);
      const dv = this.store.dataVersion();
      if (dv === this.dataVersion || retried) return ids;
      this.clear();
      this.dataVersion = dv;
      for (const s of ids) this.lastRead.set(s, this.reads);
    }
  }

  /**
   * Apply everything written since the last read, and return the request's ids
   * deduplicated in ascending order (the unmemoized queries' group order).
   */
  private begin(sessionIds: string[]): string[] {
    this.reads++;
    const dv = this.store.dataVersion();
    if (dv !== this.dataVersion) {
      this.clear();
      this.dataVersion = dv;
    }
    // Agents first: dropping a session also drops its index entries.
    const dirty = new Set(this.sink.sessions);
    for (const a of this.sink.agents) {
      for (const s of this.sessionsByAgent.get(a) ?? []) dirty.add(s);
    }
    this.sink.sessions.clear();
    this.sink.agents.clear();
    for (const s of dirty) this.drop(s);

    const ids = [...new Set(sessionIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const s of ids) this.lastRead.set(s, this.reads);
    if (this.reads % IDLE_READS === 0) {
      for (const [s, at] of this.lastRead) if (this.reads - at >= IDLE_READS) this.drop(s);
    }
    return ids;
  }

  private drop(sessionId: string): void {
    this.aggregates.delete(sessionId);
    this.spend.delete(sessionId);
    this.usage.delete(sessionId);
    this.lastRead.delete(sessionId);
    for (const a of this.agentsBySession.get(sessionId) ?? []) {
      const set = this.sessionsByAgent.get(a);
      if (!set) continue;
      set.delete(sessionId);
      if (!set.size) this.sessionsByAgent.delete(a);
    }
    this.agentsBySession.delete(sessionId);
  }

  /** Fill the reverse index for the sessions that do not have it yet. */
  private indexAgents(sessionIds: string[]): void {
    const need = sessionIds.filter((s) => !this.agentsBySession.has(s));
    if (!need.length) return;
    const found = this.store.sessionAgentIds(need);
    for (const s of need) {
      const agents = found.get(s) ?? [];
      this.agentsBySession.set(s, agents);
      for (const a of agents) {
        let set = this.sessionsByAgent.get(a);
        if (!set) this.sessionsByAgent.set(a, (set = new Set()));
        set.add(s);
      }
    }
  }
}
