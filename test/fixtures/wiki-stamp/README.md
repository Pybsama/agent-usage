# wiki-stamp fixtures

`shape.md` — the frontmatter contract for the provenance keys. Checked in so
muninn can mirror the same file; `test/wiki-stamp.test.ts` reads it. Muninn has
no mirror yet — that is PR 4a's job.

`posttooluse-payloads.jsonl` — three `PostToolUse` payloads, one per line.

The first two are REAL Claude Code 2.1.272 payloads, captured on 2026-09-15 from
a scratch `claude -p` run and then redacted: session/prompt/tool ids, the
transcript path, `cwd`, the file path and every piece of file content were
replaced with synthetic values. **Every path is synthetic** — the roots are
`/nonexistent-wiki-root` and `/nonexistent-kode-wiki`, which exist on no
machine, so a test that forgets its temp root cannot reach a live wiki. The KEY
NAMES are untouched, because that is part of what is under test: `tool_input`
spells the path `file_path` while `tool_response` spells it `filePath`, and the
hook's `awk` extractor looks for the literal `"file_path"`.

The third is synthetic, derived from the first: a `Write` whose `tool_input`
puts `content` FIRST, carrying a decoy `"file_path"` key, with the real one
after it. It pins the property that actually protects the first-occurrence rule
— a `"file_path"` inside a JSON string is spelled `\"file_path\"` in the payload
text, which the extractor's literal never matches. Key order is NOT the reason,
which is why this fixture is ordered against it: the earlier version put
`file_path` first and claimed that was the safety, and the test passed with the
keys reordered.
