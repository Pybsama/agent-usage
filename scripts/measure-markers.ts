// Prose-gate marker recall/precision sweep (run manually):
//
//   bun run scripts/measure-markers.ts --db <path> --out <dir>
//
// Runs the gate phrases in `src/pipeline-markers.ts` over the `message_text`
// corpus and writes, per kind, the count and the matched lines. Point it at a
// scratch checkout of another revision, diff the two `<dir>` trees, and the
// added/removed lines ARE the delta a marker change buys — which is the only
// honest way to price one: a phrase widening is a recall claim and a precision
// claim at once, and neither survives being reasoned about.
//
// TWO SWEEPS, because the extractor is not the regex:
//
//   raw       every row, every line, the seven `PROSE_GATE_MARKERS` regexes and
//             nothing else. The widest population — it deliberately ignores the
//             assistant-entry gate and the code-span guard — so a regex change
//             that mints somewhere unexpected shows up here even when the
//             production guards would have caught it.
//   extractor `pipelineEventsFromEntry` over a synthesized assistant entry per
//             `kind='assistant'` row: the real per-kind event counts, including
//             the MID-LINE clause re-scans (`clauseRe`), which the raw sweep
//             cannot see because those lists are private to the module.
//
// THE EXTRACTOR SWEEP'S ABSOLUTE NUMBERS ARE NOT PRODUCTION'S, and the reason
// is one line below: this loop calls `newPipelineScanState()` per ROW, while
// `src/scan.ts` calls it once per FILE (`const pipeline = newPipelineScanState()`
// at the top of a read). The state holds the ids of merge commands seen earlier
// in the same read, so a merge whose `tool_result` half arrives in a later row
// pairs in production and does not pair here — `merge-ok` and anything joined
// through it are undercounted by this script. It is built for the seven PROSE
// kinds, which are per-line and carry no cross-row state, and for those the
// per-row spelling is exact. Read the columns as a BEFORE/AFTER delta on one
// kind, which is what a marker change has to be priced as; do not quote the
// absolute figure for a merge-joined kind as production's.
//
// A THIRD SWEEP, on demand: `--cross-product` prices `LINE_OPEN`'s emphasis leg
// over its whole surface rather than over the shapes it was added for. The leg
// is `[*_]{1,3}(?:GATE_LABEL_WORD)[ \t]+` and it rides every phrase ALTERNATIVE,
// which is not the same as every marker: `TRIVIALITY_PHRASE` is two alternatives
// (`review skipped` and `triviality (line)?`) behind one marker. A hand-typed
// list of seven phrases priced 63 shapes and silently left `**campaign
// triviality line: docs-only` — a shape that mints — unpriced. So BOTH
// vocabularies are DERIVED FROM THE EXPORTED REGEXES rather than retyped:
// `PROSE_GATE_MARKERS` is `LINE_OPEN + "(?:" + phrase + ")" + PHRASE_TAIL`, so
// the longest common prefix and suffix across the seven sources are exactly that
// wrapper, and what is left is the phrase — split on its top-level `|` into the
// alternatives a reader of the marker list cannot see. The emphasis leg's word
// list is read out of the same common prefix. Every derivation step asserts its
// own shape and THROWS if the module is respelled, because a measurement that
// silently prices the wrong surface is worse than one that stops.
//
// The DB is opened read-only. `message_text.text` is the same text the scanner
// feeds the markers, capped the same way, so the sweep needs no transcripts.

import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROSE_GATE_MARKERS, pipelineEventsFromEntry, newPipelineScanState } from "../src/pipeline-markers";
import type { ParseContext } from "../src/parse";
import { loadConfig } from "../src/config";
import { repoKeyResolver } from "../src/pipeline-ledger";
import { withDerivedRepoPaths } from "../src/repo-derive";

/** The `LINE_OPEN + "(?:"` / `")" + PHRASE_TAIL` wrapper every marker shares. */
function markerWrapper(): { prefix: string; suffix: string } {
  const sources = PROSE_GATE_MARKERS.map((m) => m.re.source);
  const first = sources[0]!;
  let p = 0;
  while (p < first.length && sources.every((s) => s[p] === first[p])) p++;
  let q = 0;
  while (
    q < first.length - p &&
    sources.every((s) => s[s.length - 1 - q] === first[first.length - 1 - q])
  )
    q++;
  const prefix = first.slice(0, p);
  const suffix = first.slice(first.length - q);
  // The two anchors that make the residue a PHRASE rather than a coincidence.
  // They hold only while the markers are built by one `gateRe(phrase)` and the
  // phrases do not share a first or last character — both true, and both worth
  // failing loudly on rather than measuring past.
  if (!prefix.endsWith("(?:")) throw new Error(`marker prefix does not end in a group: ${prefix.slice(-16)}`);
  if (!suffix.startsWith(")")) throw new Error(`marker suffix does not start in a group close: ${suffix.slice(0, 16)}`);
  return { prefix, suffix };
}

/** Split a regex source on its TOP-LEVEL `|`, respecting groups and classes. */
function topLevelAlternatives(src: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inClass = false;
  let cur = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "\\") {
      cur += c + (src[i + 1] ?? "");
      i++;
      continue;
    }
    if (inClass) {
      cur += c;
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      cur += c;
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "|" && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

/** A readable name for an alternative: its literal head, `…` if it has more. */
function prettyPhrase(src: string): string {
  const OPEN = "\u0001";
  const CLOSE = "\u0002";
  const s = src
    .replace(/\(\?:\\s\+([A-Za-z ]+)\)\?/g, (_m, w: string) => ` ${OPEN}${w}${CLOSE}?`)
    .replace(/\\s\+/g, " ");
  const stop = s.search(/[\\([|]/);
  const head = stop >= 0 ? s.slice(0, stop) : s;
  return head.replace(new RegExp(OPEN, "g"), "(").replace(new RegExp(CLOSE, "g"), ")").trim() +
    (stop >= 0 ? " …" : "");
}

/** Every phrase ALTERNATIVE the markers carry, derived from their sources. */
export function markerPhraseAlternatives(): { kind: string; label: string; source: string }[] {
  const { prefix, suffix } = markerWrapper();
  return PROSE_GATE_MARKERS.flatMap((m) => {
    const phrase = m.re.source.slice(prefix.length, m.re.source.length - suffix.length);
    return topLevelAlternatives(phrase).map((source) => ({
      kind: m.kind as string,
      label: prettyPhrase(source),
      source,
    }));
  });
}

/** `GATE_LABEL_WORD`, read out of `LINE_OPEN`'s emphasis leg in the prefix. */
export function gateLabelWordsFromSource(): string[] {
  const { prefix } = markerWrapper();
  const m = /\[\*_\]\{1,3\}\(\?:([a-z|]+)\)\[ \\t\]\+/.exec(prefix);
  if (!m) throw new Error("LINE_OPEN's emphasis leg is no longer spelled as this sweep reads it");
  return m[1]!.split("|");
}

/** The emphasis leg's whole surface: every allowlisted word × every phrase. */
export function crossProductShapes(): { label: string; kind: string; re: RegExp }[] {
  return gateLabelWordsFromSource().flatMap((word) =>
    markerPhraseAlternatives().map((alt) => ({
      label: `**${word} ${alt.label}`,
      kind: alt.kind,
      re: new RegExp(
        String.raw`^[ \t]{0,8}(?:[-*+][ \t]+|\d{1,3}[.)][ \t]+|#{1,6}[ \t]+)?[ \t]{0,4}[*_]{1,3}${word}[ \t]+(?:${alt.source})`,
        "i",
      ),
    })),
  );
}

function argOf(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

function main(): void {
  const dbPath = argOf("--db", `${homedir()}/source/private/claude-usage/data/usage.db`);
  const outDir = argOf("--out", "");
  // The production DB is LIVE — the serve job appends while the sweep runs, and
  // this session's own prose about gate phrases lands in it. Two runs minutes
  // apart read different corpora and the delta between them is then partly the
  // corpus moving, which is indistinguishable from the change under measurement.
  // So both revisions are pinned to one row-id ceiling.
  const maxId = Number(argOf("--max-id", "0")) || Number.MAX_SAFE_INTEGER;

  const db = new Database(dbPath, { readonly: true });
  const rows = db
    .query<
      { id: number; kind: string; session_id: string | null; timestamp: string; text: string },
      [number]
    >("SELECT id, kind, session_id, timestamp, text FROM message_text WHERE id <= ? ORDER BY id")
    .all(maxId);

  // `normalizeProject` walks the filesystem looking for a `.git`; the sweep only
  // counts kinds, so the project is stubbed to a constant and never resolved.
  // `--config` keys repos as ingest does (`repoKeyOf`, #267); the kinds
  // counted do not depend on it.
  const configPath = argOf("--config", "");
  const repoKeyOf = configPath ? repoKeyResolver(withDerivedRepoPaths(loadConfig(configPath))?.repoPaths) : undefined;
  const ctx: ParseContext = {
    sourceFile: "measure-markers",
    isProjectRoot: () => false,
    ...(repoKeyOf ? { repoKeyOf } : {}),
    fallbackProject: "measure",
    host: "measure",
  };

  const raw = new Map<string, string[]>();
  const extracted = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, kind: string, line: string) => {
    (m.get(kind) ?? m.set(kind, []).get(kind)!).push(line.trim().slice(0, 400));
  };

  const crossProduct = process.argv.includes("--cross-product");
  const cross = new Map<string, string[]>();
  // Built only when asked for, because the derivation READS `LINE_OPEN`'s
  // emphasis leg and throws when it is absent — which is exactly the case when
  // this script is copied into a `git archive` tree of a PRE-v11 revision to
  // sweep it with the same code. The two-sweep before/after would otherwise die
  // on the "before" side.
  const CROSS_SHAPES = crossProduct ? crossProductShapes() : [];

  let assistantRows = 0;
  for (const row of rows) {
    for (const line of row.text.split("\n")) {
      if (!line.trim()) continue;
      for (const marker of PROSE_GATE_MARKERS) {
        if (marker.re.test(line)) add(raw, marker.kind, line);
      }
      if (crossProduct) {
        for (const shape of CROSS_SHAPES)
          if (shape.re.test(line)) add(cross, `${shape.label} [${row.kind}]`, line);
      }
    }
    if (row.kind !== "assistant") continue;
    assistantRows++;
    const entry = {
      type: "assistant",
      uuid: `measure-${row.id}`,
      timestamp: row.timestamp || "1970-01-01T00:00:00.000Z",
      sessionId: row.session_id,
      message: { role: "assistant", content: [{ type: "text", text: row.text }] },
    };
    for (const ev of pipelineEventsFromEntry(entry, ctx, newPipelineScanState())) {
      add(extracted, ev.kind, ev.quote);
    }
  }

  const report = (title: string, m: Map<string, string[]>): string => {
    const lines: string[] = [`## ${title}`, ""];
    for (const kind of [...m.keys()].sort()) {
      lines.push(`${kind}\t${m.get(kind)!.length}`);
    }
    return lines.join("\n") + "\n";
  };

  console.log(`rows: ${rows.length} (assistant: ${assistantRows}) from ${dbPath}`);
  console.log(report("raw (gateRe, every row, line-by-line)", raw));
  console.log(report("extractor (pipelineEventsFromEntry, assistant rows)", extracted));

  if (crossProduct) {
    const words = gateLabelWordsFromSource();
    const alts = markerPhraseAlternatives();
    console.log(
      `## LINE_OPEN emphasis leg, all ${CROSS_SHAPES.length} shapes ` +
        `(${words.length} derived words × ${alts.length} derived phrase alternatives)\n`,
    );
    console.log(`words:   ${words.join(", ")}`);
    console.log(`phrases: ${alts.map((a) => `${a.label} [${a.kind}]`).join(" | ")}\n`);
    let hit = 0;
    for (const shape of CROSS_SHAPES) {
      for (const key of [...cross.keys()].filter((k) => k.startsWith(`${shape.label} [`))) {
        hit++;
        console.log(`${cross.get(key)!.length}\t${key}`);
        for (const l of cross.get(key)!) console.log(`\t\t${l.slice(0, 140)}`);
      }
    }
    console.log(`${hit} of ${CROSS_SHAPES.length} shapes occur in the corpus at all\n`);
  }

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    for (const [label, m] of [["raw", raw], ["extractor", extracted]] as const) {
      for (const [kind, lines] of m) {
        // Sorted so a diff between two revisions is the set difference rather
        // than a corpus-order reshuffle.
        writeFileSync(join(outDir, `${label}.${kind}.txt`), [...lines].sort().join("\n") + "\n");
      }
    }
    console.log(`wrote per-kind matched lines to ${outDir}`);
  }
  db.close();
}

// Importable for the derivation tests; the sweep itself opens the production DB,
// so it runs only when the script is the entry point.
if (import.meta.main) main();
