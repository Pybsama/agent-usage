#!/bin/bash
# Stamp a wiki page with the session that just wrote it.
#
# Registered as a Claude Code `PostToolUse` hook with matcher `Write|Edit`:
#
#   WIKI_STAMP_ROOTS="/Users/rune/source/private/mimir:/Users/rune/source/acme/meadow-kode-wiki" \
#     '/Users/rune/source/private/claude-usage/scripts/wiki-stamp-hook.sh'
#
# `docs/wiki-stamp.md` has the settings.json block, the opencode half, and what
# the CLI was measured doing to an open editing session.
#
# ############################################################################
# # THE EXIT-CODE INVARIANT. THIS SCRIPT MUST ALWAYS EXIT 0.                 #
# ############################################################################
#
# The same invariant `capture-hook-event.sh` states in its own banner, for the
# same reason: settings.json is host-global, so a hook that exits non-zero on
# one machine's every tool call takes out every session on it — including the
# one needed to remove the hook. The EXIT trap first, `exec >/dev/null` second,
# because a hook that PRINTS is a hook that talks to the model.
#
# WHY THERE IS NO `jq` HERE, unlike capture-hook-event.sh. This hook is
# synchronous on the tool path and fires on every Write and Edit on the machine,
# the overwhelming majority of which are source files in some repo that is not a
# wiki. So the whole gate is shell: one `awk` pass for the path, a `case` against
# the roots, and only a match spends a process on `bun`.
#
# THE ONE PLACE THE NUMBERS LIVE. Measured on example-laptop (M4 Max),
# 2026-09-15, medians of 15 runs each, all in one pass — nothing asserts these;
# the test suite traces which tools the hook execs and how many bytes they read:
#
#   bare `bash -c :`                       1.6 ms
#   `bun -e 1`                             8.0 ms
#   hook, no-op path (2 KiB payload)       6.0 ms
#   hook, no-op path (4 MiB payload)       9.8 ms   <- `file_path` FIRST
#   hook, 4 MiB payload, CONTENT first   123.1 ms   <- the prefix read misses
#   hook, .md outside every root           5.7 ms   <- pays the whole root walk
#   hook, uncontended stamp               26.2 ms
#
# THE 4 MiB NO-OP NUMBER IS FOR A `file_path`-FIRST PAYLOAD, which is the shape
# Claude Code 2.1.272 emits: both REAL captured payloads in
# `test/fixtures/wiki-stamp/posttooluse-payloads.jsonl` spell `tool_input` as
# `{"file_path": …, "content": …}` (the third, content-first, is synthetic). A
# content-first payload defeats the prefix read, so the hook reads the rest and
# pays a full pass — 121.2 ms on 4 MiB, against the 199 ms an unconditional
# `$(cat)` cost. That path is correctness, not speed, and is allowed to be slow.
#
# THE NORMALISATION AND RESOLUTION BELOW ARE FREE at this resolution, which is
# why they are builtins. The same seven rows against 32e1a6e — which normalised
# nothing past a trailing slash and resolved nothing — read 1.4 / 7.7 / 5.8 /
# 10.6 / 123.2 / 5.4 / 27.3 ms on the same pass. Every difference is inside the
# run-to-run spread of a process spawn.
#
# HOW MUCH OF THE PAYLOAD IS READ, and why it is not all of it. `input="$(cat)"`
# plus an `awk` pass over the whole thing cost 23 ms on a 400 KiB payload and
# 199 ms on a 4 MiB one — paid on every Write anywhere on the machine, wiki or
# not. So the first read takes a PREFIX and the rest is read only when the
# prefix did not carry `file_path` (a `content` key ahead of it, say).
#
# `read -r -d '' -n` rather than `head -c`, and that is measured, not stylistic:
# `head -c 262144` on a PIPE over-reads and DISCARDS the overshoot — 49152 bytes
# vanished between a `head -c 262144` and the `cat` after it (macOS, 4 MiB
# payload), which would truncate the retry's copy of the payload at an arbitrary
# byte. bash's `read -n` never consumes past its count; a prefix plus the
# remainder reassembled `cmp`-identical to the input. It is a builtin, so the
# prefix costs no process at all: 8 KiB of a 4 MiB payload measured 2.6 ms over
# a bare shell, where the 4 MiB `cat` alone measured 89 ms.
#
# THE AWK EXTRACTOR is the same program the supacode-managed hooks in
# ~/.claude/settings.json use (lines 55 and 220 there): scan the payload for
# `"<key>"`, skip whitespace and the colon, and read the following JSON string
# without decoding escapes. It finds the FIRST occurrence of the key name in the
# payload — and a PostToolUse payload carries `tool_response` beside
# `tool_input`, plus whatever the model just wrote.
#
# WHY THAT IS SAFE, measured rather than assumed. `tool_response` spells the
# path `filePath` (camelCase), which the literal `"file_path"` never matches. And
# a `"file_path"` occurring INSIDE the written content is spelled
# `\"file_path\"` in the payload text — also not a match, because the extractor
# looks for a bare `"file_path"`. So the first hit is the real key wherever it
# sits in `tool_input`; `test/wiki-stamp-hook.test.ts` pins that with a decoy
# payload whose `content` comes FIRST. (The earlier claim — that safety came
# from `file_path` preceding `content` — was a decoy: the test passed with the
# keys reordered.)
#
# WHAT IT REFUSES TO PARSE: a path containing a backslash or a double quote. The
# extractor hands back the JSON string body with its escapes intact, and
# un-escaping it correctly in shell is more machinery than a path no wiki has is
# worth. Such a path is simply not stamped, and nothing is recorded — there is
# no trustworthy path to record it against.
#
# WHAT IS RECORDED AND WHAT IS NOT. A payload with NO path at all is dropped in
# silence, deliberately: a skip record is keyed on the page, and there is no
# page. A missing or malformed `session_id` IS recorded (`no-session`,
# `bad-session`), because there the page is known and an unstamped page is
# otherwise indistinguishable from an unedited one. The id itself never reaches
# the record: escaping untrusted text into JSON is exactly the machinery this
# hook does not have.
#
# THE GATE HERE IS A COST FILTER, NOT THE RULE. `scripts/wiki-stamp.ts` applies
# the authoritative one. This one must therefore be a SUPERSET of it — it may
# let through a path the CLI refuses, never the other way round, because
# anything it drops is dropped unrecorded. That is why the extension match is
# case-insensitive (the CLI lowercases), why each root AND the file's directory
# are normalised and RESOLVED the way the CLI's `parseRoots` + `realpathSync`
# pair resolves them — every root spelling tried against every file spelling, so
# resolution can only add — and why the skip-list `case` spells the same six
# names.
#
# ONE RESIDUAL, declared: a page that is ITSELF a symlink is classified by the
# path as spelled, because reading a link needs `readlink(1)` and this gate has
# no fork to spend. `<root>/link.md -> /outside/x.md` therefore spends a bun
# start the CLI then refuses (the safe direction), and an outside link INTO a
# root is not stamped.
set -euo pipefail

# `$0` before anything can move the cwd: the root loop below `cd`s (and puts the
# cwd back), and a relative `$0` resolved afterwards would name the wrong file.
self="$0"
case "$self" in
  /*) ;;
  *) self="$PWD/$self" ;;
esac
# `cd` consults CDPATH for a relative argument and PRINTS what it chose. Every
# `cd` here takes an absolute path, so this is belt and braces — but the cost is
# one assignment and the failure would be silent.
CDPATH=

# The remainder of stdin is drained on the way out, so the writer on the other
# end of the pipe never sees EPIPE mid-payload. Nothing to drain until the
# prefix read below starts, hence the initial 1.
payload_complete=1
# shellcheck disable=SC2329  # invoked indirectly, by the EXIT trap below
finish() {
  if [ "$payload_complete" != 1 ]; then
    cat >/dev/null 2>&1 || true
  fi
  exit 0
}
#
# The signals as well as EXIT: bash runs an EXIT trap after a signal only when
# that signal is itself trapped, so a cancelled turn (SIGINT/SIGTERM) or a
# closed terminal (SIGHUP) would otherwise leave the hook with a non-zero
# signal status. Trapping PIPE is safe here — measured on bash 3.2: the trap is
# NOT inherited by the `printf | awk` command substitutions below, so it cannot
# turn a broken pipe into a silently empty extraction.
trap finish EXIT INT TERM HUP PIPE
exec >/dev/null 2>&1

roots="${WIKI_STAMP_ROOTS:-}"
[ -n "$roots" ] || exit 0

# The extractor, spelled once and used for both keys. Single-quoted on purpose:
# `$0` and `$1` below are awk's fields, not the shell's.
# shellcheck disable=SC2016
awk_fv='function ws(c){return c==" "||c=="\t"||c=="\n"||c=="\r"}function fv(s,key,  p,i,n,c,o,e){p="\""key"\"";i=index(s,p);if(i==0)return "";i+=length(p);n=length(s);while(i<=n){if(ws(substr(s,i,1)))i++;else break}if(substr(s,i,1)!=":")return "";i++;while(i<=n){if(ws(substr(s,i,1)))i++;else break}if(substr(s,i,1)!="\"")return "";i++;o="";e=0;while(i<=n){c=substr(s,i,1);if(e){o=o c;e=0;i++;continue}if(c=="\\"){o=o c;e=1;i++;continue}if(c=="\""){break}o=o c;i++}return o}{d=d $0}END{n=split(keys,ks,",");v="";for(j=1;j<=n;j++){v=fv(d,ks[j]);if(v!="")break}if(length(v)>budget+0)v=substr(v,1,budget+0);printf "%s",v}'

PREFIX_BYTES=8192
payload_complete=0
input=""
IFS= read -r -d '' -n "$PREFIX_BYTES" input || true
if [ "${#input}" -lt "$PREFIX_BYTES" ]; then payload_complete=1; fi

read_rest() {
  if [ "$payload_complete" = 1 ]; then return 0; fi
  input="$input$(cat)"
  payload_complete=1
}

# The budget is the CLI's own ceiling PLUS room to see that it was exceeded: an
# id cut to the limit would be stamped as a session that never existed.
extract() { # $1 key, $2 budget
  printf '%s' "$input" | LC_ALL=C awk -v keys="$1" -v budget="$2" "$awk_fv"
}

record() { # $1 reason, $2 session ref (may be empty)
  local state ts
  state="${WIKI_STAMP_STATE_DIR:-${HOME:-}/.local/state/claude-usage}"
  mkdir -p "$state" 2>/dev/null || return 0
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if [ -n "$2" ]; then
    printf '{"at":"%s","session":"%s","path":"%s","reason":"%s"}\n' \
      "$ts" "$2" "$fp" "$1" >> "$state/wiki-stamp-skipped.jsonl" 2>/dev/null || return 0
  else
    printf '{"at":"%s","path":"%s","reason":"%s"}\n' \
      "$ts" "$fp" "$1" >> "$state/wiki-stamp-skipped.jsonl" 2>/dev/null || return 0
  fi
}

fp="$(extract file_path 4096)"
if [ -z "$fp" ]; then
  read_rest
  fp="$(extract file_path 4096)"
fi
[ -n "$fp" ] || exit 0
case "$fp" in
  *\\*|*\"*) exit 0 ;;
esac

# The extension gate, ahead of everything else: an `.html` page is out of
# contract entirely. Case-insensitive, because the CLI lowercases before it
# compares and both wikis live on a case-insensitive filesystem.
shopt -s nocasematch
case "$fp" in
  *.md|*.mdx) ;;
  *) shopt -u nocasematch; exit 0 ;;
esac
shopt -u nocasematch

# `PATH`-style `:` list, walked without bash arrays so shellcheck and dash agree.
# Trimmed, non-absolute entries dropped, then put through the CLI's OWN two
# steps in the CLI's own order: `normalizeAbsPath` textually (`norm_abs` below),
# then `realpathSync` (`cd -P` below).
#
# BOTH STEPS, because the CLI does both — and a purely textual test here DROPS,
# unrecorded, pages the CLI stamps: a root spelled `<root>//sub` or
# `<root>/sub/..`, a root reached through a symlink, and a page whose path goes
# through one. Unrecorded is the one direction this gate may not take.
#
# `cd -P` plus `$PWD` does the second step with BUILTINS: no `realpath(1)`, no
# subshell, no fork. The cwd is put back afterwards, and `$0` is made absolute at
# the top of the file so nothing downstream depends on it.
#
# Each root spelling is tried against each file spelling, so the gate stays a
# SUPERSET: a raw pair that matched keeps matching, and the resolved spellings
# only add. A root that cannot be entered keeps its normalised spelling; one
# that RESOLVES to `/` is refused for the same reason a normalised `/` is.
#
# The LONGEST match wins, so nested roots (`<outer>:<outer>/inner`) resolve the
# same way the CLI resolves them and the skip list below is the inner wiki's.
matched=""
matched_fp=""
start_dir="$PWD"

# Sets `norm_out` to "$1" with `.`, `..` and repeated separators collapsed —
# exactly what `normalizeAbsPath` does, and TEXTUALLY, before any symlink is
# followed. The order is load-bearing rather than tidy: `/tmp/..` is `/` to the
# CLI, while `cd -P -- /tmp/..` on macOS is `/private`, because `/tmp` is a
# symlink. Resolving first would quietly turn a root the CLI refuses into a live
# root covering half the disk. A global instead of a return value because a
# command substitution is a fork, and this runs on every markdown write.
norm_abs() {
  local rest="$1" seg
  norm_out=""
  while [ -n "$rest" ]; do
    case "$rest" in
      */*) seg="${rest%%/*}"; rest="${rest#*/}" ;;
      *)   seg="$rest";       rest="" ;;
    esac
    case "$seg" in
      ""|.) ;;
      ..) norm_out="${norm_out%/*}" ;;
      *)  norm_out="$norm_out/$seg" ;;
    esac
  done
  [ -n "$norm_out" ] || norm_out="/"
}

# Record `$1` as the matching root for the file spelling `$2`. `"$1"` is quoted
# inside the pattern, so the root is matched literally and only the `/*` globs.
try_root() {
  case "$2" in
    "$1"/*) if [ "${#1}" -gt "${#matched}" ]; then matched="$1"; matched_fp="$2"; fi ;;
  esac
}

fp_real=""
fp_dir="${fp%/*}"
[ -n "$fp_dir" ] || fp_dir="/"
if cd -P -- "$fp_dir" 2>/dev/null; then
  fp_real="$PWD/${fp##*/}"
  cd -- "$start_dir" 2>/dev/null || true
fi
[ "$fp_real" != "$fp" ] || fp_real=""

rest="$roots"
while [ -n "$rest" ]; do
  case "$rest" in
    *:*) root="${rest%%:*}"; rest="${rest#*:}" ;;
    *)   root="$rest";       rest="" ;;
  esac
  root="${root#"${root%%[![:space:]]*}"}"
  root="${root%"${root##*[![:space:]]}"}"
  [ -n "$root" ] || continue
  case "$root" in
    /*) ;;
    *) continue ;;
  esac
  norm_abs "$root"
  root="$norm_out"
  # `/` REFUSED, before and after normalisation. Left in, `${root%/}` turned it
  # into the empty string and `case "$fp" in ""/*)` is `/*`, which matches every
  # absolute path on the machine.
  [ "$root" != "/" ] || continue
  real=""
  if cd -P -- "$root" 2>/dev/null; then
    real="$PWD"
    cd -- "$start_dir" 2>/dev/null || true
  fi
  [ "$real" != "/" ] && [ "$real" != "$root" ] || real=""
  for cand in "$root" "$real"; do
    [ -n "$cand" ] || continue
    try_root "$cand" "$fp"
    [ -z "$fp_real" ] || try_root "$cand" "$fp_real"
  done
done
[ -n "$matched" ] || exit 0

# The skip list, as a cost filter. `index.md` and `log.md` are the two
# most-written files in either wiki and each paid a `bun` start to be told no.
# Relative to the SPELLING that matched, so a resolved match gives a resolved
# rel — the same one the CLI computes.
rel="${matched_fp#"$matched"/}"
shopt -s nocasematch
case "$rel" in
  index.md|log.md|plans/index.md|archive/index.md|overview.md|claude.md)
    shopt -u nocasematch; exit 0 ;;
esac
shopt -u nocasematch

sid="$(extract session_id 4096)"
if [ -z "$sid" ]; then
  read_rest
  sid="$(extract session_id 4096)"
fi
if [ -z "$sid" ]; then
  record "no-session" ""
  exit 0
fi
# The id becomes a value in a YAML flow list, so the charset and the length that
# keep it from splitting into two entries — or from being TRUNCATED into a
# different session's id — are checked here as well as in the CLI.
if [ "${#sid}" -gt 128 ]; then
  record "bad-session" ""
  exit 0
fi
case "$sid" in
  *[!A-Za-z0-9._-]*) record "bad-session" ""; exit 0 ;;
esac

# A SUBAGENT'S HOOK CARRIES THE PARENT'S `session_id` (docs/live-hooks.md), which
# is the root id the ledger keys on — so there is nothing to walk on this side.
ref="claude-code:$sid"

bun="$(command -v bun 2>/dev/null || true)"
if [ -z "$bun" ]; then
  # Recorded rather than dropped: a machine whose PATH loses bun stops stamping
  # silently otherwise, and an unstamped page is indistinguishable from an
  # unedited one. Same file and same shape the CLI writes.
  record "missing-bun" "$ref"
  exit 0
fi

here="$(cd -- "$(dirname "$self")" && pwd)"
"$bun" "$here/wiki-stamp.ts" --session "$ref" --file "$fp"
exit 0
