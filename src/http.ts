// The HTTP primitives every route in this server is built out of: the JSON
// response envelope, the bounded-ingress preamble the three live POST endpoints
// share, and the query-param clamp.
//
// Its own module because BOTH `server.ts` (which owns the wiring) and
// `routes.ts` (which owns the handlers) need them, and `server.ts` imports
// `routes.ts` — so a shared helper living in either one would be an import
// cycle. Nothing here knows about the store, the transcripts or the rate
// limits; it is the layer under all three.

/**
 * Read and throw away at most `max` bytes of a request body, then give up.
 *
 * Used when rejecting a request on its headers alone: HTTP keep-alive requires
 * the body be consumed before the connection can carry another request, and an
 * un-drained rejection makes the FOLLOWING request on that connection fail in a
 * way that looks like the following request's fault. The bound is what keeps
 * this from being a way to make the server read arbitrary data on demand.
 * Best-effort: any error just means the connection is unusable, which is fine.
 *
 * The bound is on BYTES AND TIME. A byte budget alone is no protection against a
 * client that declares a length and then sends nothing: `reader.read()` parks
 * forever, the handler never answers, and the rejection the client had already
 * earned never arrives. So the drain is raced against a short deadline, and
 * `drained: false` tells the caller the connection still has unread bytes on it
 * and must be closed rather than kept alive.
 */
const DRAIN_TIMEOUT_MS = 250;

/** Exported for the bound test — a stalled sender is not reproducible over a
 * real `fetch`, whose client holds the response back until it has finished
 * sending its own body. */
export async function drainAtMost(
  req: Request,
  max: number,
): Promise<{ drained: boolean }> {
  const body = req.body;
  if (!body) return { drained: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reader = body.getReader();
  const pump = (async () => {
    let seen = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      seen += value?.byteLength ?? 0;
      if (seen > max) return false;
    }
  })();
  try {
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS);
    });
    return { drained: await Promise.race([pump, deadline]) };
  } catch {
    // Already consumed, aborted, or closed — nothing left to drain.
    return { drained: false };
  } finally {
    clearTimeout(timer);
    // Unblocks a parked `read()` and releases the body either way; harmless when
    // the pump already finished.
    void reader.cancel().catch(() => {});
    void pump.catch(() => {});
  }
}

/**
 * The ingress preamble all three live POST endpoints share: enforce the size cap
 * on `Content-Length` BEFORE reading a byte, drain a bounded prefix of a refused
 * body, and decode JSON — or hand back the exact `Response` to return.
 *
 * One helper rather than three copies because every line of it is a decision
 * that was made once and must not drift per endpoint:
 *
 *   * SIZE is checked on the declared length, because `await req.json()` has to
 *     buffer the whole body to discover it was too big. An ABSENT length is
 *     refused too — chunked encoding is the hole that would slip past the cap.
 *   * A refused body is DRAINED, bounded by the same cap and raced against a
 *     deadline: bytes left queued on a keep-alive connection get parsed as the
 *     start of the NEXT request on it, so a rejected beat would turn into a
 *     bogus error for the good one behind it. `connection: close` is the
 *     fallback when the drain did not finish.
 *   * MALFORMED JSON is a 400 and nothing else. The PR 0 probe found torn
 *     writes in the wild (a status-line render killed mid-`jq`), so this is
 *     routine, not an attack, and must never cost a 500 or a stack trace.
 */
export async function readBoundedJson(
  req: Request,
  max: number,
): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const len = Number(req.headers.get("content-length"));
  if (!Number.isFinite(len) || len <= 0 || len > max) {
    const { drained } = await drainAtMost(req, max);
    const res =
      !Number.isFinite(len) || len <= 0
        ? json({ error: "content-length is required" }, 411)
        : json({ error: `body must be <= ${max} bytes` }, 413);
    if (!drained) res.headers.set("connection", "close");
    return { ok: false, res };
  }
  try {
    return { ok: true, value: JSON.parse(await req.text()) };
  } catch {
    return { ok: false, res: json({ error: "body must be JSON" }, 400) };
  }
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/**
 * Parse an EXPLICIT integer query param — digits only, at least `min`, and
 * inside the safe-integer range — or null for anything else.
 *
 * The counterpart to `clampInt` below, and deliberately not the same shape:
 * that one is a lenient default-and-clamp for the window toggles, this one is
 * for params where a wrong value must be a 400 rather than a silent answer
 * about something else. Matched on the RAW STRING because `Number` alone reads
 * `0x10` as 16, `1e3` as 1000, `+5` and `" 5 "` as 5 and `-0` as 0 — every one
 * of which would be some other step, or some other grid, than the client asked
 * for. `Number.isSafeInteger` then catches the long digit string that parses to
 * a float: `Number("9".repeat(307))` is ~1e307, and a bucket that size
 * overflowed into an `Invalid Date` and a 500 before this helper existed.
 */
export function positiveIntParam(raw: string, min = 0): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min ? n : null;
}

/** Parse a query param to an int, falling back to `def`, clamped to [min, max]. */
export function clampInt(raw: string | null, def: number, min: number, max: number): number {
  if (raw === null || raw.trim() === "") return def; // Number(null/""/" ") is 0/NaN
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}
