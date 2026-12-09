// The draggable column split: the clamp, the stored value, and what the row
// looks like with and without a divider.
//
// The drag itself is a pointer gesture, driven for real in headless Chrome over
// CDP (see the PR) rather than simulated here — happy-dom has no pointer capture
// and no layout, so a "drag" in this file would prove nothing about either. What
// it pins is the part around the gesture that fails silently:
//
//   * A STORED FRACTION IS UNTRUSTED INPUT. It survives a build, so a value
//     written under wider stops (or edited in devtools, or corrupted to "")
//     must not lay the row out at a ratio the current layout does not support.
//   * ATTACH IS IDEMPOTENT. `repaintLive` prepends the live panel back into the
//     row without a full render and calls `attachSplitter` again; a second call
//     that added a second handle would be a third grid column, and the row
//     silently loses its right-hand panel off the edge.
//   * DETACH IS COMPLETE. One panel left in the row means the collapse rule
//     (`.row-top:has(> :only-child)`) has to see an only child — a handle left
//     behind keeps the chart at half width in a row it now owns.
//
// HAPPY-DOM IS REGISTERED HERE and unregistered in `afterAll`, the contract
// `webclient.test.ts` documents: registration replaces `globalThis.fetch`, and
// the server tests in this suite drive real Bun servers over the real one.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  applySplit,
  attachSplitter,
  clampSplit,
  detachSplitter,
  isSplitDragging,
  readSplit,
  SPLIT_DEFAULT,
  SPLIT_MAX,
  SPLIT_MIN,
} from "../src/split";

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});
afterEach(() => {
  localStorage.clear();
});

/** A `.row-top` with two panels in it, detached — as `renderRoute` builds it. */
function row(panels = 2): HTMLElement {
  const el = document.createElement("div");
  el.className = "row-top";
  for (let i = 0; i < panels; i++) {
    const p = document.createElement("div");
    p.className = "panel";
    p.dataset.n = String(i);
    el.append(p);
  }
  return el;
}

const handles = (el: HTMLElement) => el.querySelectorAll(":scope > .split-handle").length;

describe("clampSplit", () => {
  test("keeps a fraction inside the stops", () => {
    expect(clampSplit(0.1)).toBe(SPLIT_MIN);
    expect(clampSplit(0.9)).toBe(SPLIT_MAX);
    expect(clampSplit(0.62)).toBe(0.62);
  });

  test("answers the default for anything that is not a number", () => {
    expect(clampSplit(Number.NaN)).toBe(SPLIT_DEFAULT);
    expect(clampSplit(Number.POSITIVE_INFINITY)).toBe(SPLIT_DEFAULT);
  });
});

describe("readSplit", () => {

  test("clamps a value stored under wider stops", () => {
    localStorage.setItem("splitRowTop", "0.95");
    expect(readSplit("splitRowTop")).toBe(SPLIT_MAX);
  });

  test("treats junk and empty as nothing stored, not as zero", () => {
    localStorage.setItem("splitRowTop", "");
    expect(readSplit("splitRowTop")).toBe(SPLIT_DEFAULT);
    localStorage.setItem("splitRowTop", "wide");
    expect(readSplit("splitRowTop")).toBe(SPLIT_DEFAULT);
  });

});

describe("applySplit", () => {

  test("answers what the row was actually laid out at, clamped", () => {
    // The single clamp site on the write path: a drag hands it a raw pointer
    // position and takes back the number that is now on screen and about to be
    // stored, so the layout and the stored value cannot diverge.
    const el = row();
    expect(applySplit(el, 0.9)).toBe(SPLIT_MAX);
    expect(applySplit(el, 0.62)).toBe(0.62);
  });

});

describe("isSplitDragging", () => {
  // The 60s overview refresh asks this before rebuilding the page: a rebuild
  // mid-drag replaces the element holding pointer capture, so the row snaps back
  // and the gesture is never saved.
  test("is false with no handle on the page, and tracks the dragging class", () => {
    expect(isSplitDragging()).toBe(false);
    const el = row();
    document.body.append(el);
    attachSplitter(el, "splitRowTop");
    expect(isSplitDragging()).toBe(false);
    el.querySelector(".split-handle")!.classList.add("dragging");
    expect(isSplitDragging()).toBe(true);
    el.remove();
    // Read off the DOM, so a row the refresh already threw away cannot leave it
    // stuck true — which a module-level flag would have.
    expect(isSplitDragging()).toBe(false);
  });
});

describe("attachSplitter", () => {

  test("called twice adds no second handle (repaintLive re-attaches)", () => {
    const el = row();
    attachSplitter(el, "splitRowTop");
    attachSplitter(el, "splitRowTop");
    expect(handles(el)).toBe(1);
    expect(el.children.length).toBe(3);
  });

});

describe("detachSplitter", () => {
  test("leaves the row exactly as the stylesheet describes it", () => {
    const el = row();
    attachSplitter(el, "splitRowTop");
    detachSplitter(el);
    expect(handles(el)).toBe(0);
    expect(el.classList.contains("is-split")).toBe(false);
    expect(el.style.getPropertyValue("--split-a")).toBe("");
    // The collapse rule can see an only child again.
    el.lastElementChild!.remove();
    expect(el.children.length).toBe(1);
  });
});
