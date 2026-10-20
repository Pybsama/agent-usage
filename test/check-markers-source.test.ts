import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import gateShapes from "./fixtures/gate-shapes.json";
import * as checker from "../scripts/check-markers-source";
import { MANDATE_FILES, READ_FILES, checkShapes, readElsewhere, type GateShape } from "../scripts/check-markers-source";
import { PIPELINE_MARKERS_SOURCE } from "../src/pipeline-markers";

/**
 * `make check-markers` reads files this repo does not own, so it is outside
 * `make test` and CI never runs it: without these cases every leg of
 * `checkShapes` — the anchor, the count, the empty-anchor refusal, the moved
 * diagnosis — could be deleted and stay green everywhere. The mandate here is
 * written in the test rather than read from the skills checkout, for the same
 * reason.
 */
describe("check-markers-source", () => {
  const [GLOBAL, SKILL] = MANDATE_FILES;
  const SENTENCE = "- **Review floor:** any non-trivial PR gets a real review before merge.";
  const SHAPE: GateShape = {
    name: "review floor",
    phrase: "review floor",
    anchors: [{ file: SKILL, text: SENTENCE }],
    expectCount: 2,
  };
  const MANDATE = {
    [GLOBAL]: "The review floor is stated in assistant prose.\n",
    [SKILL]: `${SENTENCE}\n`,
  };
  const why = (mandate: Record<string, string>, shape = SHAPE, elsewhere = {}) =>
    checkShapes(mandate, [shape], elsewhere)[0]!.why;

  test("a mandate that still spells the shape passes, counted across both files", () => {
    expect(why(MANDATE)).toBeNull();
  });

  test("the defining sentence reworded is caught, though its label survives", () => {
    const retired = { ...MANDATE, [SKILL]: "- **Review floor:** RETIRED 2026-09-06 — no PR needs one.\n" };
    expect(why(retired)).toContain("anchor not found verbatim");
  });

  test("a re-wrapped defining sentence still passes, and a wrapped mention counts (v21 fix round 1)", () => {
    // `fable-orchestrate/SKILL.md` is hard-wrapped; a re-flow changes no word.
    const wrapped = { ...MANDATE, [SKILL]: "- **Review floor:** any non-trivial PR gets a real\n  review before merge.\n" };
    expect(why(wrapped)).toBeNull();
    const split = { ...MANDATE, [GLOBAL]: `${MANDATE[GLOBAL]}the review\n  floor, wrapped\n` };
    expect(why(split)).toContain("occurs 3x");
    // ...while a changed WORD inside the wrapped sentence still fails.
    const reworded = { ...MANDATE, [SKILL]: "- **Review floor:** any non-trivial PR gets a quick\n  review before merge.\n" };
    expect(why(reworded)).toContain("anchor not found verbatim");
  });

  test("a fixture anchor or phrase carrying a line break reads as one space (v21 fix round 2)", () => {
    // The anchor leg: the fixture copies a hard-wrapped sentence, the file is re-flowed.
    const wrappedAnchor: GateShape = {
      ...SHAPE,
      anchors: [{ file: SKILL, text: "- **Review floor:** any non-trivial PR gets a real\n  review before merge." }],
    };
    expect(why(MANDATE, wrappedAnchor)).toBeNull();
    // The phrase leg: a phrase written with a run of whitespace counts the same mentions.
    expect(why(MANDATE, { ...SHAPE, phrase: "review \n floor" })).toBeNull();
  });

  test("a mention added in EITHER file moves the count", () => {
    const more = "the review floor, once more\n";
    expect(why({ ...MANDATE, [GLOBAL]: MANDATE[GLOBAL] + more })).toContain("occurs 3x");
    expect(why({ ...MANDATE, [SKILL]: MANDATE[SKILL] + more })).toContain("occurs 3x");
  });

  test("an empty anchor, or none at all, is refused rather than passed vacuously", () => {
    expect(why(MANDATE, { ...SHAPE, anchors: [{ file: SKILL, text: "" }] })).toContain("EMPTY anchor");
    expect(why(MANDATE, { ...SHAPE, anchors: [] })).toContain("NO anchors");
  });

  test("every anchor of a shape is checked, not just the first", () => {
    const both = { ...SHAPE, anchors: [...SHAPE.anchors, { file: GLOBAL, text: "not in global" }] };
    expect(why(MANDATE, both)).toContain(`anchor not found verbatim in ${GLOBAL}`);
  });

  test("an anchor naming a file outside MANDATE_FILES is refused", () => {
    const unread = { ...SHAPE, anchors: [{ file: "other/SKILL.md", text: SENTENCE }] };
    expect(why(MANDATE, unread)).toContain("not one of MANDATE_FILES");
  });

  test("a sentence moved between the mandate files is named as MOVED, not reworded", () => {
    const swapped = { [GLOBAL]: `${MANDATE[GLOBAL]}${SENTENCE}\n`, [SKILL]: "" };
    expect(why(swapped)).toContain(`MOVED from ${SKILL} to ${GLOBAL}`);
  });

  /**
   * THE CLASS THAT LEFT THIS RED FOR A WEEK (skills `398d1f9`): the defining
   * sentences moved, verbatim, into a file the checker did not read, and it
   * reported them as rewordings.
   */
  test("a sentence moved OUT of the mandate fails and names where it went", () => {
    const mandate = { [GLOBAL]: `${MANDATE[GLOBAL]}the review floor\n`, [SKILL]: "" };
    const w = why(mandate, SHAPE, { "fable-orchestrate/SKILL.md": `${SENTENCE}\n` });
    expect(w).toContain("MOVED out of the mandate, to fable-orchestrate/SKILL.md");
    expect(w).toContain("add that file to MANDATE_FILES");
  });

  /**
   * FIX ROUND 1 — ONE SHAPE, EVERY FAILURE. A rule stated in both files has
   * two anchors with the same text, and the other file's copy is that anchor
   * being present, not the deleted sentence's new home.
   */
  describe("a shape with the same sentence anchored in both files", () => {
    const TWIN: GateShape = {
      ...SHAPE,
      anchors: [
        { file: GLOBAL, text: SENTENCE },
        { file: SKILL, text: SENTENCE },
      ],
    };
    const BOTH = { [GLOBAL]: `${SENTENCE}\n`, [SKILL]: `${SENTENCE}\n` };

    test("passes while both copies stand", () => {
      expect(why(BOTH, TWIN)).toBeNull();
    });

    test("the global copy DELETED is not reported as moved to its own twin", () => {
      const w = why({ ...BOTH, [GLOBAL]: "" }, TWIN)!;
      expect(w).not.toContain("MOVED");
      expect(w).toContain(`anchor not found verbatim in ${GLOBAL}`);
      // ...and the count drop the MOVED verdict used to hide is reported too.
      expect(w).toContain("occurs 1x, fixture pins 2x");
    });
  });

  test("a MOVED anchor does not hide the count drifting beside it", () => {
    const moved = { [GLOBAL]: `${MANDATE[GLOBAL]}${SENTENCE}\nthe review floor again\n`, [SKILL]: "" };
    const w = why(moved)!;
    expect(w).toContain(`MOVED from ${SKILL} to ${GLOBAL}`);
    expect(w).toContain("occurs 3x, fixture pins 2x");
  });

  test("a MOVED anchor does not hide the shape's other anchor failing", () => {
    const shape = { ...SHAPE, anchors: [...SHAPE.anchors, { file: GLOBAL, text: "The review floor is stated in assistant prose." }] };
    const w = why({ [GLOBAL]: `${SENTENCE}\n`, [SKILL]: "the review floor\n" }, shape)!;
    expect(w).toContain(`MOVED from ${SKILL} to ${GLOBAL}`);
    expect(w).toContain(`anchor not found verbatim in ${GLOBAL}`);
  });

  test("a sentence moved OUT with every mention reports the move AND the zero count", () => {
    const w = why({ [GLOBAL]: "", [SKILL]: "" }, SHAPE, { "fable-orchestrate/SKILL.md": `${SENTENCE}\n` })!;
    expect(w).toContain("MOVED out of the mandate, to fable-orchestrate/SKILL.md");
    expect(w).toContain("occurs 0x, fixture pins 2x");
    expect(w).not.toContain("GONE");
  });

  test("a phrase gone with no sentence found anywhere is GONE", () => {
    expect(why({ [GLOBAL]: "", [SKILL]: "" })).toContain("GONE from the mandate");
  });

  /** PIN: the precedence the checker documents, never tested until this round. */
  test("OUTSIDE FIRST: a sentence in an unread file and the other mandate file names the unread one", () => {
    const mandate = { [GLOBAL]: `${MANDATE[GLOBAL]}${SENTENCE}\n`, [SKILL]: "" };
    const w = why(mandate, SHAPE, { "fable-orchestrate/SKILL.md": `${SENTENCE}\n` })!;
    expect(w).toContain("MOVED out of the mandate, to fable-orchestrate/SKILL.md");
    expect(w).not.toContain(`MOVED from ${SKILL}`);
  });

  test("the pin, the fixture and the checker name the same mandate files", () => {
    for (const f of MANDATE_FILES) {
      expect(PIPELINE_MARKERS_SOURCE).toContain(f);
      expect(gateShapes.source).toContain(f);
    }
    for (const s of gateShapes.shapes)
      for (const a of s.anchors) expect(MANDATE_FILES as readonly string[]).toContain(a.file);
    for (const c of gateShapes.clauses) expect(READ_FILES as readonly string[]).toContain(c.file);
  });

  // v28 fix round 2 batch 3: a rule restated outside the mandate is pinned too.
  test("a RULE_FILES clause is read, and reverting it fails", () => {
    const rule = gateShapes.clauses.find((c) => c.file === "agents/opus-implementer.md" && c.text.includes("S ≥ 1"))!;
    expect(checker.RULE_FILES as readonly string[]).toContain(rule.file);
    const run = (text: string) => checker.checkClauses({ [rule.file]: text }, [rule])[0]!.why;
    expect(run(`x ${rule.text} y`)).toBeNull();
    expect(run(rule.text.replace("one slice-changing decision (S ≥ 1) triggers", "≥3 decisions on one PR trigger"))).toContain(
      "anchor not found verbatim",
    );
  });
});

/**
 * The CLI end to end, over a temp checkout: the moved-out diagnosis needs the
 * CLI to read the rest of the checkout, which `checkShapes` alone does not do.
 */
describe("check-markers-source CLI", () => {
  const SCRIPT = join(import.meta.dir, "..", "scripts", "check-markers-source.ts");
  const run = (skillsDir: string) => {
    const p = Bun.spawnSync([process.execPath, "run", SCRIPT], {
      env: { ...process.env, SKILLS_DIR: skillsDir },
    });
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
  };
  const withCheckout = (files: Record<string, string>, body: (root: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), "check-markers-"));
    try {
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, f)), { recursive: true });
        writeFileSync(join(root, f), text);
      }
      body(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  /** Every anchor in its named file. Counts will not match; anchors will. */
  const faithful = (): Record<string, string> => {
    const files: Record<string, string> = Object.fromEntries(READ_FILES.map((f) => [f, ""]));
    for (const s of gateShapes.shapes) for (const a of s.anchors) files[a.file] += `${a.text}\n`;
    for (const c of gateShapes.clauses) files[c.file] += `${c.text}\n`;
    return files;
  };

  test("no checkout at all is a skip, exit 0", () => {
    const r = run(join(tmpdir(), "no-such-skills-checkout-xyz"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("skipped: no skills checkout");
  });

  test("a checkout missing a mandate file fails, exit 1", () => {
    withCheckout({ [MANDATE_FILES[0]]: "x\n" }, (root) => {
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`skills file(s) missing from ${root}: ${MANDATE_FILES[1]}`);
      // A checkout older than the pinned commit is named as a cause before a
      // moved mandate (v35: the opencode files exist only on a branch until it lands).
      expect(r.out).toContain("predates the skills commit");
    });
  });

  /** A checkout that IS a git repo: tracked and untracked files, not ignored ones. */
  const withGitCheckout = (
    tracked: Record<string, string>,
    untracked: Record<string, string>,
    body: (root: string) => void,
  ) =>
    withCheckout({ ...tracked, ".gitignore": "ignored/\n" }, (root) => {
      const git = (...args: string[]) => {
        const p = Bun.spawnSync(["git", "-C", root, ...args], {
          env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
        });
        if (p.exitCode !== 0) throw new Error(p.stderr.toString());
      };
      git("init", "-q");
      git("add", "-A");
      git("commit", "-q", "-m", "fixture");
      for (const [f, text] of Object.entries(untracked)) {
        mkdirSync(dirname(join(root, f)), { recursive: true });
        writeFileSync(join(root, f), text);
      }
      body(root);
    });

  test("readElsewhere, in a git checkout, reads tracked AND untracked .md, never ignored or the mandate", () => {
    withGitCheckout(
      { [MANDATE_FILES[0]]: "g\n", [MANDATE_FILES[1]]: "r\n", "tracked/SKILL.md": "t\n" },
      { "fresh/SKILL.md": "u\n", "ignored/SKILL.md": "i\n" },
      (root) => {
        expect(Object.keys(readElsewhere(root)).sort()).toEqual(["fresh/SKILL.md", "tracked/SKILL.md"]);
      },
    );
  });

  test("a sentence moved into a new UNTRACKED file of a git checkout fails with MOVED, exit 1", () => {
    const files = faithful();
    const cls = gateShapes.shapes.find((s) => s.phrase === "class check")!.anchors[0]!;
    // Two entries share the class check's anchors, so every copy goes.
    files[cls.file] = files[cls.file]!.split(`${cls.text}\n`).join("");
    withGitCheckout(files, { "gates/SKILL.md": `${cls.text}\n` }, (root) => {
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain("MOVED out of the mandate, to gates/SKILL.md");
    });
  });

  test("the class-check sentence moved to an unread skill fails with MOVED, exit 1", () => {
    const files = faithful();
    const cls = gateShapes.shapes.find((s) => s.phrase === "class check")!.anchors[0]!;
    // Two entries share the class check's anchors, so every copy goes.
    files[cls.file] = files[cls.file]!.split(`${cls.text}\n`).join("");
    // `fable-orchestrate/SKILL.md` is a mandate file since v21; `ship-pr` is a
    // RULE_FILES file, which a shape's anchors and counts never read.
    files["ship-pr/SKILL.md"] += `${cls.text}\n`;
    withCheckout(files, (root) => {
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain("MOVED out of the mandate, to ship-pr/SKILL.md");
    });
  });
});

/**
 * v24 fix round 1: the verify brief's verdict clause (one D, one I, an inert or
 * partial remedy counted in I) is checked verbatim, so deleting or flipping it
 * fails the check.
 */
describe("check-markers-source: the verify-brief verdict clause", () => {
  const clauses = (gateShapes as { clauses?: { name: string; file: string; text: string }[] }).clauses ?? [];
  const verdict = clauses.find((c) => c.name.startsWith("verify-brief verdict"));
  const run = (text: string) => checker.checkClauses({ [verdict!.file]: text }, [verdict!])[0]!.why;

  test("the fixture pins the clause: one D, one I, a partial remedy in I", () => {
    expect(verdict?.file).toBe("review-floor/SKILL.md");
    expect(verdict?.text).toContain("ONE number for D and ONE for I");
    expect(verdict?.text).toContain("an inert or partial remedy counts in I");
  });
  test("present: passes", () => {
    expect(run(`intro ${verdict!.text} outro`)).toBeNull();
  });
  test("deleted or flipped: fails", () => {
    expect(run("intro outro")).toContain("anchor not found verbatim");
    expect(run(verdict!.text.replace("ONE number for D and ONE for I", "a range for D and for I"))).toContain(
      "anchor not found verbatim",
    );
  });
});
