# wiki-stamp — write-time session provenance on a wiki page

A wiki page does not say which agent session wrote it. `wiki-stamp` puts that
back: whenever a Claude Code or opencode session writes a markdown page inside a
configured wiki root, the page's frontmatter gains the session's id.

```yaml
---
type: plan
sessions: [claude-code:5a2ee3f0-c7ea-42f4-8082-1b2c3d4e5f60, opencode:ses_7f3a9b2c1d]
---
```

This page covers the write-time half — the two hooks, the CLI they share, and
what it was measured doing to a live editing session. The backfill that fills
`sessions` in from history is a later change and writes `sessions_backfilled`
beside it, through this CLI's `--backfilled` flag.

## The frontmatter contract

Four keys, all optional, all **one line each**:

| key | written by | shape |
|---|---|---|
| `sessions` | the two hooks, through this CLI (`--session`) | flow list of `provider:id`, arrival order, never sorted |
| `sessions_backfilled` | the backfill, through this CLI (`--backfilled`) | a date; means "this list came from history" |
| `jira` | muninn's Link Jira from PR 4a/PR 5, through this CLI (`--jira`) | flow list of issue keys |
| `prs` | muninn's Link Jira from PR 4a/PR 5, through this CLI (`--pr`) | flow list of `owner/repo#n` |

The two hooks are the only callers today. No muninn code names `WIKI_STAMP_BIN`
yet; `--jira` and `--pr` exist so that the single-writer rule is implemented
rather than claimed when it does.

The reader on the other side is muninn's `parseFrontmatter`
(`src/wiki/store.ts`), which is not a YAML library: it matches
`^([A-Za-z_][\w-]*):\s*(.*)$` per line, so the first `:` splits key from value
and a `:` inside the value is ordinary text; a `[...]` value goes to
`splitInlineArray`, a top-level comma split that honors quotes. **Block lists are
refused rather than rewritten** — a value-less key parses there as a nested
block and yields no array at all.

`test/fixtures/wiki-stamp/shape.md` is the checked-in shape. Muninn has no
mirror of it yet — that is PR 4a's job, and until then "a shape fixture in both
repos" describes one repo.

Rules with teeth:

- **Arrival order.** An entry is appended; existing ones are copied through
  BYTE FOR BYTE, quoting and spacing included, because the list is edited as
  text rather than parsed and re-serialised.
- **`sessions_backfilled` is retired only by a pass that APPENDS a session id.**
  A pass that finds the id already present changes nothing at all, marker
  included, and so does a `--jira` or `--pr` append.
- **A repeated key is refused.** muninn's reader keeps the LAST line for a
  repeated key while this writer edits the first, so a page carrying two
  `sessions:` lines would gain a stamp the reader never sees — and lose
  `sessions_backfilled` on every pass. Recorded as `duplicate-key`.
- **A first fence that is not frontmatter is refused.** `---\n\nProse\n\n---` is
  a paragraph between two thematic breaks, not a fence. A block qualifies only
  when every line is a key (`^[A-Za-z_][\w-]*:`), an indented continuation or
  list item, a `#` comment, or blank. An empty block (`---\n---`) still
  qualifies. Recorded as `not-frontmatter`.
- **A page with a leading BOM is refused; CRLF is preserved.** A CRLF page gets
  a CRLF line. A BOM is a different matter: muninn's reader tests
  `content.startsWith("---")` and strips no BOM, so it returns `{}` for such a
  page and any stamp written there is invisible. Preserving the BOM and stamping
  anyway would be an inert fix, so the page is refused and recorded as `bom` —
  which is what turns "silently never stamped" into a line the operator can
  find. Fix the page (drop the BOM) and the next write stamps it.

## What is stamped

**Extension gate first, then the skip list.** Only `.md` and `.mdx` are in
contract, matched case-insensitively; every `.html` gets no fence and no line,
whatever its name. Then these root-relative paths are skipped, also
case-insensitively: `index.md`, `log.md`, `plans/index.md`, `archive/INDEX.md`,
`overview.md`, `CLAUDE.md`, anything under `blogs/src/`, and any `node_modules/`
at any depth. A markdown page with no frontmatter gains a fence.

That list is **the plan's list, not an enumeration** of every catalog-shaped
file in the two wikis — mimir also has a root `README.md`, which is deliberately
not on it. Adding to the list is a contract change.

The roots come from **`WIKI_STAMP_ROOTS`**, a `PATH`-style `:` list of absolute
directories, read by the CLI from its environment. Claude Code's hook entry sets
it; the opencode plugin takes it from `plugin-settings.json` first and hands it
down to the CLI (see [opencode](#opencode)). So a machine running both has two
places to keep in step. Each entry is trimmed and stripped of every trailing slash; blank
and relative entries are dropped, and so is **`/`**, which as a root would make
every markdown file on the machine a wiki page.

**The path is resolved before it is classified.** The gate is a prefix test, and
a prefix test believes `<root>/../outside/x.md` is inside the root. `.`, `..`
and repeated separators are collapsed textually, and the CLI additionally
`realpath`s each root, the file's directory, and — when the page is itself a
symlink — the page, because a symlink is not something text can resolve.

**A page that is a symlink is classified by its TARGET.** `writeAtomic` renames
a temp file over its target, and renaming over a link replaces the link with a
regular file. So `<root>/page.md -> /elsewhere/secret.md` is `outside-roots` and
is left alone, rather than being read through, stamped, and written back inside
the wiki with the link destroyed; a link whose target is inside the root stamps
the target and leaves the link a link.

**Both hook gates resolve their roots and the file's directory too.** They are
cost filters and must stay SUPERSETS of the CLI's rule — a path they drop is
dropped unrecorded — so a root spelled `<root>//sub`, `<root>/sub/..` or through
a symlink, and a page reached through a symlinked root, all reach the CLI. The
shell does it with `cd -P` and `$PWD`, which are builtins: measured free at the
resolution the banner reports. Their one declared residual is a page that is
ITSELF a symlink, which they match as spelled.

**With nested roots the LONGEST match wins.** Configure `<outer>:<outer>/inner`
and a page of the inner wiki is classified against the inner root — so the inner
wiki's skip list applies and, more importantly, the inner wiki's LOCK is the one
taken. First-match-wins stamped such a page while the inner lock was held, which
is the exact loss the lock exists to prevent.

## The CLI

```bash
bun scripts/wiki-stamp.ts --session claude-code:<id> --file <abs path>
bun scripts/wiki-stamp.ts --jira MEADOW-8045      --file <abs path>
bun scripts/wiki-stamp.ts --pr example-org/meadow-api#1234 --file <abs path>
bun scripts/wiki-stamp.ts --backfilled 2026-11-02  --file <abs path> --report
```

It is the ONE implementation of the frontmatter line upsert (the pure half is
`src/wiki-stamp.ts`); both hooks go through it, and muninn's Link Jira is to
join them in PR 4a/PR 5.
**Exactly one action flag per run**; two, or none, is `bad-args`.

- Silent on every path, **exit 0 on every path**. A `PostToolUse` hook that
  fails blocks nothing, but one that prints talks to the model.
- `--report` prints ONE JSON line to stdout —
  `{"outcome":"written"|"unchanged"|"skipped","reason"?:"…","path":"…"}` — for a
  caller that wants an answer, such as PR 3's backfill and, later, muninn's Link
  Jira. Without it stdout stays empty; neither hook passes it.
- It acts only when the line lacks this value. A page already carrying it is
  untouched, marker and all.
- **Locked per root**: `<root>/.wiki-write.lock`, `O_EXCL`, waited on for 250 ms
  (muninn's wiki write queue takes the same lock). A lockfile older than 10 s is
  treated as abandoned and taken over. On expiry the stamp is **skipped and
  recorded** — no retry at `Stop` time.
- **A lock that can never be taken is not a lock that is busy.** `EEXIST` means
  wait; any other errno (`EACCES` on a 0555 checkout, `EROFS` on a read-only
  mount, `ENOTDIR`) means this process will never get it, so the run returns at
  once and records `lock-unavailable` with the errno. `MAX_RUN_MS` (5 s) bounds
  the whole run on top of that.
- Writes atomically (temp file in the same directory, mode carried across,
  rename). A failed rename unlinks the temp file; `.wiki-stamp.*.tmp` is
  gitignored in both wikis for the case where neither ran.
- Never touches git, and **never restores the file's mtime** — see below.

Skips are recorded one JSON line each in
`~/.local/state/claude-usage/wiki-stamp-skipped.jsonl`
(`WIKI_STAMP_STATE_DIR` moves it):

```json
{"at":"2026-09-15T07:08:12Z","session":"claude-code:…","path":"/…/page.md","reason":"lock-timeout"}
```

`session` is present only for a `--session` run. The full reason set:

| reason | written by | means |
|---|---|---|
| `bad-ref` | CLI | the action's value failed its key's charset |
| `lock-timeout` | CLI | the root's lock stayed held for the whole 250 ms wait |
| `lock-unavailable` | CLI | the lockfile could not be opened at all; carries `code`, the errno |
| `deadline` | CLI | the 5 s run budget expired after the lock was taken |
| `unterminated-frontmatter` | CLI | the page opens a `---` fence and never closes it |
| `not-frontmatter` | CLI | the first fence holds prose, not frontmatter lines |
| `not-inline-list` | CLI | the key's value is not a `[...]` flow list (a block list, a scalar, an unclosed bracket) |
| `duplicate-key` | CLI | the frontmatter carries that key twice |
| `bom` | CLI | the page opens with a UTF-8 BOM, which makes the reader see no frontmatter at all |
| `write-failed` | CLI | the read or the atomic write threw |
| `missing-bun` | hook, plugin | `bun` is not on PATH, or the spawn failed |
| `no-session` | hook, plugin | the payload or tool event carried no session id; the plugin records it only for a path that passes its root filter, or, on v2, a relative path with no base directory under the `no-session-dir` rule |
| `bad-session` | hook | the `session_id` was longer than 128 characters or outside `[A-Za-z0-9._-]` |
| `timeout` | plugin | the spawned CLI did not exit within 2 s and was killed |
| `no-session-dir` | plugin (v2) | a relative markdown path with no base directory to resolve it on: neither the session lookup nor the plugin instance's `ctx.location` gave one, a ctx shape 2.4.2 was not seen to produce; `path` is the path as spelled. A path the CLI's skip list names (`index.md`, `CLAUDE.md`, …) is not recorded |

**Not recorded**, because every non-wiki write on the machine reaches them and a
log of those is a log of everything: `not-absolute`, `not-markdown`,
`outside-roots`, `skip-list`, `missing-file`, `bad-args`, and the
`already-stamped` no-op. `--report` still names them.

## Claude Code

`scripts/wiki-stamp-hook.sh`, registered as a `PostToolUse` hook with matcher
`Write|Edit`. Add to `~/.claude/settings.json`, with **this machine's** roots:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Write|Edit",
        "hooks": [
          {
            "type": "command",
            "command": "WIKI_STAMP_ROOTS=\"/Users/rune/source/private/mimir:/Users/rune/source/acme/meadow-kode-wiki\" '/Users/rune/source/private/claude-usage/scripts/wiki-stamp-hook.sh'"
          }
        ]
      }
    ]
  }
}
```

Bash-written pages are not stamped in v1. `NotebookEdit` uses `notebook_path` and
`MultiEdit` carries no path at all; neither is matched.

**There is no `jq` in this hook**, unlike `capture-hook-event.sh`. It is
synchronous on the tool path and fires on every Write and Edit on the machine, so
the whole gate is shell: one `awk` pass for the path — the same extractor the
supacode-managed hooks in `~/.claude/settings.json` use — a `case` against the
roots, and only a match starts `bun`.

**It reads a PREFIX of the payload, not all of it.** `input="$(cat)"` plus an
`awk` pass over the whole payload measured 23 ms on 400 KiB and 199 ms on 4 MiB,
paid on every Write anywhere on the machine. The hook takes the first 8 KiB with
bash's `read -r -d '' -n` and reads the rest only when `file_path` was not in it
(a `content` key ahead of it, say). `read -n` rather than `head -c` is measured,
not stylistic: `head -c 262144` on a PIPE over-reads and discards the overshoot —
49152 bytes vanished between a `head -c` and the `cat` after it — which would
truncate the retry's copy of the payload at an arbitrary byte.

The extractor finds the **first** occurrence of the key name in whatever it has
read, and a `PostToolUse` payload carries `tool_response` beside `tool_input` and
the model's own content inside it. That is safe for two measured reasons, and
neither is key order: `tool_response` spells the path `filePath` (camelCase),
which the literal `"file_path"` never matches, and a `"file_path"` occurring
inside a JSON string is spelled `\"file_path\"` in the payload text, which it
also never matches. `test/wiki-stamp-hook.test.ts` pins that against real
captured `Write` and `Edit` payloads plus a decoy whose `content` comes FIRST.

**The hook's gate is a cost filter, not the rule** — the CLI applies the
authoritative one. It must therefore stay a SUPERSET of the CLI's: it may let
through a path the CLI refuses, never the other way round, because anything it
drops is dropped unrecorded. So the extension match is case-insensitive; each
root and the file's directory are normalised **and resolved** the way the CLI's
`parseRoots` + `realpathSync` pair resolves them, with every root spelling tried
against every file spelling so that resolution can only add a match; and the six
skip-list names are spelled in the shell too — `index.md` and `log.md` are the
two most-written files in either wiki and each paid a `bun` start to be told no.

It is the CLI's two steps in the CLI's order — collapse `.`/`..`/`//`
textually, then follow symlinks — and the order is load-bearing: `/tmp/..` is
`/` to the CLI and therefore a refused root, while `realpath`ing it first gives
`/private` on macOS, a live root over half the disk. Both steps are bash
builtins (a `while` over the segments, then `cd -P` plus `$PWD`): no
`realpath(1)`, no subshell, no fork, and no measurable cost — the seven rows in
the banner are within noise of the same rows against the version that did
neither. The **longest** matching root still wins, so a nested wiki's `index.md`
is still filtered here rather than paying a `bun` start.

One residual is declared rather than fixed: a page that is **itself** a symlink
is matched as spelled, because reading a link needs `readlink(1)` and this gate
has no fork to spend. Such a page costs a `bun` start the CLI then refuses,
which is the safe direction.

A subagent's hooks carry the **parent's** `session_id`, which is the root id the
ledger keys on — so there is nothing to walk on this side.

A path containing a backslash or a double quote is not stamped: the extractor
returns the JSON string body with its escapes intact, and un-escaping it in shell
is more machinery than such a path is worth. **A payload with no path at all is
dropped in silence**, deliberately — a skip record is keyed on the page, and
there is no page. A missing or malformed `session_id` IS recorded, because there
the page is known; the id itself never reaches the record, since escaping
untrusted text into JSON is exactly the machinery this hook does not have.

**Measured on example-laptop (M4 Max), medians of 15 runs**, and stated in one
place — the banner of `scripts/wiki-stamp-hook.sh`. They are measurements, and
nothing asserts them: the millisecond budgets the suite once held (20 ms no-op,
150 ms stamp) failed on shared CI runners. The suite instead traces what the
hook execs, through shims in its fake `bin`: the no-op path runs exactly one
`awk`, over at most an 8 KiB prefix, a stamp runs `awk`, `awk`, `dirname`, `bun`, and on a
4 MiB no-op payload the EXIT trap's drain `cat` receives every byte past the
prefix — so the shell did not read the rest with a builtin either. A trace records
only execs of the shimmed files in the fake `bin` (every tool there except
`bash`); everything else the hook does is unseen.

**The cheap no-op path is a property of `file_path`-first payloads**, which is the
shape Claude Code 2.1.272 emits — both real captured payloads in
`test/fixtures/wiki-stamp/posttooluse-payloads.jsonl` spell `tool_input` as
`{"file_path": …, "content": …}`. A payload whose `content` comes first defeats
the prefix read, so the hook reads the rest and pays a full pass: 123 ms on
4 MiB, against 10 ms for the same payload the other way round (and 199 ms for
the unconditional `$(cat)` this replaced). That path is correctness, not speed.

## opencode

`deploy/opencode-wiki-stamp.js` is one file that both opencode generations load:

| opencode | entry point it calls | hook | tools |
|---|---|---|---|
| v1 (measured on 1.19.0) | `server(input)` | `tool.execute.after(input, output)` | `edit` / `write` / `apply_patch` |
| v2 (measured on 2.4.2) | `setup(ctx)` | `ctx.tool.hook("execute.after", event)` | `edit` / `write` / `patch` |

The operator copies it out of this repo, into either the global plugin
directory or a project-local one:

```bash
cp deploy/opencode-wiki-stamp.js ~/.config/opencode/plugins/      # global
cp deploy/opencode-wiki-stamp.js <project>/.opencode/plugin/      # this project only
```

Both directory spellings are loaded — verified on opencode 1.18.30 by pointing
`XDG_CONFIG_HOME` at a scratch tree holding one plugin under each. v2 loads
`.js` files from `$XDG_CONFIG_HOME/opencode/plugins/` too; the project-local
`<project>/.opencode/plugin/` path is **unverified on v2**.

**The file's only export is one object literal, `export default { id,
setup(ctx), server(input) }`, and that is load-bearing.** 1.19.0 calls
`server()` AND `setup()`, the second time with a reduced ctx that has no
`tool`, `session` or `permission`, so `setup()` returns at once when
`ctx.tool?.hook` is missing; v2 calls only `setup()`. Each generation stamps a
write once. The `id` is load-bearing on 1.19.0: its loader detects a plugin
object by `id`/`server`/`tui`, and a plugin loaded from a path without one is
refused (`Path plugin ${z} must export id`). The file imports nothing from `@opencode/plugin`: v2 resolves it,
1.19.0 does not and drops the whole file silently.

When the default export is not an object with `id`/`server`, v1's loader
treats *every* export as a plugin ("a plugin module exports `default` (or any
named export) of type `Plugin`"). 1.19.0's loader, read out of the binary,
first detects a default object carrying `id`, `server` or `tui`
(`if(J==="detect"&&!("id"in H)&&!("server"in H)&&!("tui"in H))return`); when
it finds one it calls `default.server()` and returns
(`if(X){…Q.push(await X.server(Z,$.options));return}`). Only otherwise does it
walk `Object.values(module)`, taking each function or an object's `server`, and
throw `Plugin export is not a function` on anything else. Measured on 1.18.30,
with the function default the file had then, against a scratch project:

| what the file exports | what happens |
|---|---|
| only `WikiStamp` + `default` (same function) | `POST /session/{id}/shell` → **200**, no plugin errors |
| the four helpers as well | `plugin config hook failed: undefined is not an object (evaluating 'N.config')`, then `POST /session/{id}/shell` → **500 UnknownError** |
| the helpers as one object, or any non-function value | `failed to load plugin … Plugin export is not a function` — the whole plugin is unloaded |

The last row is not a version difference: an object without `server` is
refused on 1.19.0 too. What decides is whether the object carries `server`;
1.19.0 detects the object by any of `id`, `server` or `tui`, and then refuses a
plugin loaded from a path that has no `id`. Whether 1.18.30 loads the file's
current object was not measured: 1.19.0 is the only v1 version measured
loading it. The first
row's named `WikiStamp` function is gone as well. On 1.19.0 it would be
harmless, since an object default with `id`/`server` means the named exports
are never walked, but the single-export rule stays for any loader that falls
back to walking them. So the helpers stay module-private, in that one file, and are tested
through the hooks' behaviour. A sibling module would be worse: everything in a
plugin directory is loaded the same way.

The plugin reads three settings (four with `WIKI_STAMP_STATE_DIR`) from
**`$XDG_CONFIG_HOME/opencode/plugin-settings.json`** first (an empty or
relative `XDG_CONFIG_HOME` is ignored in favour of `$HOME/.config`): one
flat JSON object whose keys are the variable names and whose values are strings.
Other plugins keep their keys in the same file; this one ignores them.

```json
{
  "WIKI_STAMP_BIN": "/Users/rune/source/private/claude-usage/scripts/wiki-stamp.ts",
  "WIKI_STAMP_ROOTS": "/Users/rune/source/private/mimir:/Users/rune/source/acme/meadow-kode-wiki",
  "WIKI_STAMP_BUN": "/Users/rune/.bun/bin/bun"
}
```

`WIKI_STAMP_BUN` is optional and defaults to `bun` on PATH. A key whose value
is missing, empty or not a string falls back to the environment variable of the
same name, and a missing, unreadable or malformed file counts as empty. The file
is read once per edit, write or patch call, and every key of that call comes
from that one read, so an edit applies without restarting opencode.
The plugin hands `WIKI_STAMP_ROOTS` and `WIKI_STAMP_STATE_DIR` down to the CLI
in the child's environment, since the CLI reads them from there.

Why a file: opencode v2 runs every plugin inside ONE shared background server,
which keeps the environment of whatever process started it, and `opencode
service` has no setting for that environment. Measured 2026-11-27: a server
started from a non-interactive shell had no `WIKI_STAMP_*`, and the plugin was
inert (ruling D9, 2026-11-28).

With `WIKI_STAMP_BIN` or `WIKI_STAMP_ROOTS` unset in both places the plugin is
inert.

Its path filter is the same kind of cost filter the shell hook's is, and carries
the same superset rule and the same two steps in the same order: every root is
normalised textually and then `realpath`ed once per value (a memo on the value
of `WIKI_STAMP_ROOTS`, so the sync I/O is not paid per tool call), both
spellings are matched, and a markdown path that misses is retried with its
directory resolved. Its declared residual is the same one: a page that is itself
a symlink.

**The environment fallback: from whatever started the opencode process, and
nothing else.** opencode's config schema has no key that sets variables for its
own process — on 1.18.30 `env` appears only under `provider` (names of credential
variables) and `environment` only under an MCP server. On v1 the shell profile
that starts `opencode` therefore works. On v2 it works only if that shell is the
one that started the shared background server; a later TUI's environment never
reaches the plugin, so on v2 use the settings file. A malformed settings file
is silent: it counts as empty, and with nothing in the server's environment the
plugin is inert without a skip record. An empty value in the file cannot switch
stamping off either: it falls back to the environment. `WIKI_STAMP_BUN` is
worth setting to the output of `command -v bun` for the same reason: opencode
started from a GUI launcher inherits a PATH that a version manager's shim is not
on, and the plugin cannot know which `bun` installed this repo. When it does go
missing, the plugin records `missing-bun` — that record is how the operator finds
out.

Verified against the installed toolchain (@opencode-ai/plugin 1.14.41, opencode
1.18.30), not assumed — the v1 hook:

- `edit` and `write` carry the path as `args.filePath` (camelCase), possibly
  relative — resolved against `PluginInput.directory`.
- `apply_patch` carries no `filePath`. Its result is
  `{title, metadata: {diff, files, diagnostics}, output}`, and each entry of
  `metadata.files` is `{filePath, relativePath, type, patch, movePath?, …}` with
  `filePath` absolute. For `type: "move"` the entry's `filePath` is the OLD path
  and `movePath` the new one, so the stamp goes on `movePath`; a `type: "delete"`
  entry is skipped rather than spending a `bun` start on a file that is gone.
- The tool set is `apply_patch, edit, glob, grep, lsp, plan_exit, question,
  read, skill, todowrite, webfetch, write`. There is no `patch` tool, and
  `server()` does not accept one.
- `input.sessionID` is the **executing** session, so a `task` subagent's own id.
  The plugin therefore walks `parentID` through `client.session.get` to the root
  — the same id the Claude Code side gets for free.

The v2 hook, from events a probe plugin logged on opencode 2.4.2 (2026-11-27):

- One `event` per call: `{tool, sessionID, id (the callID), input, status,
  result | error, …}`. Only `status: "completed"` is stamped.
- `write` and `edit` carry `input.path` — there is no `filePath` — relative or
  absolute. `write`'s result has no `metadata`.
- `edit` and `patch` list what they changed in `result.metadata.files[]`, each
  `{file, status, …}` with `file` **relative to the session's working dir**. A
  patch that moves `m.md` to `moved.md` lists `{file: "moved.md", status:
  "modified"}` — the new name, and no `movePath`. A deleted file is
  `status: "deleted"` and is skipped.
- `ctx.session.get({sessionID})` returns the session itself, with no `{data}`
  wrapper. A child carries `parentID`; a root has no `parentID` key at all. The
  walk to the root is the v1 walk with that lookup swapped in.
- A relative path is resolved against the **executing session's**
  `location.directory`, and against the plugin instance's
  `ctx.location.directory` when the lookup fails or the session has no
  `location`. Measured on 2.4.2 with one `serve` and sessions in `wiki/sub`
  and `repoB`: v2 set up one plugin instance per session directory, with
  `ctx.location.directory` equal to that directory (`wiki/sub`, not the
  directory `serve` started in), and each instance's `execute.after` hook saw
  only the events of sessions in its own directory, whose looked-up
  `location.directory` was the same; a second session in `repoB` reached the
  same instance. The session's directory stays first because a moved session
  could differ from the instance's; that case is not measured.
  A markdown path is checked by its spelling first, so a source edit costs no
  session lookup. When the lookup fails, an absolute page is still stamped with
  the executing id, and a relative one is stamped against the instance
  directory. Only with no directory from either is a relative path recorded,
  as `no-session-dir`.

A page written through the `shell` tool is **not stamped** on v2: only
`write`, `edit` and `patch` are matched, so a page created with a shell
heredoc (`cat > page.md <<EOF`) carries no stamp. (2.4.2 gives gpt models
`patch` in place of `write`/`edit`, and `patch` is stamped.) The same holds on v1, where `server()` matches only
`edit`, `write` and `apply_patch`, and for Bash writes on the Claude Code side.

Run on both binaries in a sandbox on 2026-11-27, with the model delegating the
write to a subagent (`subagent` on v2, `task` on 1.19.0): the page's
`sessions:` gained the ROOT session's `opencode:` id on both, and a logging
`WIKI_STAMP_BUN` shim saw exactly one spawn per write on each.

The spawned CLI is **killed after 2 s** and the kill recorded as `timeout`; it
takes a lock for at most 250 ms and bounds its own run at 5 s, so anything past
two seconds is a process that will not come back, and awaiting it holds the turn
open. A `bun` that will not start at all is recorded as `missing-bun`, the same
name and the same file the shell hook uses.

`WIKI_STAMP_BUN` exists because the plugin runs inside opencode's own compiled
binary: `process.execPath` is opencode, which cannot run a `.ts` file.

## The race with the model, and the staleness guard

`PostToolUse` runs after the write completes and before the next tool call, so
the stamper edits a file the model believes it knows.

**Decision: the stamper never restores the file's mtime.** Restoring it would
suppress the CLI's own re-sync and leave its cached copy stale, which is how an
`Edit` starts failing. Because the stamp acts only when the id is missing, a page
costs at most one re-sync per session.

**Measured on Claude Code 2.1.272** (2026-09-15, a scratch `claude -p` run over a
temp wiki, driving: Write a new page then Edit it; a ranged `Read` with
`offset`/`limit` then an Edit; two Edits on one page in one turn; an Edit of
`index.md`; a Write to an `.html` page; a 3 MB Write to a path outside every
root):

| what was checked | result |
|---|---|
| ids on each markdown page | exactly one, the run's own |
| the `.html` page and `index.md` | untouched, no fence, no `bun` started |
| `Edit` refused as stale | **none** |
| re-sync notices reaching the model | **none** — every post-stamp `Edit` returned the ordinary success message |
| skip records | none |
| lockfiles or temp files left behind | none |

Claude Code 2.1.272 re-reads and re-syncs silently; the version the plan was
written against (2.1.267) was expected to say so out loud. Either way the budget
the stop trigger names — at most one notice per page per session, no refusals —
is met.

## Tests

| file | what it covers |
|---|---|
| `test/wiki-stamp.test.ts` | the path gate and the line upsert for all four keys, plus the shape fixture |
| `test/wiki-stamp-cli.test.ts` | the CLI as a subprocess: exit-0 invariant, atomic write, the lock and its two failure modes, the action flags and `--report` |
| `test/wiki-stamp-hook.test.ts` | the shell hook: the `awk` extractor on real payloads, the gate, the root spellings the CLI accepts (symlinked, `//`, `..`, nested), no-jq, no-bun, the session-id rules, and the cost on the tool path as exec traces (which tools run, how many bytes `awk` and the drain `cat` read) |
| `test/wiki-stamp-plugin.test.ts` | the opencode plugin, both entry points: what it exports and imports, the parent walk, relative paths, `apply_patch` metadata (v1), `setup()` with a fake v2 ctx and with 1.19's reduced one, `patch` metadata and `location.directory` (v2), the spawn's failure records — each asserting a stamp LANDED, or that no `bun` was started |
