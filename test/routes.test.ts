// The bucket ladder, which until now was untested at every layer: an unexported
// function whose rungs nothing asserted, feeding TWO charts that must share a
// grid (`/api/recent-series` and `/api/concurrency`). Moving the ≤7d rung from
// 3h to 1h — a one-token change — was invisible to the whole suite.
import { describe, expect, test } from "bun:test";
import { seriesBucketMinutes } from "../src/routes";

describe("seriesBucketMinutes: the shared bucket ladder", () => {
  test("each rung, at its own boundary", () => {
    expect(seriesBucketMinutes(60)).toBe(2); // ≤1h
    expect(seriesBucketMinutes(180)).toBe(5); // ≤3h
    expect(seriesBucketMinutes(360)).toBe(10); // ≤6h
    expect(seriesBucketMinutes(720)).toBe(15); // ≤12h
    expect(seriesBucketMinutes(1440)).toBe(30); // ≤24h
    expect(seriesBucketMinutes(10080)).toBe(60); // ≤7d — hourly since PR 1
    expect(seriesBucketMinutes(259_200)).toBe(1440); // ≤6m
    expect(seriesBucketMinutes(525_600)).toBe(10080); // 1y
  });

  test("the ≤7d rung is hourly across its whole span, and its neighbours hold", () => {
    // Either side of the 24h boundary the rung opens on…
    expect(seriesBucketMinutes(1441)).toBe(60);
    expect(seriesBucketMinutes(4320)).toBe(60); // a 3-day window
    expect(seriesBucketMinutes(10079)).toBe(60);
    // …and either side of the 7-day boundary it closes on.
    expect(seriesBucketMinutes(10081)).toBe(1440);
  });

  // The 169 columns this rung produces are pinned where they are PRODUCED —
  // against the real store in `store.test.ts` and against both routes in
  // `server.test.ts`. Restating them here as arithmetic on the rung would assert
  // that 10080/60 + 1 is 169, which is true of the constants and not of the grid.
});
