/**
 * PROTOTYPE build step: inline a session's extracted activity JSON into
 * `proto/agent-detail.html.tmpl` and write `proto/agent-detail.html`.
 *
 *   bun scripts/proto-agent-activity.ts <sessionId> --slim > /tmp/a.json
 *   bun scripts/proto-agent-build.ts /tmp/a.json
 *
 * The template is committed; the BUILT page is gitignored — it carries ~2.3 MB
 * of one real session's prompts, tool inputs and file contents verbatim.
 *
 * The escaping below is the whole reason this is a file and not a one-liner.
 * Escaping only `</script` is NOT enough for real transcript text: an HTML
 * `<script>` element also has the "script data escaped" tokenizer states, so a
 * bare `<!--` anywhere in the payload makes the parser ignore the next
 * `</script>` and swallow the rest of the document — which is exactly what
 * happened here, because real delegation prompts contain HTML comments. Every
 * `<` therefore becomes `<`: JSON.parse restores it verbatim and the HTML
 * tokenizer never sees an angle bracket inside the block at all.
 */
const src = process.argv[2];
if (!src) {
  console.error("usage: bun scripts/proto-agent-build.ts <activity.json>");
  process.exit(1);
}
const json = (await Bun.file(src).text()).trim();
JSON.parse(json); // fail loudly here rather than in the browser
const safe = json.replace(/</g, "\\u003c");
const tmpl = await Bun.file("proto/agent-detail.html.tmpl").text();
// Function replacer: `$&`/`$'` in a 2 MB payload would otherwise be expanded.
const out = tmpl.replace("__DATA__", () => safe);
if (out.includes("__DATA__")) throw new Error("placeholder not replaced");
await Bun.write("proto/agent-detail.html", out);
console.log(`proto/agent-detail.html — ${(out.length / 1048576).toFixed(2)} MB`);
export {}; // `await` at top level needs this file to be a module (tsc TS1375).
