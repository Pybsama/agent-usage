import { expect, test, describe } from "bun:test";
import {
  parseConfig,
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
        localHost: "mac",
        remotes: [
          { host: "macpro", sshTarget: "macpro:.claude/projects/", root: "data/remote/macpro" },
        ],
      }),
    );
    expect(cfg.db).toBe("data/usage.db");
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
