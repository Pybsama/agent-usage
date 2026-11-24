import { expect, test, describe } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absolutizeConfig,
  knownHostsFromConfig,
  loadConfig,
  parseConfig,
  codexRootDir,
  rootsFromConfig,
  remoteRootDir,
  localRootDir,
  rsyncArgs,
} from "../src/config";

describe("parseConfig", () => {
  test("parses a full config", () => {
    const cfg = parseConfig(
      JSON.stringify({
        db: "data/usage.db",
        localRoot: "/Users/rune/.claude/projects",
        codexRoot: "/Users/rune/.codex/sessions",
        localHost: "mac",
        remotes: [
          { host: "macpro", sshTarget: "macpro:.claude/projects/", root: "data/remote/macpro" },
        ],
      }),
    );
    expect(cfg.db).toBe("data/usage.db");
    expect(cfg.codexRoot).toBe("/Users/rune/.codex/sessions");
    expect(cfg.localHost).toBe("mac");
    expect(cfg.remotes).toHaveLength(1);
    expect(cfg.remotes[0]!.sshTarget).toBe("macpro:.claude/projects/");
  });

  test("defaults remotes to an empty array", () => {
    const cfg = parseConfig("{}");
    expect(cfg.remotes).toEqual([]);
  });

  test("rejects non-JSON", () => {
    expect(() => parseConfig("not json")).toThrow(/not valid JSON/);
  });

  test("rejects a remote missing host", () => {
    expect(() =>
      parseConfig(JSON.stringify({ remotes: [{ sshTarget: "x:y/" }] })),
    ).toThrow(/host is required/);
  });

  test("rejects a remote missing sshTarget", () => {
    expect(() =>
      parseConfig(JSON.stringify({ remotes: [{ host: "macpro" }] })),
    ).toThrow(/sshTarget is required/);
  });

  test("rejects duplicate remote host labels", () => {
    expect(() =>
      parseConfig(
        JSON.stringify({
          remotes: [
            { host: "macpro", sshTarget: "a:/" },
            { host: "macpro", sshTarget: "b:/" },
          ],
        }),
      ),
    ).toThrow(/duplicate host/);
  });

  test("rejects wrong types", () => {
    expect(() => parseConfig(JSON.stringify({ remotes: {} }))).toThrow(
      /remotes must be an array/,
    );
    expect(() => parseConfig(JSON.stringify({ db: 5 }))).toThrow(/db must be a string/);
    expect(() => parseConfig(JSON.stringify({ codexRoot: 5 }))).toThrow(
      /codexRoot must be a string/,
    );
  });

  test("parses fableWeeklyBudgetUSD and rejects non-positive/invalid values", () => {
    expect(parseConfig(JSON.stringify({ fableWeeklyBudgetUSD: 887 })).fableWeeklyBudgetUSD).toBe(887);
    expect(parseConfig("{}").fableWeeklyBudgetUSD).toBeUndefined();
    for (const bad of [0, -5, "887"]) {
      expect(() => parseConfig(JSON.stringify({ fableWeeklyBudgetUSD: bad }))).toThrow(
        /fableWeeklyBudgetUSD must be a positive number/,
      );
    }
  });

  test("parses fableWeeklyOffsetUSD and enforces 0 <= offset < budget", () => {
    const ok = parseConfig(
      JSON.stringify({ fableWeeklyBudgetUSD: 1434, fableWeeklyOffsetUSD: 1098 }),
    );
    expect(ok.fableWeeklyOffsetUSD).toBe(1098);
    expect(parseConfig("{}").fableWeeklyOffsetUSD).toBeUndefined();
    // 0 is allowed (explicit origin model).
    expect(
      parseConfig(JSON.stringify({ fableWeeklyBudgetUSD: 100, fableWeeklyOffsetUSD: 0 }))
        .fableWeeklyOffsetUSD,
    ).toBe(0);
    for (const bad of [-1, "100", Infinity]) {
      expect(() =>
        parseConfig(JSON.stringify({ fableWeeklyBudgetUSD: 100, fableWeeklyOffsetUSD: bad })),
      ).toThrow(/fableWeeklyOffsetUSD must be a non-negative number/);
    }
    // Offset must sit below the budget, and requires a budget to be set.
    expect(() =>
      parseConfig(JSON.stringify({ fableWeeklyBudgetUSD: 100, fableWeeklyOffsetUSD: 100 })),
    ).toThrow(/must be below it/);
    expect(() => parseConfig(JSON.stringify({ fableWeeklyOffsetUSD: 50 }))).toThrow(
      /requires fableWeeklyBudgetUSD/,
    );
  });

  test("parses weeklyWindowStartISO and rejects unparseable dates", () => {
    expect(
      parseConfig(JSON.stringify({ weeklyWindowStartISO: "2026-07-15T14:40:00Z" }))
        .weeklyWindowStartISO,
    ).toBe("2026-07-15T14:40:00Z");
    expect(parseConfig("{}").weeklyWindowStartISO).toBeUndefined();
    for (const bad of ["not a date", 1784212800, ""]) {
      expect(() =>
        parseConfig(JSON.stringify({ weeklyWindowStartISO: bad })),
      ).toThrow(/weeklyWindowStartISO must be an ISO 8601 date string/);
    }
  });

  test("parses hostAliases (raw hostname -> dashboard host label)", () => {
    const cfg = parseConfig(
      JSON.stringify({
        hostAliases: { "example-laptop": "macpro", "example-mini": "mini" },
      }),
    );
    expect(cfg.hostAliases).toEqual({
      "example-laptop": "macpro",
      "example-mini": "mini",
    });
    expect(parseConfig("{}").hostAliases).toBeUndefined();
  });

  test("rejects a malformed hostAliases instead of dropping it", () => {
    // This is the whole reason the parser has to know about the field: it drops
    // unknown keys silently, so a config-only rollout would "work" and quietly
    // pass raw hostnames straight through to the live panel.
    expect(() => parseConfig(JSON.stringify({ hostAliases: "mini" }))).toThrow(
      /hostAliases must be an object/,
    );
    expect(() => parseConfig(JSON.stringify({ hostAliases: ["mini"] }))).toThrow(
      /hostAliases must be an object/,
    );
    expect(() =>
      parseConfig(JSON.stringify({ hostAliases: { "example-mini": "" } })),
    ).toThrow(/must be a non-empty string/);
    expect(() =>
      parseConfig(JSON.stringify({ hostAliases: { "example-mini": 3 } })),
    ).toThrow(/must be a non-empty string/);
  });

  test("parses liveAttach (host label -> ttyd base URL), trailing slash trimmed", () => {
    const cfg = parseConfig(
      JSON.stringify({ liveAttach: { mini: "http://example-mini:7681/" } }),
    );
    // Trimmed on the way in so the client's `<base>/?arg=` cannot produce `//?arg=`.
    expect(cfg.liveAttach).toEqual({ mini: "http://example-mini:7681" });
    expect(parseConfig("{}").liveAttach).toBeUndefined();
  });

  test("rejects a liveAttach value that is not an http(s) base URL", () => {
    // The value becomes the href of a link on the page, so this is the one
    // config map where a wrong-shaped value is more than a typo.
    expect(() => parseConfig(JSON.stringify({ liveAttach: "http://x" }))).toThrow(
      /liveAttach must be an object/,
    );
    for (const bad of [
      "javascript:alert(1)",
      "example-mini:7681",
      "",
      7681,
      // Not a URL at all, or not an http(s) one: `new URL` catches the first
      // kind and the scheme allow-list catches ftp.
      "http://",
      "http://h ost:7681",
      "https://",
      "ftp://example-mini:7681",
      "//example-mini:7681",
      // CONTROL CHARACTERS, and the NUL is the one worth naming. Built from a
      // char code because a literal NUL in a source file makes git treat the
      // file as binary. `new URL` does NOT reject any of these — it strips a
      // leading/trailing C0 control and percent-encodes an embedded one, so all
      // three parse cleanly as `http:` — and the value the config keeps is the
      // ORIGINAL string, so without the explicit control check a NUL would have
      // reached an href on the panel. The old regex missed it for the reason it
      // was always going to: a NUL is not whitespace, so `\S` matched it.
      `http://example-mini:7681${String.fromCharCode(0)}`,
      `${String.fromCharCode(0)}http://example-mini:7681`,
      `http://example-mini:7681/pa${String.fromCharCode(0)}th`,
      "http://example-mini:7681/a\nb",
      " http://example-mini:7681",
    ]) {
      expect(() => parseConfig(JSON.stringify({ liveAttach: { mini: bad } }))).toThrow(
        /must be an http\(s\) base URL/,
      );
    }
  });

  test("a liveAttach base may not carry a query or a fragment", () => {
    // The client appends `/?arg=<zmx name>` to this string, so a base that
    // already has a `?` or a `#` does not produce a URL to anything — and the
    // failure would be a dead link on every row of that host, not an error.
    for (const bad of [
      "http://example-mini:7681/?a=1",
      "http://example-mini:7681?a=1",
      "http://example-mini:7681/#frag",
      "http://example-mini:7681#frag",
    ]) {
      expect(() => parseConfig(JSON.stringify({ liveAttach: { mini: bad } }))).toThrow(
        /no query or fragment/,
      );
    }
  });

  test("a liveAttach scheme in caps is a valid URL, not a startup crash", () => {
    // URLs are case-insensitive in the scheme. The regex this replaced refused
    // "HTTP://…" outright, which turned a legal config line into a server that
    // would not boot. The value is kept VERBATIM — only the trailing slash is
    // trimmed — because re-serializing `new URL` would add a "/" back and the
    // client's `<base>/?arg=` would then emit `//?arg=`.
    expect(
      parseConfig(JSON.stringify({ liveAttach: { mini: "HTTP://example-mini:7681" } })).liveAttach,
    ).toEqual({ mini: "HTTP://example-mini:7681" });
    expect(
      parseConfig(JSON.stringify({ liveAttach: { mini: "HTTPS://example-mini/" } })).liveAttach,
    ).toEqual({ mini: "HTTPS://example-mini" });
  });
});

describe("root resolution", () => {
  test("remoteRootDir defaults to data/remote/<host>", () => {
    expect(remoteRootDir({ host: "macpro", sshTarget: "x:/" })).toBe(
      "data/remote/macpro",
    );
    expect(
      remoteRootDir({ host: "macpro", sshTarget: "x:/", root: "custom/dir" }),
    ).toBe("custom/dir");
  });

  test("localRootDir defaults to ~/.claude/projects", () => {
    expect(localRootDir({ remotes: [] })).toMatch(/\/\.claude\/projects$/);
    expect(localRootDir({ localRoot: "/x/y", remotes: [] })).toBe("/x/y");
  });

  test("codexRootDir defaults to ~/.codex/sessions", () => {
    expect(codexRootDir({ remotes: [] })).toMatch(/\/\.codex\/sessions$/);
    expect(codexRootDir({ codexRoot: "/x/codex", remotes: [] })).toBe("/x/codex");
  });

  test("rootsFromConfig yields local (with host) + remote roots", () => {
    const roots = rootsFromConfig({
      localRoot: "/local/projects",
      localHost: "mac",
      remotes: [{ host: "macpro", sshTarget: "macpro:.claude/projects/" }],
    });
    expect(roots).toEqual([
      { dir: "/local/projects", host: "mac" },
      { dir: "data/remote/macpro", host: "macpro", remote: true },
    ]);
  });

  test("rootsFromConfig fills a default local host when unset", () => {
    const roots = rootsFromConfig({ localRoot: "/x", remotes: [] });
    expect(roots).toHaveLength(1);
    expect(typeof roots[0]!.host).toBe("string");
    expect(roots[0]!.host!.length).toBeGreaterThan(0);
    expect(roots[0]!.remote).toBeUndefined();
  });
});

describe("rsyncArgs", () => {
  test("builds -az --delete with a trailing-slash dest", () => {
    expect(rsyncArgs({ host: "macpro", sshTarget: "macpro:.claude/projects/" })).toEqual([
      "-az",
      "--delete",
      "macpro:.claude/projects/",
      "data/remote/macpro/",
    ]);
  });

  test("does not double a trailing slash on dest", () => {
    const args = rsyncArgs(
      { host: "macpro", sshTarget: "macpro:p/" },
      "data/remote/macpro/",
    );
    expect(args[3]).toBe("data/remote/macpro/");
  });
});

describe("parseConfig: notifyCommand", () => {
  test("accepts an argv array and copies it", () => {
    const cfg = parseConfig(
      JSON.stringify({ notifyCommand: ["/usr/bin/curl", "-sS", "-d@-", "https://ntfy.sh/x"] }),
    );
    expect(cfg.notifyCommand).toEqual(["/usr/bin/curl", "-sS", "-d@-", "https://ntfy.sh/x"]);
  });

  test("absent means no forwarding at all, which is the default", () => {
    expect(parseConfig("{}").notifyCommand).toBeUndefined();
  });

  test("a half-usable value fails at LOAD, not at the first prompt at 2am", () => {
    // This is the one field that makes the dashboard execute something, so it
    // is validated eagerly. A bare string is the tempting shape and is refused:
    // making it useful would need `sh -c`, and `sh -c` would make every session
    // name on the machine a command injection.
    expect(() => parseConfig(JSON.stringify({ notifyCommand: "terminal-notifier" }))).toThrow(
      /notifyCommand must be a non-empty array/,
    );
    expect(() => parseConfig(JSON.stringify({ notifyCommand: [] }))).toThrow(
      /notifyCommand must be a non-empty array/,
    );
    expect(() => parseConfig(JSON.stringify({ notifyCommand: ["notify", 7] }))).toThrow(
      /notifyCommand\[1\] must be a non-empty string/,
    );
    expect(() => parseConfig(JSON.stringify({ notifyCommand: ["notify", ""] }))).toThrow(
      /notifyCommand\[1\]/,
    );
  });
});

describe("parseConfig: repoPaths", () => {
  test("maps a repo key to an absolute checkout, trailing slashes trimmed", () => {
    const cfg = parseConfig(
      JSON.stringify({
        repoPaths: {
          "acme-org/acme-platform-e2e": "/Users/rune/source/work/acme-platform-e2e//",
          "/other/muninn": "/Users/rune/source/private/muninn",
        },
      }),
    );
    expect(cfg.repoPaths).toEqual({
      "acme-org/acme-platform-e2e": "/Users/rune/source/work/acme-platform-e2e",
      "/other/muninn": "/Users/rune/source/private/muninn",
    });
  });

  test("absent is the default — a key that is already a checkout resolves to itself", () => {
    expect(parseConfig("{}").repoPaths).toBeUndefined();
  });

  test("the map itself must be an object", () => {
    expect(() => parseConfig(JSON.stringify({ repoPaths: "x" }))).toThrow(
      /repoPaths must be an object/,
    );
    expect(() => parseConfig(JSON.stringify({ repoPaths: ["x"] }))).toThrow(
      /repoPaths must be an object/,
    );
    expect(() => parseConfig(JSON.stringify({ repoPaths: null }))).toThrow(
      /repoPaths must be an object/,
    );
  });

  test("a value that is not an ABSOLUTE path is refused at load", () => {
    // This is the directory `git log` runs in, from a launchd job whose cwd is
    // unrelated to any repo, so a relative path names a different directory
    // depending on who started the process.
    expect(() => parseConfig(JSON.stringify({ repoPaths: { a: "relative/path" } }))).toThrow(
      /repoPaths\["a"\] must be an absolute path/,
    );
    expect(() => parseConfig(JSON.stringify({ repoPaths: { a: "~/muninn" } }))).toThrow(
      /must be an absolute path/,
    );
    expect(() => parseConfig(JSON.stringify({ repoPaths: { a: "" } }))).toThrow(
      /must be an absolute path/,
    );
    expect(() => parseConfig(JSON.stringify({ repoPaths: { a: 7 } }))).toThrow(
      /must be an absolute path/,
    );
  });

  test("the map has a null prototype, so `constructor` is not a path", () => {
    const cfg = parseConfig(JSON.stringify({ repoPaths: { "/a": "/b" } }));
    expect(Object.getPrototypeOf(cfg.repoPaths!)).toBeNull();
    expect(cfg.repoPaths!["constructor"]).toBeUndefined();
  });
});

describe("parseConfig: repoUrls", () => {
  test("maps a repo key — in either spelling — to an owner/repo coordinate", () => {
    const cfg = parseConfig(
      JSON.stringify({
        repoUrls: {
          "/Users/rune/source/private/muninn": "RuneLind/muninn",
          "acme-org/acme-platform-e2e": "acme-org/acme-platform-e2e",
        },
      }),
    );
    expect(cfg.repoUrls).toEqual({
      "/Users/rune/source/private/muninn": "RuneLind/muninn",
      "acme-org/acme-platform-e2e": "acme-org/acme-platform-e2e",
    });
  });

  test("absent is the default, and it means UNLINKED PR numbers, not an error", () => {
    // The expected common case: of the corpus's 55 distinct merge repo keys only
    // 6 are already coordinates. A missing entry renders a bare PR number, and
    // nothing anywhere guesses `RuneLind/<dirname>`.
    expect(parseConfig("{}").repoUrls).toBeUndefined();
  });

  test("the map itself must be an object", () => {
    expect(() => parseConfig(JSON.stringify({ repoUrls: "x" }))).toThrow(
      /repoUrls must be an object/,
    );
    expect(() => parseConfig(JSON.stringify({ repoUrls: ["x"] }))).toThrow(
      /repoUrls must be an object/,
    );
    expect(() => parseConfig(JSON.stringify({ repoUrls: null }))).toThrow(
      /repoUrls must be an object/,
    );
  });

  test("a value that is not `owner/repo` is refused at load", () => {
    // A URL here would produce `https://github.com/https://github.com/x/pull/3`
    // on every PR of that repo — a dead link the page cannot recognize as one.
    for (const bad of [
      "https://github.com/RuneLind/muninn",
      "/Users/rune/source/private/muninn",
      "muninn",
      "RuneLind/muninn/extra",
      "",
      7,
    ]) {
      expect(() => parseConfig(JSON.stringify({ repoUrls: { a: bad } }))).toThrow(
        /repoUrls\["a"\] must be a GitHub "owner\/repo" coordinate/,
      );
    }
  });

  test("the map has a null prototype, so `constructor` is not a coordinate", () => {
    const cfg = parseConfig(JSON.stringify({ repoUrls: { "/a": "o/r" } }));
    expect(Object.getPrototypeOf(cfg.repoUrls!)).toBeNull();
    expect(cfg.repoUrls!["constructor"]).toBeUndefined();
  });
});

describe("parseConfig: planDir and muninnUrl", () => {
  test("both parse, and both are absent by default", () => {
    const cfg = parseConfig(
      JSON.stringify({
        planDir: "/Users/rune/source/private/mimir/plans",
        muninnUrl: "http://example-mini:3010/",
      }),
    );
    expect(cfg.planDir).toBe("/Users/rune/source/private/mimir/plans");
    // Trimmed, because the reader link appends `/wiki?…` to it.
    expect(cfg.muninnUrl).toBe("http://example-mini:3010");
    // Absence is the OFF switch for every plan surface — not a default path and
    // not an error, because mimir is a per-host fact.
    expect(parseConfig("{}").planDir).toBeUndefined();
    expect(parseConfig("{}").muninnUrl).toBeUndefined();
  });

  test("planDir must be a non-empty string", () => {
    expect(() => parseConfig(JSON.stringify({ planDir: 7 }))).toThrow(/planDir must be/);
    expect(() => parseConfig(JSON.stringify({ planDir: "" }))).toThrow(/planDir must be/);
  });

  test("muninnUrl is validated like a liveAttach base — it ends up in an href", () => {
    for (const bad of [
      "example-mini:3010",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://example-mini:3010/?page=x",
      "http://example-mini:3010/#frag",
      "http://rune mini:3010",
      "",
      7,
    ]) {
      expect(() => parseConfig(JSON.stringify({ muninnUrl: bad }))).toThrow(
        /muninnUrl must be an http\(s\) base URL/,
      );
    }
    // A NUL is not whitespace and `new URL` accepts it — the explicit control
    // refusal ahead of the parse is what catches it.
    expect(() => parseConfig(JSON.stringify({ muninnUrl: "http://example-mini:3010 " }))).toThrow(
      /muninnUrl must be an http\(s\) base URL/,
    );
    // Scheme case is a URL fact, not a crash.
    expect(parseConfig(JSON.stringify({ muninnUrl: "HTTP://example-mini:3010" })).muninnUrl).toBe(
      "HTTP://example-mini:3010",
    );
    // The shape actually deployed, and the one the docs and
    // `claude-usage.example.json` now show: `tailscale serve` terminates TLS on
    // the tailnet FQDN, so the base is https with NO port. `parseHrefBase` is
    // shared with `liveAttach`, which already pins a portless https base — this
    // pins that the `muninnUrl` KEY reaches it and trims the trailing slash, so
    // the documented value cannot quietly stop being a valid one.
    expect(
      parseConfig(JSON.stringify({ muninnUrl: "https://example-mini.tailnet0000.ts.net/" }))
        .muninnUrl,
    ).toBe("https://example-mini.tailnet0000.ts.net");
  });

  test("a relative planDir resolves against the CONFIG FILE's directory", () => {
    const cfg = absolutizeConfig(parseConfig(JSON.stringify({ planDir: "mimir/plans" })), "/base");
    expect(cfg.planDir).toBe("/base/mimir/plans");
    expect(
      absolutizeConfig(parseConfig(JSON.stringify({ planDir: "/abs/plans" })), "/base").planDir,
    ).toBe("/abs/plans");
    expect(absolutizeConfig(parseConfig("{}"), "/base").planDir).toBeUndefined();
  });
});

describe("absolutizeConfig / loadConfig", () => {
  test("resolves db, localRoot and remotes[].root against the given base", () => {
    const cfg = absolutizeConfig(
      parseConfig(
        JSON.stringify({
          db: "data/usage.db",
          localRoot: "rel/projects",
          codexRoot: "rel/codex",
          remotes: [
            { host: "macpro", sshTarget: "x:/", root: "data/remote/macpro" },
            // No `root` at all: the `data/remote/<host>` DEFAULT is absolutized
            // too, so a config that omits it is not quietly left cwd-relative.
            { host: "other", sshTarget: "y:/" },
          ],
        }),
      ),
      "/base",
    );
    expect(cfg.baseDir).toBe("/base");
    expect(cfg.db).toBe("/base/data/usage.db");
    expect(cfg.localRoot).toBe("/base/rel/projects");
    expect(cfg.codexRoot).toBe("/base/rel/codex");
    expect(cfg.remotes.map((r) => r.root)).toEqual([
      "/base/data/remote/macpro",
      "/base/data/remote/other",
    ]);
    expect(rootsFromConfig(cfg).map((r) => (typeof r === "string" ? r : r.dir))).toEqual([
      "/base/rel/projects",
      "/base/data/remote/macpro",
      "/base/data/remote/other",
    ]);
  });

  test("absolute values pass through, so it is idempotent", () => {
    const once = absolutizeConfig(
      parseConfig(JSON.stringify({ db: "/abs/x.db", remotes: [] })),
      "/base",
    );
    expect(absolutizeConfig(once, "/somewhere-else")).toMatchObject({
      db: "/abs/x.db",
    });
  });

  test("loadConfig uses THE CONFIG FILE'S directory, not the process cwd", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-cfg-"));
    try {
      const sub = join(dir, "nested");
      mkdirSync(sub, { recursive: true });
      const p = join(sub, "claude-usage.json");
      writeFileSync(
        p,
        JSON.stringify({
          db: "data/usage.db",
          remotes: [{ host: "macpro", sshTarget: "x:/", root: "data/remote/macpro" }],
        }),
      );
      const cfg = loadConfig(p)!;
      // The assertion that matters: `sub`, not `process.cwd()`. A stored cursor
      // key derived from this root has to mean the same file whichever shell ran
      // the ingest — that is the 2026-07-07 failure mode.
      expect(cfg.baseDir).toBe(sub);
      expect(cfg.db).toBe(join(sub, "data/usage.db"));
      expect(cfg.remotes[0]!.root).toBe(join(sub, "data/remote/macpro"));
      expect(cfg.db!.startsWith(process.cwd())).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseConfig alone leaves baseDir unset — text has no directory", () => {
    expect(parseConfig(JSON.stringify({ remotes: [] })).baseDir).toBeUndefined();
  });
});

describe("knownHostsFromConfig", () => {
  test("is localHost plus every remote host", () => {
    expect(
      knownHostsFromConfig({
        localHost: "mini",
        remotes: [
          { host: "macpro", sshTarget: "x:/" },
          { host: "third", sshTarget: "y:/" },
        ],
      }),
    ).toEqual(["mini", "macpro", "third"]);
  });

  test("falls back to this machine's short hostname when localHost is unset", () => {
    const hosts = knownHostsFromConfig({ remotes: [] });
    expect(hosts.length).toBe(1);
    expect(hosts[0]).toBeTruthy();
  });
});

describe("opencodeMonthlyBudgetUSD", () => {
  const cfg = (v: unknown) =>
    parseConfig(JSON.stringify({ remotes: [], opencodeMonthlyBudgetUSD: v }));

  test("a positive number is carried through", () => {
    expect(cfg(400).opencodeMonthlyBudgetUSD).toBe(400);
    expect(cfg(0.5).opencodeMonthlyBudgetUSD).toBe(0.5);
  });

  test("absent stays absent — that is how a host turns the gauge off", () => {
    expect(parseConfig(JSON.stringify({ remotes: [] })).opencodeMonthlyBudgetUSD).toBeUndefined();
  });

  // REJECTED AT THE EDGE, not defended against downstream. `buildOpencodeBudget`
  // has its own guard for a programmatic caller, but a config that reached it
  // with a zero would mean the dashboard divides by it somewhere else later.
  test("zero and negative are refused", () => {
    for (const bad of [0, -1, -400]) {
      expect(() => cfg(bad)).toThrow(/opencodeMonthlyBudgetUSD must be a positive number/);
    }
  });

  test("a non-number is refused", () => {
    for (const bad of ["400", null, true, [], {}]) {
      expect(() => cfg(bad)).toThrow(/opencodeMonthlyBudgetUSD must be a positive number/);
    }
  });

  // AN OVERFLOWING LITERAL IS THE ONE INPUT ONLY `Number.isFinite` REJECTS, and
  // it is reachable through the ordinary config path: JSON has no `Infinity`
  // literal, but any decimal literal above ~1.8e308 overflows to one, with
  // `typeof` still `"number"` and `Infinity <= 0` false.
  //
  // Written from the raw text rather than through `cfg`, because that helper
  // round-trips a JS value through `JSON.stringify` — which emits `null` for
  // Infinity and would test a different arm entirely.
  //
  // Two earlier revisions of this file got this wrong in opposite directions:
  // the first claimed to reach the arm "with a parsed object" (there is no such
  // entry point), the second claimed the arm was unreachable (this input
  // reaches it). Both were claims about a state space nobody had enumerated.
  test("a literal that overflows to Infinity is refused", () => {
    for (const literal of ["1e999", "-1e999", "1e400"]) {
      expect(() =>
        parseConfig(`{"remotes":[],"opencodeMonthlyBudgetUSD":${literal}}`),
      ).toThrow(/opencodeMonthlyBudgetUSD must be a positive number/);
    }
  });

  // THE STATE SPACE, ENUMERATED — not sampled, because two revisions of this
  // file asserted the wrong thing about it.
  //
  // `parseConfig` takes JSON TEXT (`src/config.ts`) and there is no other entry
  // point, so the value reaching the validator is whatever `JSON.parse` can
  // produce: null, boolean, number, string, array or object. `NaN` is not among
  // them — the bare token is a SyntaxError — but ±Infinity is, by overflow.
  //
  // Against that space the three arms divide as:
  //
  //   * `!Number.isFinite(v)` — the ONLY arm rejecting +Infinity. Load-bearing
  //     and killable; pinned by the test above.
  //   * `v <= 0` — the only arm rejecting 0 and finite negatives. Killable;
  //     pinned by "zero and negative are refused".
  //   * `typeof v !== "number"` — rejects null, boolean, string, array and
  //     object, and `Number.isFinite` returns false for every one of them
  //     without coercing. So no input distinguishes it, and no mutation can
  //     kill it. UNPINNED, and correctly so: it is the arm that makes the
  //     error message right rather than the arm that makes the check sound.
  //
  // That last line is the honest form of what the previous two revisions were
  // reaching for. It stays because it matches `fableWeeklyBudgetUSD` beside it
  // and reads as the intended contract.
  test("the smallest positive number is accepted, which is where <= 0 stops", () => {
    expect(cfg(Number.MIN_VALUE).opencodeMonthlyBudgetUSD).toBe(Number.MIN_VALUE);
  });
});

describe("parseConfig: hiddenProviders", () => {
  const parse = (v: unknown) => parseConfig(JSON.stringify({ hiddenProviders: v }));

  test("a known non-default provider parses; absent stays absent", () => {
    expect(parse(["opencode"]).hiddenProviders).toEqual(["opencode"]);
    expect(parse([]).hiddenProviders).toEqual([]);
    expect(parseConfig("{}").hiddenProviders).toBeUndefined();
  });

  test("an unknown provider is a config error, not ignored", () => {
    expect(() => parse(["codex"])).toThrow(/hiddenProviders\[0\] must be one of: opencode/);
    expect(() => parse(["opencode", 7])).toThrow(/hiddenProviders\[1\] must be one of/);
  });

  test("hiding the default provider is a config error", () => {
    expect(() => parse(["claude"])).toThrow(/cannot hide the default provider "claude"/);
  });

  test("a non-array is a config error", () => {
    for (const bad of ["opencode", { opencode: true }, null, 1]) {
      expect(() => parse(bad)).toThrow(/hiddenProviders must be an array/);
    }
  });
});

describe("plansEveryNTicks", () => {
  test("absent stays absent — the server applies the default", () => {
    expect(parseConfig(JSON.stringify({})).plansEveryNTicks).toBeUndefined();
  });

  test("a positive integer is kept, 1 included", () => {
    expect(parseConfig(JSON.stringify({ plansEveryNTicks: 5 })).plansEveryNTicks).toBe(5);
    expect(parseConfig(JSON.stringify({ plansEveryNTicks: 1 })).plansEveryNTicks).toBe(1);
  });

  test("a non-integer, zero, negative or non-number value is refused", () => {
    for (const bad of [0, -1, 2.5, "5", null, true, 1e300]) {
      expect(() => parseConfig(JSON.stringify({ plansEveryNTicks: bad }))).toThrow(
        /plansEveryNTicks must be a positive integer/,
      );
    }
  });
});
