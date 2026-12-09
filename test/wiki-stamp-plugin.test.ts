// `deploy/opencode-wiki-stamp.js` — the opencode side of the write-time stamp.
//
// Both hooks are driven DIRECTLY — v1's through `server()` with a fake SDK
// client, v2's through `setup()` with a fake ctx — and every test
// asserts that a stamp LANDED on a real temp page (or that a recording `bun`
// was never started). That is deliberate: the hook swallows every error to keep
// from interrupting a turn, so an exit-0 no-op and a working stamp are
// indistinguishable from the outside. Only the page can tell them apart.
//
// NOTHING BUT THE PLUGIN IS IMPORTED, because nothing but the plugin is
// exported — a loader that walks the exports (1.18.30 did, for a function
// default) loads every named export as a plugin of its own, which broke a whole
// session (see the file's banner, and the load-semantics test at
// the bottom of this one). The path gate, the root split and the parent walk
// are therefore driven through the hooks rather than called.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { cleanupTempDirs, tempDir } from "./capture-env.ts";
import plugin from "../deploy/opencode-wiki-stamp.js";

/** v1's entry point: `server(input)` returns the hooks object. */
const WikiStamp = (input: { client: unknown; directory: string }) => plugin.server(input);

const CLI = join(import.meta.dir, "..", "scripts", "wiki-stamp.ts");
const BUN = Bun.which("bun")!;

afterAll(cleanupTempDirs);

// The plugin reads `$XDG_CONFIG_HOME/opencode/plugin-settings.json` before the
// environment. Point it at an empty dir for the whole file, so this machine's
// real settings can never stand in for a test's variables.
let savedXdg: string | undefined;
beforeAll(() => {
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tempDir("cu-ocstamp-xdg-empty-");
});
afterAll(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
});

/**
 * A `client` whose `session.get` answers from a parent map, exactly as the SDK
 * does: `{ data: { id, parentID? } }`.
 */
function fakeClient(parents: Record<string, string | undefined>) {
  const asked: string[] = [];
  return {
    asked,
    client: {
      session: {
        get: async ({ path }: { path: { id: string } }) => {
          asked.push(path.id);
          return { data: { id: path.id, parentID: parents[path.id] } };
        },
      },
    },
  };
}

type Rig = { root: string; state: string; env: Record<string, string> };

function rig(): Rig {
  const root = tempDir("cu-ocstamp-root-");
  const state = tempDir("cu-ocstamp-state-");
  return {
    root,
    state,
    env: {
      WIKI_STAMP_BIN: CLI,
      WIKI_STAMP_ROOTS: root,
      WIKI_STAMP_STATE_DIR: state,
      WIKI_STAMP_BUN: BUN,
    },
  };
}

/** Run `fn` with the rig's variables in `process.env`, then put the old ones back. */
async function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function page(r: Rig, rel: string, text = "# Page\n\nbody\n"): string {
  const p = join(r.root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
  return p;
}

/** Drive one `tool.execute.after` call with a recording `bun` and return its argv. */
async function stampCalls(
  r: Rig,
  client: unknown,
  input: Record<string, unknown>,
  output: Record<string, unknown> = { title: "t", output: "", metadata: {} },
  envOverrides: Record<string, string | undefined> = {},
): Promise<string[][]> {
  const fake = recordingBun();
  await withEnv({ ...r.env, WIKI_STAMP_BUN: fake.path, ...envOverrides }, async () => {
    const hooks = await WikiStamp({ client, directory: r.root });
    await hooks["tool.execute.after"](input, output);
  });
  return fake.calls();
}

/** The `--file` argument of each spawn, in order. */
const filesOf = (calls: string[][]) => calls.map((c) => c[c.length - 1]);

/** The `--session` argument of the first spawn. */
const refOf = (calls: string[][]) => calls[0]?.[calls[0]!.indexOf("--session") + 1];

describe("the parent walk", () => {
  test("a subagent's session resolves to the ROOT id, in one chain", async () => {
    const r = rig();
    const { client, asked } = fakeClient({ ses_child: "ses_mid", ses_mid: "ses_root" });
    const calls = await stampCalls(r, client, {
      tool: "edit",
      sessionID: "ses_child",
      callID: "c1",
      args: { filePath: page(r, "projects/one.md") },
    });
    expect(refOf(calls)).toBe("opencode:ses_root");
    expect(asked).toEqual(["ses_child", "ses_mid", "ses_root"]);
  });

  test("a cycle and an SDK failure both fall back rather than hang", async () => {
    const r = rig();
    const cyclic = fakeClient({ a: "b", b: "a" });
    const cycled = await stampCalls(r, cyclic.client, {
      tool: "edit",
      sessionID: "a",
      callID: "c1",
      args: { filePath: page(r, "projects/cycle.md") },
    });
    expect(refOf(cycled)).toBe("opencode:b");

    const broken = { session: { get: async () => { throw new Error("no server"); } } };
    const fellBack = await stampCalls(r, broken, {
      tool: "edit",
      sessionID: "ses_solo",
      callID: "c2",
      args: { filePath: page(r, "projects/solo.md") },
    });
    expect(refOf(fellBack)).toBe("opencode:ses_solo");
  });
});

describe("the cheap gate, which must stay a superset of the CLI's", () => {
  test("the root list is split and normalised the way parseRoots splits it", async () => {
    const r = rig();
    const p = page(r, "n/p.MDX");
    const { client } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(
      r,
      client,
      { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: p } },
      undefined,
      { WIKI_STAMP_ROOTS: `/wiki/a/:${r.root}//` },
    );
    expect(filesOf(calls)).toEqual([p]);
  });

  test("an .html page, an outside page and a root's name-alike sibling are all refused", async () => {
    const r = rig();
    const html = page(r, "p.html", "<h1>P</h1>\n");
    const outside = join(tempDir("cu-ocstamp-out-"), "p.md");
    writeFileSync(outside, "# P\n");
    const sibling = join(`${r.root}-scratch`, "p.md");
    const { client } = fakeClient({ ses_root: undefined });
    for (const file of [html, outside, sibling]) {
      const calls = await stampCalls(r, client, {
        tool: "edit",
        sessionID: "ses_root",
        callID: "c1",
        args: { filePath: file },
      });
      expect({ file, calls }).toEqual({ file, calls: [] });
    }
  });

  // A SUPERSET cuts one way: this filter may spend a bun start the CLI then
  // refuses, but a path it drops is dropped UNRECORDED. The CLI `realpath`s
  // every root, so a root reached through a symlink — or spelled with `//` or
  // `..` — is one the CLI accepts and this mirror used to throw away.

  test("an INTERIOR `//` and a `..` in a root do not silently disable the plugin", async () => {
    const r = rig();
    const real = realpathSync(r.root);
    const p = realpathSync(page(r, "projects/two.md"));
    mkdirSync(join(real, "sub"), { recursive: true });
    const { client } = fakeClient({ ses_root: undefined });
    // Spelled, not `join`ed: `join` collapses both of these itself.
    for (const roots of [real.replace(/\/([^/]+)$/, "//$1"), `${real}/sub/..`]) {
      const calls = await stampCalls(
        r,
        client,
        { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: p } },
        undefined,
        { WIKI_STAMP_ROOTS: roots },
      );
      expect({ roots, files: filesOf(calls) }).toEqual({ roots, files: [p] });
    }
  });

  test("a root that NORMALISES to `/` is refused, before resolution can widen it", async () => {
    // Order matters: `/tmp/..` is `/` to the CLI and therefore refused, while
    // `cd -P -- /tmp/..` in the shell gate is `/private` — which would have
    // made every markdown page under it a wiki page while the CLI refused them
    // all. The normalise-then-resolve order is what keeps the gates agreeing.
    //
    // NO SINGLE-POINT MUTATION KILLS THIS, and that is the property rather than
    // a hole: a root of `/` is refused outright AND the prefix test appends a
    // `/`, so a surviving `/` root would glob `//*` and match nothing. Either
    // guard alone suffices. Removing BOTH — the refusal and the trailing slash
    // — does kill it; recorded as a double mutant in the PR body.
    const r = rig();
    const p = page(r, "p.md");
    const { client } = fakeClient({ ses_root: undefined });
    for (const roots of ["/", "//", "/:", "/tmp/..", "/tmp/../.."]) {
      const calls = await stampCalls(
        r,
        client,
        { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: p } },
        undefined,
        { WIKI_STAMP_ROOTS: roots },
      );
      expect({ roots, calls }).toEqual({ roots, calls: [] });
    }
  });

  test("resolving a root does not make an UNRELATED page stampable", async () => {
    const r = rig();
    const real = realpathSync(r.root);
    mkdirSync(join(real, "sub"), { recursive: true });
    const outside = join(realpathSync(tempDir("cu-ocstamp-resolve-out-")), "p.md");
    writeFileSync(outside, "# P\n");
    const { client } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(
      r,
      client,
      { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: outside } },
      undefined,
      { WIKI_STAMP_ROOTS: `${real}/sub/..` },
    );
    expect(calls).toEqual([]);
  });
});

describe("what opencode LOADS out of this file", () => {
  test("the default object is the ONLY export — a named function is loaded as a PLUGIN", async () => {
    // MEASURED on opencode 1.18.30, not inferred from the docs ("a plugin
    // module exports `default` (or any named export) of type `Plugin`"): the
    // loader calls EVERY exported function as `(PluginInput, options)` and
    // pushes the return value into the hooks list. `rootSessionId(client, id)`
    // returns a string — or, called that way, `undefined` — and the next bus
    // event then threw `undefined is not an object (evaluating 'N.config')`,
    // which took out `POST /session/{id}/shell` for the whole session.
    //
    // With an OBJECT default carrying `id`/`server`, 1.19.0 calls only
    // `default.server()` and never walks the named exports, so a leftover named
    // function would be ignored there. The single-export rule stays for any
    // loader that falls back to walking every export (1.18.30 did).
    const mod = await import("../deploy/opencode-wiki-stamp.js");
    expect(Object.keys(mod)).toEqual(["default"]);
    const d = mod.default as Record<string, unknown>;
    expect(Object.keys(d).sort()).toEqual(["id", "server", "setup"]);
    expect(typeof d.id).toBe("string");
    expect(typeof d.setup).toBe("function");
    expect(typeof d.server).toBe("function");
  });

});

/** A `bun` that records its argv instead of running the CLI. */
function recordingBun(): { path: string; calls: () => string[][] } {
  const dir = tempDir("cu-ocstamp-fakebun-");
  const log = join(dir, "calls.txt");
  const path = join(dir, "bun");
  writeFileSync(
    path,
    `#!/bin/bash\nprintf '%s\\t' "$@" >> ${JSON.stringify(log)}\nprintf '\\n' >> ${JSON.stringify(log)}\nexit 0\n`,
  );
  chmodSync(path, 0o755);
  return {
    path,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => l.split("\t").filter((s) => s !== ""))
        : [],
  };
}

function records(r: Rig): Record<string, string>[] {
  const f = join(r.state, "wiki-stamp-skipped.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, string>);
}

describe("apply_patch entries that are not plain edits", () => {
  test("a `move` entry stamps the NEW path, not the one that no longer exists", async () => {
    const r = rig();
    const moved = page(r, "projects/new-name.md");
    const fake = recordingBun();
    const { client } = fakeClient({ ses_root: undefined });
    await withEnv({ ...r.env, WIKI_STAMP_BUN: fake.path }, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "apply_patch", sessionID: "ses_root", callID: "c1", args: {} },
        {
          title: "apply_patch",
          output: "",
          metadata: {
            files: [
              {
                type: "move",
                filePath: join(r.root, "projects", "old-name.md"),
                movePath: moved,
                relativePath: "projects/new-name.md",
              },
            ],
          },
        },
      );
    });
    expect(fake.calls().map((c) => c[c.length - 1])).toEqual([moved]);
  });

});

// ---------------------------------------------------------------------------
// opencode v2 (2.4.2): `setup(ctx)` registers `ctx.tool.hook("execute.after")`.
// The event and session shapes below are the ones a probe plugin logged on a
// real 2.4.2 run (see the plugin's banner), not the SDK's types.
// ---------------------------------------------------------------------------

type V2Session = { parentID?: string; directory: string };

/**
 * A v2 ctx whose `session.get({sessionID})` answers with the session object
 * itself — no `{data}` — and, like 2.4.2, leaves the `parentID` KEY out of a
 * root session rather than setting it to undefined. `location` is the plugin
 * instance's directory: by default one no page lives under, so a relative path
 * resolved against it instead of the session's directory misses. `null` leaves
 * `location` out of the ctx.
 */
function fakeV2Ctx(sessions: Record<string, V2Session>, location?: string | null) {
  const asked: string[] = [];
  const answered: Record<string, unknown>[] = [];
  let handler: ((event: Record<string, unknown>) => Promise<void>) | null = null;
  const ctx = {
    ...(location === null ? {} : { location: { directory: location ?? tempDir("cu-ocstamp-v2-pluginloc-") } }),
    tool: {
      hook: async (name: string, fn: (event: Record<string, unknown>) => Promise<void>) => {
        if (name === "execute.after") handler = fn;
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        asked.push(sessionID);
        const s = sessions[sessionID];
        if (!s) throw new Error(`no session ${sessionID}`);
        const out: Record<string, unknown> = { id: sessionID, location: { directory: s.directory } };
        if (s.parentID !== undefined) out.parentID = s.parentID;
        answered.push(out);
        return out;
      },
    },
  };
  return { ctx, asked, answered, hasHandler: () => handler !== null, after: (e: Record<string, unknown>) => handler!(e) };
}

/** A completed v2 `execute.after` event. */
function v2Event(tool: string, sessionID: string, input: Record<string, unknown>, files?: { file: string; status: string }[]) {
  return {
    tool,
    sessionID,
    id: "toolu_1",
    messageID: "msg_1",
    agent: "build",
    codemode: false,
    input,
    status: "completed",
    result: files ? { output: "", content: [], metadata: { files } } : { output: "", content: [] },
  };
}

/** Run `setup()` on the fake ctx, then fire each event through the registered hook. */
async function runV2(env: Record<string, string | undefined>, fake: ReturnType<typeof fakeV2Ctx>, events: Record<string, unknown>[]) {
  await withEnv(env, async () => {
    await plugin.setup(fake.ctx);
    expect(fake.hasHandler()).toBe(true);
    for (const e of events) await fake.after(e);
  });
}

const STAMPED = (id: string, body = "# Page\n\nbody\n") => `---\nsessions: [opencode:${id}]\n---\n${body}`;

describe("v2: setup() and execute.after", () => {
  test("write, edit and patch stamp, with RELATIVE paths resolved against the session's location.directory", async () => {
    const r = rig();
    const wrote = page(r, "projects/wrote.md");
    const edited = page(r, "projects/edited.mdx");
    const patched = page(r, "projects/patched.md");
    const moved = page(r, "projects/moved.md");
    const html = page(r, "projects/patched.html", "<h1>P</h1>\n");
    // On disk although the event calls it deleted, so a stamp that ignored
    // `status` would land on it — the only way to see the skip from the page.
    const gone = page(r, "projects/gone.md");
    const fake = fakeV2Ctx({ ses_root: { directory: join(r.root, "projects") } });
    await runV2(r.env, fake, [
      // write: no metadata at all, only input.path.
      v2Event("write", "ses_root", { path: "wrote.md", content: "x" }),
      // edit: input.path AND metadata.files name the same file.
      v2Event("edit", "ses_root", { path: "edited.mdx", oldString: "a", newString: "b" }, [
        { file: "edited.mdx", status: "modified" },
      ]),
      // patch: no input.path; a move lists the NEW name, a delete is skipped.
      v2Event("patch", "ses_root", { patchText: "*** Begin Patch\n" }, [
        { file: "patched.md", status: "modified" },
        { file: "moved.md", status: "modified" },
        { file: "patched.html", status: "added" },
        { file: "gone.md", status: "deleted" },
      ]),
    ]);
    for (const p of [wrote, edited, patched, moved]) expect({ p, text: readFileSync(p, "utf8") }).toEqual({ p, text: STAMPED("ses_root") });
    expect(readFileSync(html, "utf8")).toBe("<h1>P</h1>\n");
    expect(readFileSync(gone, "utf8")).toBe("# Page\n\nbody\n");
    expect(existsSync(join(r.state, "wiki-stamp-skipped.jsonl"))).toBe(false);
  });

  test("a CHILD session's write stamps the ROOT session's id", async () => {
    const r = rig();
    const p = page(r, "projects/sub.md");
    const fake = fakeV2Ctx({
      ses_child: { parentID: "ses_root", directory: r.root },
      ses_root: { directory: r.root },
    });
    await runV2(r.env, fake, [v2Event("write", "ses_child", { path: "projects/sub.md" })]);
    expect(readFileSync(p, "utf8")).toBe(STAMPED("ses_root"));
    expect(fake.asked).toEqual(["ses_child", "ses_root"]);
  });

  test("setup() with 1.19.0's reduced ctx (no tool, session or permission) returns without throwing", async () => {
    // 1.19.0 calls server() AND setup(); its setup ctx carries options, agent,
    // aisdk, catalog, command, integration, plugin, reference and skill only.
    // Two guards keep this green, deliberately: the `ctx.tool?.hook` check and
    // the try around the registration. Either alone suffices, so no single
    // mutation kills this test.
    const reduced = { options: {}, agent: {}, aisdk: {}, catalog: {}, command: {}, integration: {}, plugin: {}, reference: {}, skill: {} };
    expect(await plugin.setup(reduced)).toBeUndefined();
    expect(await plugin.setup({ ...reduced, tool: {} })).toBeUndefined();
    expect(await plugin.setup(undefined)).toBeUndefined();
  });

  test("a failed, non-edit or v1-named call does nothing and costs no session lookup", async () => {
    const r = rig();
    const p = page(r, "projects/untouched.md");
    const fake = fakeV2Ctx({ ses_root: { directory: r.root } });
    const bun = recordingBun();
    await runV2({ ...r.env, WIKI_STAMP_BUN: bun.path }, fake, [
      { ...v2Event("edit", "ses_root", { path: p }), status: "error", result: undefined, error: { message: "x" } },
      v2Event("shell", "ses_root", { command: `touch ${p}`, path: p }),
      v2Event("apply_patch", "ses_root", { path: p }),
      v2Event("edit", "ses_root", { path: join(r.root, "src.ts") }, [{ file: "src.ts", status: "modified" }]),
    ]);
    expect(bun.calls()).toEqual([]);
    expect(fake.asked).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe("# Page\n\nbody\n");
  });

  test("a failed session lookup stamps an absolute page with the executing id and a relative one against the instance directory", async () => {
    const r = rig();
    const abs = page(r, "projects/abs.md");
    const rel = page(r, "projects/rel.md");
    const fake = fakeV2Ctx({}, join(r.root, "projects")); // every get() throws
    await runV2(r.env, fake, [
      v2Event("write", "ses_lost", { path: abs }),
      v2Event("write", "ses_lost", { path: "rel.md" }),
    ]);
    expect(readFileSync(abs, "utf8")).toBe(STAMPED("ses_lost"));
    expect(readFileSync(rel, "utf8")).toBe(STAMPED("ses_lost"));
    expect(records(r)).toEqual([]);
  });

  test("a v2 write with no sessionID stamps nothing and records the page as no-session", async () => {
    const r = rig();
    const p = page(r, "projects/nosid.md");
    const q = page(r, "projects/emptysid.md");
    const fake = fakeV2Ctx({}, join(r.root, "projects"));
    const { sessionID: _drop, ...noSid } = v2Event("write", "x", { path: p });
    await runV2(r.env, fake, [noSid, v2Event("write", "", { path: q }), v2Event("write", "", { path: "emptysid.md" })]);
    expect(readFileSync(p, "utf8")).toBe("# Page\n\nbody\n");
    expect(readFileSync(q, "utf8")).toBe("# Page\n\nbody\n");
    expect(records(r)).toEqual([
      { at: expect.any(String), path: p, reason: "no-session" },
      { at: expect.any(String), path: q, reason: "no-session" },
      { at: expect.any(String), path: q, reason: "no-session" },
    ]);
    expect(fake.asked).toEqual([]);
  });

});

// ---------------------------------------------------------------------------
// Settings: `$XDG_CONFIG_HOME/opencode/plugin-settings.json` first, then the
// environment (ruling D9). v2 runs every plugin in one shared server whose
// environment is whatever started it, so the file is the reliable channel.
// ---------------------------------------------------------------------------

/** An XDG config dir holding `contents` (an object, or raw text) as plugin-settings.json. */
function settingsHome(contents: Record<string, unknown> | string): { xdg: string; write: (c: Record<string, unknown> | string) => void } {
  const xdg = tempDir("cu-ocstamp-xdg-");
  mkdirSync(join(xdg, "opencode"), { recursive: true });
  const write = (c: Record<string, unknown> | string) =>
    writeFileSync(join(xdg, "opencode", "plugin-settings.json"), typeof c === "string" ? c : JSON.stringify(c));
  write(contents);
  return { xdg, write };
}

const NO_ENV = { WIKI_STAMP_BIN: undefined, WIKI_STAMP_ROOTS: undefined, WIKI_STAMP_BUN: undefined, WIKI_STAMP_STATE_DIR: undefined };

describe("settings: plugin-settings.json before the environment", () => {
  test("the file alone (no WIKI_STAMP_* in the environment) activates v2 and v1, state dir included", async () => {
    const r = rig();
    const { xdg } = settingsHome({ ...r.env, OTHER_PLUGIN_KEY: "ignored" });
    const v2Page = page(r, "projects/file-v2.md");
    const v1Page = page(r, "projects/file-v1.md");
    const nosid = page(r, "projects/file-nosid.md");
    const fake = fakeV2Ctx({ ses_child: { directory: r.root, parentID: "ses_root" }, ses_root: { directory: r.root } });
    await runV2({ ...NO_ENV, XDG_CONFIG_HOME: xdg }, fake, [
      v2Event("write", "ses_child", { path: v2Page }),
      v2Event("write", "", { path: nosid }),
    ]);
    const { client } = fakeClient({ ses_root: undefined });
    await withEnv({ ...NO_ENV, XDG_CONFIG_HOME: xdg }, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: v1Page } },
        { title: "edit", output: "", metadata: {} },
      );
    });
    expect(readFileSync(v2Page, "utf8")).toBe(STAMPED("ses_root"));
    expect(readFileSync(v1Page, "utf8")).toBe(STAMPED("ses_root"));
    // WIKI_STAMP_STATE_DIR came from the file too: the skip landed in r.state.
    expect(records(r)).toEqual([{ at: expect.any(String), path: nosid, reason: "no-session" }]);
  });

  test("the file's value beats the environment's, key by key", async () => {
    const r = rig();
    const p = page(r, "projects/beats.md");
    const fileBun = recordingBun();
    const envBun = recordingBun();
    // The environment's roots miss the page, and its bun and CLI are different ones.
    const { xdg } = settingsHome({ WIKI_STAMP_BIN: CLI, WIKI_STAMP_ROOTS: r.root, WIKI_STAMP_BUN: fileBun.path });
    const fake = fakeV2Ctx({ ses_root: { directory: r.root } });
    await runV2(
      {
        ...r.env,
        WIKI_STAMP_BIN: "/env/only/wiki-stamp.ts",
        WIKI_STAMP_ROOTS: tempDir("cu-ocstamp-elsewhere-"),
        WIKI_STAMP_BUN: envBun.path,
        XDG_CONFIG_HOME: xdg,
      },
      fake,
      [v2Event("write", "ses_root", { path: p })],
    );
    expect(filesOf(fileBun.calls())).toEqual([p]);
    expect(fileBun.calls()[0]?.[0]).toBe(CLI);
    expect(envBun.calls()).toEqual([]);
  });

  test("a malformed or non-object file falls back to the environment and never throws", async () => {
    for (const bad of ["{not json", "[\"WIKI_STAMP_ROOTS\"]", "null", "\"/a:/b\"", ""]) {
      const r = rig();
      const p = page(r, "projects/malformed.md");
      const { xdg } = settingsHome(bad);
      const fake = fakeV2Ctx({ ses_root: { directory: r.root } });
      await runV2({ ...r.env, XDG_CONFIG_HOME: xdg }, fake, [v2Event("write", "ses_root", { path: p })]);
      expect({ bad, text: readFileSync(p, "utf8") }).toEqual({ bad, text: STAMPED("ses_root") });
    }
  });

});

describe("settings: where the file lives, and what reaches the CLI", () => {

  test("with XDG_CONFIG_HOME empty or unset the file is read from $HOME/.config", async () => {
    for (const xdgValue of ["", undefined]) {
      const r = rig();
      const p = page(r, "projects/home-default.md");
      const home = tempDir("cu-ocstamp-home-");
      mkdirSync(join(home, ".config", "opencode"), { recursive: true });
      writeFileSync(join(home, ".config", "opencode", "plugin-settings.json"), JSON.stringify(r.env));
      const fake = fakeV2Ctx({ ses_root: { directory: r.root } });
      await runV2({ ...NO_ENV, HOME: home, XDG_CONFIG_HOME: xdgValue }, fake, [v2Event("write", "ses_root", { path: p })]);
      expect({ xdgValue, text: readFileSync(p, "utf8") }).toEqual({ xdgValue, text: STAMPED("ses_root") });
    }
  });

  test("a RELATIVE XDG_CONFIG_HOME is ignored in favour of $HOME/.config", async () => {
    const r = rig();
    const p = page(r, "projects/rel-xdg.md");
    const homeBun = recordingBun();
    const decoyBun = recordingBun();
    const home = tempDir("cu-ocstamp-home-");
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    writeFileSync(join(home, ".config", "opencode", "plugin-settings.json"), JSON.stringify({ ...r.env, WIKI_STAMP_BUN: homeBun.path }));
    // A real settings file the relative value DOES reach from the cwd, so
    // honouring it would be visible rather than merely a missing file.
    const decoy = settingsHome({ ...r.env, WIKI_STAMP_BUN: decoyBun.path }).xdg;
    const rel = relative(process.cwd(), decoy);
    expect(isAbsolute(rel)).toBe(false);
    const fake = fakeV2Ctx({ ses_root: { directory: r.root } });
    await runV2({ ...NO_ENV, HOME: home, XDG_CONFIG_HOME: rel }, fake, [v2Event("write", "ses_root", { path: p })]);
    expect(filesOf(homeBun.calls())).toEqual([p]);
    expect(decoyBun.calls()).toEqual([]);
  });
});

