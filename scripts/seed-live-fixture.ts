// Drive a throwaway dashboard's live panel through its REAL ingresses, so a
// layout can be checked against rows the production renderer actually built.
//
// Not committed as a test: it is a hand tool for looking at the page (the
// stylesheet has no compiler — see test/stylesheet.test.ts). Point it at a
// scratch server, never at :8787, which has real senders.
//
//   bun run scripts/seed-live-fixture.ts [--base http://127.0.0.1:8788] [--host mini]
//
// It REFUSES anything but a loopback host on a port other than 8787 — see the
// guard below, which is a check and not a comment.
//
// It posts the rows the live corpus rarely has when you want them: a session
// blocked on a permission prompt with a long project name and a long title, one
// working normally, and one whose title is long enough to test the wrap.
//
// IT CANNOT SEED SUBAGENTS. The live panel reads a session's agents from the
// DB (`store.liveSessionAgents`), not from any ingress, so a heartbeat cannot
// fan a row out however it is shaped.
//
// AND IT CANNOT SEED A SENTENCE (live-row v3 PR 4). `.live-say` is fed by
// `said`, which the server takes from the `message_text` table for a session's
// own loop and from a tail read of `agent-<id>.jsonl` for a subagent — neither
// of which any ingress this script posts to can write. A seeded row therefore
// renders with `said: null` at every width, which is a perfectly valid panel
// and NOT the one the uniform sentence line changed. Do not read "no sentences
// appeared" here as a regression.
//
// FOR EITHER OF THOSE, drive `/api/live` from the browser instead:
// `bun run scripts/measure-live-row.ts --dump-fixture /tmp/live.json` writes
// the geometry harness's own corpus — fanned-out sessions, sentences on all
// three actor kinds, a 240-char cap-length one — in the exact wire shape, and a
// `fetch` wrapper over that response is enough, since `renderLivePanel` builds
// the tree from whatever it is handed. That also makes the picture and the
// harness's numbers describe the same panel.
//
// The empty export makes this a MODULE, which is what makes the top-level
// awaits below legal to `tsc` (TS1375). Bun runs it either way; the pinned
// typecheck in `make test` is the one that cares.
export {};

// The `--base URL` / `--base=URL` rule, from the one place it is written: a
// local copy of it here silently ignored the `=` form and posted the fixture at
// the default port. See `optionalArg` in scripts/argv.ts.
import { optionalArg } from "./argv";

const base = optionalArg("--base") ?? "http://127.0.0.1:8788";

// THE PORT GUARD, and it is a check rather than the comment it used to be.
// `/api/attention` lands on the `applyDerived` path that can fire
// `notifyCommand`, so one mistyped port does not merely add two fake rows to
// the real dashboard — it can push a real phone notification about a session
// that does not exist. The refusal is on the DEFAULT dashboard port and on any
// non-loopback host, because those are the two ways to hit something real.
{
  const u = new URL(base);
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(u.hostname);
  if (!loopback || u.port === "8787" || u.port === "") {
    console.error(
      `refusing to seed ${base}: this posts fake sessions and a fake ` +
        `needs-attention (which can fire a notification). Point it at a ` +
        `scratch server on loopback and a port other than 8787.`,
    );
    process.exit(1);
  }
}

// The host label the rows land under. Not hardcoded: run on the Mac Pro, "mini"
// would file the fixture under the wrong machine's group.
const host = optionalArg("--host") ?? "mini";

// Session ids must be real uuids — `parseHeartbeat` drops anything else, so a
// short group is a silent no-op rather than an error. Padded rather than
// interpolated into a fixed run of zeros, which produced a 9-character first
// group at n >= 10 (the `.replace` that used to sit here was the identity
// function for every input, so it never caught it).
const uuid = (n: number) =>
  `${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function post(path: string, body: unknown): Promise<unknown> {
  const r = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const now = new Date().toISOString();

// A working session with a short project and a normal title.
const busy = {
  host,
  sessionId: uuid(1),
  cwd: "/Users/rune/source/private/claude-usage",
  model: "Opus 5 (1M context)",
  contextPct: 83,
  contextTokens: 830_000,
  sessionCostUSD: 8.64,
  sessionDurationMs: 20 * 60_000,
  sessionName: "Improve the live view on iPhone 15",
  zmxSession: "claude-usage",
  capturedAt: now,
};

// The row this layout exists for: a long project name, a long title, and a
// permission prompt whose text is the whole point of looking at a phone.
const blocked = {
  host,
  sessionId: uuid(2),
  cwd: "/Users/rune/source/acme/meadow-contribution-beregning",
  model: "Opus 5",
  contextPct: 41,
  contextTokens: 410_000,
  sessionCostUSD: 12.07,
  sessionDurationMs: 96 * 60_000,
  sessionName:
    "Debug the cross-repo E2E failure in billing-component after the CDM 4.4 bump",
  zmxSession: "meadow-tab",
  capturedAt: now,
};

console.log("heartbeat busy   ", await post("/api/heartbeat", busy));
console.log("heartbeat blocked", await post("/api/heartbeat", blocked));
console.log(
  "attention        ",
  await post("/api/attention", {
    host,
    sessionId: blocked.sessionId,
    message: "Claude needs your permission to use Bash (rm -rf node_modules)",
    capturedAt: now,
  }),
);

const live = (await (await fetch(base + "/api/live")).json()) as {
  hosts?: { sessions?: unknown[] }[];
};
console.log(
  "live rows now    ",
  JSON.stringify((live.hosts ?? []).map((h) => (h.sessions ?? []).length)),
);
