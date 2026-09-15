// `deploy/opencode-wiki-stamp.js` — the opencode side of the write-time stamp.
//
// The exported hook is driven DIRECTLY, with a fake SDK client, and every test
// asserts that a stamp LANDED on a real temp page (or that a recording `bun`
// was never started). That is deliberate: the hook swallows every error to keep
// from interrupting a turn, so an exit-0 no-op and a working stamp are
// indistinguishable from the outside. Only the page can tell them apart.
//
// NOTHING BUT THE PLUGIN IS IMPORTED, because nothing but the plugin is
// exported — opencode loads every named export as a plugin of its own, which
// broke a whole session (see the file's banner, and the load-semantics test at
// the bottom of this one). The path gate, the root split and the parent walk
// are therefore driven through `tool.execute.after` rather than called.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cleanupTempDirs, tempDir } from "./capture-env.ts";
import { WikiStamp } from "../deploy/opencode-wiki-stamp.js";

const CLI = join(import.meta.dir, "..", "scripts", "wiki-stamp.ts");
const BUN = Bun.which("bun")!;

afterAll(cleanupTempDirs);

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

  test("a root session answers itself without looping", async () => {
    const r = rig();
    const { client, asked } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(r, client, {
      tool: "edit",
      sessionID: "ses_root",
      callID: "c1",
      args: { filePath: page(r, "projects/one.md") },
    });
    expect(refOf(calls)).toBe("opencode:ses_root");
    expect(asked).toEqual(["ses_root"]);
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

describe("which paths one tool result names", () => {
  test("edit and write name one file through args.filePath", async () => {
    const r = rig();
    const p = page(r, "projects/b.md");
    const { client } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(r, client, {
      tool: "write",
      sessionID: "ses_root",
      callID: "c1",
      args: { filePath: p },
    });
    expect(filesOf(calls)).toEqual([p]);
  });

  test("a RELATIVE filePath is resolved against the plugin's directory", async () => {
    const r = rig();
    const p = page(r, "docs/b.md");
    const { client } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(r, client, {
      tool: "write",
      sessionID: "ses_root",
      callID: "c1",
      args: { filePath: "docs/b.md" },
    });
    expect(filesOf(calls)).toEqual([p]);
  });

  test("apply_patch names every file through output.metadata.files", async () => {
    const r = rig();
    const one = page(r, "a/one.md");
    const two = page(r, "a/two.mdx");
    const { client } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(
      r,
      client,
      { tool: "apply_patch", sessionID: "ses_root", callID: "c1", args: { patchText: "*** Begin Patch" } },
      {
        title: "apply_patch",
        output: "",
        metadata: {
          files: [
            { type: "update", filePath: one, relativePath: "a/one.md" },
            { type: "add", filePath: two, relativePath: "a/two.mdx" },
          ],
        },
      },
    );
    expect(filesOf(calls)).toEqual([one, two]);
  });

  test("a file named by both args and metadata is spent once", async () => {
    const r = rig();
    const one = page(r, "a/one.md");
    const { client } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(
      r,
      client,
      { tool: "apply_patch", sessionID: "ses_root", callID: "c1", args: { filePath: one } },
      { title: "apply_patch", output: "", metadata: { files: [{ type: "update", filePath: one }] } },
    );
    expect(filesOf(calls)).toEqual([one]);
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

  test("with no roots configured the plugin is inert", async () => {
    const r = rig();
    const p = page(r, "p.md");
    const { client } = fakeClient({ ses_root: undefined });
    for (const roots of [undefined, "", "relative/path"]) {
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

  // A SUPERSET cuts one way: this filter may spend a bun start the CLI then
  // refuses, but a path it drops is dropped UNRECORDED. The CLI `realpath`s
  // every root, so a root reached through a symlink — or spelled with `//` or
  // `..` — is one the CLI accepts and this mirror used to throw away.

  test("a root spelled through a SYMLINK still matches the page's real path", async () => {
    const r = rig();
    const real = realpathSync(r.root);
    const linkDir = realpathSync(tempDir("cu-ocstamp-symlink-"));
    const linked = join(linkDir, "wiki");
    symlinkSync(real, linked);
    const p = realpathSync(page(r, "projects/one.md"));
    expect(p.startsWith(`${linked}/`)).toBe(false);
    const { client } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(
      r,
      client,
      { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: p } },
      undefined,
      { WIKI_STAMP_ROOTS: linked },
    );
    expect(filesOf(calls)).toEqual([p]);
  });

  test("a page reached THROUGH a symlinked root is matched too", async () => {
    // The mirror image of the case above: the root is spelled canonically and
    // the tool's path goes through the link, which is what a session whose cwd
    // is the link produces. The CLI resolves the file's directory and stamps
    // it, so dropping it here would be dropping it unrecorded.
    const r = rig();
    const real = realpathSync(r.root);
    page(r, "projects/three.md");
    const linkDir = realpathSync(tempDir("cu-ocstamp-symlink2-"));
    const linked = join(linkDir, "wiki");
    symlinkSync(real, linked);
    const viaLink = join(linked, "projects", "three.md");
    const { client } = fakeClient({ ses_root: undefined });
    const calls = await stampCalls(
      r,
      client,
      { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: viaLink } },
      undefined,
      { WIKI_STAMP_ROOTS: real },
    );
    expect(filesOf(calls)).toEqual([viaLink]);
  });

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

describe("the hook, end to end against the real CLI", () => {
  test("an edit by a SUBAGENT stamps the page with the root session's id", async () => {
    const r = rig();
    const p = page(r, "projects/one.md");
    const { client } = fakeClient({ ses_child: "ses_mid", ses_mid: "ses_root" });
    await withEnv(r.env, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "edit", sessionID: "ses_child", callID: "c1", args: { filePath: p } },
        { title: "edit", output: "", metadata: {} },
      );
    });
    expect(readFileSync(p, "utf8")).toBe(`---\nsessions: [opencode:ses_root]\n---\n# Page\n\nbody\n`);
  });

  test("a relative filePath is stamped through the plugin's directory", async () => {
    const r = rig();
    page(r, "projects/rel.md");
    const { client } = fakeClient({ ses_root: undefined });
    await withEnv(r.env, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "write", sessionID: "ses_root", callID: "c1", args: { filePath: "projects/rel.md" } },
        { title: "write", output: "", metadata: {} },
      );
    });
    expect(readFileSync(join(r.root, "projects/rel.md"), "utf8")).toContain(
      "sessions: [opencode:ses_root]",
    );
  });

  test("apply_patch stamps every markdown file in output.metadata.files", async () => {
    const r = rig();
    const md = page(r, "projects/patched.md");
    const mdx = page(r, "projects/patched.mdx");
    const html = page(r, "projects/patched.html", "<h1>Page</h1>\n");
    const { client } = fakeClient({ ses_root: undefined });
    await withEnv(r.env, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "apply_patch", sessionID: "ses_root", callID: "c1", args: { patchText: "*** Begin Patch\n" } },
        {
          title: "apply_patch",
          output: "",
          metadata: {
            files: [
              { type: "update", filePath: md, relativePath: "projects/patched.md" },
              { type: "add", filePath: mdx, relativePath: "projects/patched.mdx" },
              { type: "add", filePath: html, relativePath: "projects/patched.html" },
            ],
          },
        },
      );
    });
    expect(readFileSync(md, "utf8")).toContain("sessions: [opencode:ses_root]");
    expect(readFileSync(mdx, "utf8")).toContain("sessions: [opencode:ses_root]");
    expect(readFileSync(html, "utf8")).toBe("<h1>Page</h1>\n");
  });

  test("stamping the same page twice in a session leaves ONE id", async () => {
    const r = rig();
    const p = page(r, "projects/twice.md");
    const { client } = fakeClient({ ses_root: undefined });
    await withEnv(r.env, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      const call = () =>
        hooks["tool.execute.after"](
          { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: p } },
          { title: "edit", output: "", metadata: {} },
        );
      await call();
      await call();
    });
    expect(readFileSync(p, "utf8")).toBe(`---\nsessions: [opencode:ses_root]\n---\n# Page\n\nbody\n`);
  });

  test("a non-edit tool, a page outside the roots and an unset WIKI_STAMP_BIN all do nothing", async () => {
    const r = rig();
    const inside = page(r, "projects/untouched.md");
    const outside = join(tempDir("cu-ocstamp-other-"), "p.md");
    writeFileSync(outside, "# Page\n");
    const { client, asked } = fakeClient({ ses_root: undefined });
    await withEnv(r.env, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "bash", sessionID: "ses_root", callID: "c1", args: { filePath: inside } },
        { title: "bash", output: "", metadata: {} },
      );
      await hooks["tool.execute.after"](
        { tool: "edit", sessionID: "ses_root", callID: "c2", args: { filePath: outside } },
        { title: "edit", output: "", metadata: {} },
      );
    });
    await withEnv({ ...r.env, WIKI_STAMP_BIN: undefined }, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "edit", sessionID: "ses_root", callID: "c3", args: { filePath: inside } },
        { title: "edit", output: "", metadata: {} },
      );
    });
    expect(readFileSync(inside, "utf8")).toBe("# Page\n\nbody\n");
    expect(readFileSync(outside, "utf8")).toBe("# Page\n");
    // And none of the three spent an SDK round trip on a path it was never
    // going to stamp.
    expect(asked).toEqual([]);
    expect(existsSync(join(r.state, "wiki-stamp-skipped.jsonl"))).toBe(false);
  });
});

describe("what opencode LOADS out of this file", () => {
  test("every export is the plugin itself — a named helper is loaded as a PLUGIN", async () => {
    // MEASURED on opencode 1.18.30, not inferred from the docs ("a plugin
    // module exports `default` (or any named export) of type `Plugin`"): the
    // loader calls EVERY exported function as `(PluginInput, options)` and
    // pushes the return value into the hooks list. `rootSessionId(client, id)`
    // returns a string — or, called that way, `undefined` — and the next bus
    // event then threw `undefined is not an object (evaluating 'N.config')`,
    // which took out `POST /session/{id}/shell` for the whole session.
    //
    // Exporting the helpers as one OBJECT is not a fix either: the loader then
    // throws "Plugin export is not a function" and unloads the plugin.
    const mod = await import("../deploy/opencode-wiki-stamp.js");
    const values = Object.values(mod);
    expect(values.length).toBeGreaterThan(0);
    for (const v of values) expect(typeof v).toBe("function");
    expect(new Set(values).size).toBe(1);
    expect(mod.default).toBe(mod.WikiStamp);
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

  test("a `delete` entry spends no bun start on a file that is gone", async () => {
    const r = rig();
    const gone = join(r.root, "projects", "gone.md");
    const fake = recordingBun();
    const { client } = fakeClient({ ses_root: undefined });
    await withEnv({ ...r.env, WIKI_STAMP_BUN: fake.path }, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "apply_patch", sessionID: "ses_root", callID: "c1", args: {} },
        {
          title: "apply_patch",
          output: "",
          metadata: { files: [{ type: "delete", filePath: gone, relativePath: "projects/gone.md" }] },
        },
      );
    });
    expect(fake.calls()).toEqual([]);
  });

  test("`patch` is not an opencode tool and is not treated as one", async () => {
    // The registered set is apply_patch, edit, glob, grep, lsp, plan_exit,
    // question, read, skill, todowrite, webfetch, write.
    const r = rig();
    const p = page(r, "projects/nope.md");
    const fake = recordingBun();
    const { client } = fakeClient({ ses_root: undefined });
    await withEnv({ ...r.env, WIKI_STAMP_BUN: fake.path }, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "patch", sessionID: "ses_root", callID: "c1", args: { filePath: p } },
        { title: "patch", output: "", metadata: {} },
      );
    });
    expect(fake.calls()).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe("# Page\n\nbody\n");
  });
});

describe("the spawned child", () => {
  test("an unstartable bun is RECORDED, the same way the shell hook records it", async () => {
    const r = rig();
    const p = page(r, "projects/nobun.md");
    const { client } = fakeClient({ ses_root: undefined });
    await withEnv({ ...r.env, WIKI_STAMP_BUN: join(r.root, "no-such-bun") }, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: p } },
        { title: "edit", output: "", metadata: {} },
      );
    });
    expect(readFileSync(p, "utf8")).toBe("# Page\n\nbody\n");
    expect(records(r)).toEqual([
      {
        at: expect.any(String),
        session: "opencode:ses_root",
        path: p,
        reason: "missing-bun",
      },
    ]);
  });

  test("a child that never exits is killed and recorded, not awaited forever", async () => {
    const r = rig();
    const p = page(r, "projects/slow.md");
    const dir = tempDir("cu-ocstamp-slowbun-");
    const slow = join(dir, "bun");
    writeFileSync(slow, "#!/bin/bash\nsleep 30\n");
    chmodSync(slow, 0o755);
    const { client } = fakeClient({ ses_root: undefined });
    const t0 = performance.now();
    await withEnv({ ...r.env, WIKI_STAMP_BUN: slow }, async () => {
      const hooks = await WikiStamp({ client, directory: r.root });
      await hooks["tool.execute.after"](
        { tool: "edit", sessionID: "ses_root", callID: "c1", args: { filePath: p } },
        { title: "edit", output: "", metadata: {} },
      );
    });
    const waited = performance.now() - t0;
    expect(waited).toBeLessThan(4_000);
    expect(records(r).map((e) => e.reason)).toEqual(["timeout"]);
  }, 10_000);
});
