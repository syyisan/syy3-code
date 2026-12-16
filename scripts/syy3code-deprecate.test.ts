// @effect-diagnostics nodeBuiltinImport:off - Signs test lists with Node's Ed25519.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { parseDeprecationList } from "../packages/shared/src/deprecationList.ts";
import {
  editDeprecationList,
  markRelease,
  parseDeprecationRequest,
  type DeprecationRequest,
} from "./syy3code-deprecate.ts";

const REASON = "起動時にスレッドの履歴が消えることがある。";

const keyPair = () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    sign: (text: string) => NodeCrypto.sign(null, Buffer.from(text), privateKey).toString("base64"),
  };
};
const trusted = keyPair();

const deprecate = (
  version: string,
  overrides: Partial<Extract<DeprecationRequest, { action: "deprecate" }>> = {},
): DeprecationRequest => ({
  action: "deprecate",
  version,
  severity: "critical",
  reason: REASON,
  ...overrides,
});

/** The list after `request`, editing `current` as the workflow published it. */
const edit = (current: string | null, request: DeprecationRequest, date = "2026-12-01") =>
  editDeprecationList({
    current: current === null ? null : { json: current, signature: trusted.sign(current) },
    request,
    date,
    publicKeys: [trusted.publicKey],
  });

const entries = (json: string) => parseDeprecationList(json)?.deprecated;

describe("parseDeprecationRequest", () => {
  const inputs = {
    VERSION: "v1.1.101",
    ACTION: "deprecate",
    SEVERITY: "warning",
    REASON: ` ${REASON} `,
    FIXED_IN: "",
  };

  it("reads the workflow inputs", () => {
    expect(parseDeprecationRequest(inputs)).toEqual({
      action: "deprecate",
      version: "1.1.101",
      severity: "warning",
      reason: REASON,
    });
    expect(parseDeprecationRequest({ ...inputs, FIXED_IN: "v1.2.0" })).toMatchObject({
      fixedIn: "1.2.0",
    });
    expect(
      parseDeprecationRequest({ ...inputs, VERSION: "v1.1.101-rc.2", FIXED_IN: "v1.1.101-rc.3" }),
    ).toMatchObject({ version: "1.1.101-rc.2", fixedIn: "1.1.101-rc.3" });
    // Taking a mark back needs the version only.
    expect(parseDeprecationRequest({ VERSION: "1.1.101", ACTION: "undeprecate" })).toEqual({
      action: "undeprecate",
      version: "1.1.101",
    });
  });

  it.each([
    { name: "a test build", input: { VERSION: "1.1.101-test.1" }, error: "final release" },
    { name: "no version", input: { VERSION: "" }, error: "final release" },
    { name: "another action", input: { ACTION: "delete" }, error: "action" },
    { name: "another severity", input: { SEVERITY: "info" }, error: "severity" },
    { name: "no reason", input: { REASON: "  " }, error: "reason is required" },
    { name: "a long reason", input: { REASON: "あ".repeat(501) }, error: "at most" },
    { name: "a second line", input: { REASON: "一行目\n二行目" }, error: "one line" },
    {
      name: "the note's marker",
      input: { REASON: "<!-- /syy3code-deprecated -->" },
      error: "one line",
    },
    { name: "an older fix", input: { FIXED_IN: "1.1.100" }, error: "newer than 1.1.101" },
    { name: "itself as the fix", input: { FIXED_IN: "1.1.101" }, error: "newer than 1.1.101" },
    { name: "a prerelease fix", input: { FIXED_IN: "1.1.102-rc.1" }, error: "final release" },
  ])("refuses $name", ({ input, error }) => {
    expect(() => parseDeprecationRequest({ ...inputs, ...input })).toThrow(error);
  });
});

describe("editDeprecationList", () => {
  it("keeps rc deprecations in a field older apps can ignore", () => {
    const first = edit(null, deprecate("1.1.100"));
    const both = edit(first, deprecate("1.1.101-rc.2", { fixedIn: "1.1.101-rc.3" }));
    expect(entries(both)).toEqual(entries(first));
    expect(parseDeprecationList(both)).toMatchObject({
      deprecatedReleaseCandidates: [{ version: "1.1.101-rc.2", fixedIn: "1.1.101-rc.3" }],
    });
    expect(edit(both, { action: "undeprecate", version: "1.1.101-rc.2" })).toBe(first);
  });

  it("adds, updates and removes a version, each repeatable", () => {
    const first = edit(null, deprecate("1.1.101"));
    expect(entries(first)).toEqual([
      { version: "1.1.101", severity: "critical", reason: REASON, deprecatedAt: "2026-12-01" },
    ]);
    expect(edit(first, deprecate("1.1.101"), "2026-12-05")).toBe(first);

    const two = edit(first, deprecate("1.1.99", { severity: "warning" }), "2026-12-02");
    expect(entries(two)?.map((entry) => entry.version)).toEqual(["1.1.99", "1.1.101"]);

    const fixed = edit(two, deprecate("1.1.101", { fixedIn: "1.1.102" }), "2026-12-05");
    expect(entries(fixed)).toHaveLength(2);
    expect(entries(fixed)?.[1]).toMatchObject({
      fixedIn: "1.1.102",
      deprecatedAt: "2026-12-01",
    });

    const removed = edit(fixed, { action: "undeprecate", version: "1.1.101" });
    expect(entries(removed)?.map((entry) => entry.version)).toEqual(["1.1.99"]);
    expect(edit(removed, { action: "undeprecate", version: "1.1.101" })).toBe(removed);
    expect(entries(edit(null, { action: "undeprecate", version: "1.1.101" }))).toEqual([]);
  });

  it.each([
    {
      name: "a list that was changed after signing",
      current: (json: string) => ({
        json: json.replace("critical", "warning"),
        signature: trusted.sign(json),
      }),
      error: "signature",
    },
    {
      name: "another key's list",
      current: (json: string) => ({ json, signature: keyPair().sign(json) }),
      error: "signature",
    },
    {
      name: "a signed file that is no list",
      current: () => ({
        json: "version: 1.1.101\n",
        signature: trusted.sign("version: 1.1.101\n"),
      }),
      error: "not a deprecation list",
    },
  ])("refuses to edit $name", ({ current, error }) => {
    expect(() =>
      editDeprecationList({
        current: current(edit(null, deprecate("1.1.101"))),
        request: deprecate("1.1.100"),
        date: "2026-12-02",
        publicKeys: [trusted.publicKey],
      }),
    ).toThrow(error);
  });

  it("refuses a list larger than apps read", () => {
    let list = edit(null, deprecate("1.0.0", { reason: "あ".repeat(500) }));
    expect(() => {
      for (let patch = 1; patch < 100; patch++) {
        list = edit(list, deprecate(`1.0.${patch}`, { reason: "あ".repeat(500) }));
      }
    }).toThrow("exceed");
  });
});

const release = {
  version: "1.1.101",
  severity: "critical",
  reason: REASON,
  fixedIn: "1.1.102",
  deprecatedAt: "2026-12-01",
} as const;

describe("markRelease", () => {
  it.each([
    { name: "notes", notes: "署名なしのインストーラーです。\n\n## 修正\n\n- fix\n" },
    { name: "notes edited on the web", notes: "一行目\r\n\r\n二行目\r\n" },
    { name: "leading blank lines", notes: "\n\n本文" },
    { name: "no notes", notes: "" },
  ])("marks a release once and restores $name", ({ notes }) => {
    const original = { title: "syy3code 1.1.101", notes };
    const marked = markRelease(original, release, "syyisan/syy3-code");

    expect(marked.title).toBe("[非推奨] syy3code 1.1.101");
    expect(marked.notes.startsWith("<!-- syy3code-deprecated -->\n> [!CAUTION]\n")).toBe(true);
    expect(marked.notes).toContain(`> 理由: ${REASON}`);
    expect(marked.notes).toContain(
      "> 修正版: [1.1.102](https://github.com/syyisan/syy3-code/releases/tag/v1.1.102)",
    );
    expect(markRelease(marked, release, "syyisan/syy3-code")).toEqual(marked);
    expect(markRelease(marked, null, "syyisan/syy3-code")).toEqual(original);
    expect(markRelease(original, null, "syyisan/syy3-code")).toEqual(original);
  });

  it("removes a mark whose line endings GitHub changed", () => {
    const marked = markRelease(
      { title: "syy3code 1.1.101", notes: "本文\n" },
      release,
      "syyisan/syy3-code",
    );
    const edited = { title: marked.title, notes: marked.notes.replaceAll("\n", "\r\n") };

    expect(markRelease(edited, null, "syyisan/syy3-code").notes).toBe("本文\r\n");
  });
});
