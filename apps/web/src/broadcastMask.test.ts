import { AuthSessionId } from "@t3tools/contracts";
import {
  formatConnectDeviceList,
  formatIssuedPairingCredential,
  formatIssuedSession,
  formatPairingCredentialList,
  formatSessionList,
} from "@t3tools/shared/cliAuthFormat";
import * as DateTime from "effect/DateTime";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { formatHeadlessServeOutput, formatPairOutput } from "@t3tools/shared/pairingOutput";
import {
  broadcastSafeText,
  fullHostNames,
  hostNames,
  privateRanges,
  redactPrivateText,
  rememberPrivateNames,
  setBroadcastMask,
  startBroadcastMask,
  subscribeBroadcastMask,
  urlFullHostNames,
} from "./broadcastMask";

describe("private text by its shape", () => {
  it.each([
    ["mail demo@example.org now", "mail ••• now"],
    ["http://192.0.2.7:3773/pair", "http://•••:3773/pair"],
    ["box.tail1234.ts.net is up", "••• is up"],
    ["open http://studio.local:3773", "open http://•••:3773"],
    ["alice@studio:~/work$ ls", "•••:~/work$ ls"],
    ["[alice@studio work]$ ls", "[••• work]$ ls"],
    ["key sk-ant-api03-fakeSecret", "key •••"],
    ["https://app.example/pair#token=ABCDEF123456", "https://app.example/pair#•••"],
    ["/home/alice/work/app", "/home/•••/work/app"],
    ["/Users/alice", "/Users/•••"],
    ["C:\\Users\\Alice Doe\\app", "C:\\Users\\•••\\app"],
    ['"C:\\\\Users\\\\alice\\\\app"', '"C:\\\\Users\\\\•••\\\\app"'],
    ["\\\\wsl.localhost\\Ubuntu\\home\\alice\\app", "\\\\wsl.localhost\\Ubuntu\\home\\•••\\app"],
    ["file:///home/alice/app", "file:///home/•••/app"],
    ["spent $1.2K today", "spent ••• today"],
    ["cost $12.34, €5 or 12,34 $", "cost •••, ••• or •••"],
    ["App link: t3code://pair?pairingUrl=http%3A%2F%2Fa%23token%3DABC", "App link: •••"],
    ["syy3code-nightly://pair?pairingUrl=x", "•••"],
    ["next=%23token%3DABCDEF12", "next=%23•••"],
    ["http%3A%2F%2F192.0.2.7%3A3773", "http%3A%2F%2F•••%3A3773"],
    ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI", "AWS_SECRET_•••"],
    ['"Authorization": "Basic dXNlcjpwYXNz"', '"•••"'],
    ["postgres://admin:hunter22@db.example/app", "postgres://•••db.example/app"],
    ["Pairing code: ABCD-1234", "•••"],
    ["fe80::1ff:fe23:4567:890a and ::1", "••• and •••"],
    ["2001:db8:0:0:0:0:0:1 up", "••• up"],
    ["peer ::ffff:192.0.2.7 up", "peer ••• up"],
    ["password: p@ss!word1 next", "••• next"],
    ['TOKEN="p@ss! word" next', '•••" next'],
    [String.raw`  \"token\": \"abc123\"`, String.raw`  \"•••"`],
    ["aws AKIAIOSFODNN7EXAMPLE", "aws •••"],
    [`npm_${"a1".repeat(18)} hf_${"b2".repeat(17)}`, "••• •••"],
    ["ether 02:42:ac:11:00:02", "ether •••"],
  ])("hides %s", (text, shown) => {
    expect(redactPrivateText(text)).toBe(shown);
  });

  it.each([
    "edit .env.local and settings.local.json",
    "GET /users/42",
    "npm i @scope/pkg react@18.3.1",
    "git push origin main",
    "src/home/page.tsx",
    'replace(/(a)(b)/, "$1 $2")',
    "$1, $2 and $10",
    "at 10:11:12: started",
    "file.ts:10:11:12:",
    "asia-northeast1-a",
    "npm_config_registry and npm_package_name",
    "struct sk_buff_head",
    "hf_hub_download(repo)",
    "window.local and chrome.storage.local.get()",
    "git clone git@github.com:acme/app.git",
    "const token = getAccessToken()",
    "token: Schema.optional(Schema.String)",
    "token=${TOKEN}",
    "std::add and Vec::new",
    "password: string; token?: string | undefined",
    "token: process.env.TOKEN",
  ])("leaves %s", (text) => {
    expect(redactPrivateText(text)).toBe(text);
  });
});

const pairing = {
  // A long enough address to need a large code, and a short one.
  small: "http://192.0.2.7:3773/pair#token=ABCDEFGH2345",
  large: `https://box.tail1234.ts.net/pair#token=ABCDEFGH2345&serverKey=${"k3y_".repeat(11)}`,
};

describe("what the CLI prints to pair a device", () => {
  it.each(Object.values(pairing))("hides the links, token and code of %s", (pairingUrl) => {
    const outputs = [
      formatPairOutput({
        serverLabel: "studio.local",
        origin: new URL(pairingUrl).origin,
        pairingUrl,
        token: "ABCDEFGH2345",
        expiresAt: DateTime.makeUnsafe("2026-09-13T07:00:00.000Z"),
        notes: [],
      }),
      formatHeadlessServeOutput({
        connectionString: new URL(pairingUrl).origin,
        token: "ABCDEFGH2345",
        pairingUrl,
      }),
    ];
    for (const output of outputs) {
      const shown = redactPrivateText(output);
      expect(shown).not.toMatch(/ABCDEFGH2345|192\.0\.2\.7|box|studio|pairingUrl|[▀▄█]/);
      expect(shown).toContain("App link: •••");
      // Each line of the code is hidden even when it is the only one in view.
      for (const line of output.split("\n")) {
        expect(redactPrivateText(line)).not.toMatch(/[▀▄█]/);
      }
    }
  });

  it("hides every secret `syy3code auth` prints", () => {
    const at = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");
    const client = {
      label: "Safari",
      deviceType: "mobile" as const,
      os: "iOS",
      browser: "Safari",
      ipAddress: "192.0.2.44",
    };
    const link = {
      id: "link-1",
      credential: "ABCDEFGH2345",
      scopes: [],
      subject: "one-time-token",
      createdAt: at,
      expiresAt: at,
    };
    const sessionId = AuthSessionId.make("session-1");
    const session = {
      sessionId,
      token: `${btoa('{"v":1,"sid":"session-1"}').replaceAll("=", "")}.c2lnbmF0dXJl`,
      method: "bearer-access-token" as const,
      scopes: [],
      subject: "cli",
      client,
      expiresAt: at,
    };
    const listed = {
      ...session,
      issuedAt: at,
      lastConnectedAt: at,
      connected: true,
      current: false,
    };
    const devices = {
      waiting: [],
      trusted: [{ deviceId: "device-1", verificationCode: "123 456", client, approvedAt: at }],
    };
    const outputs = [false, true].flatMap((json) => [
      formatIssuedPairingCredential(link, { json }),
      formatIssuedPairingCredential(link, { json, baseUrl: "http://192.0.2.7:3773" }),
      formatPairingCredentialList([link], { json }),
      formatIssuedSession(session, { json }),
      formatSessionList([listed], { json }),
      formatConnectDeviceList(devices as never, { json }),
    ]);
    outputs.push(formatIssuedSession(session, { tokenOnly: true }));
    for (const output of outputs) {
      expect(redactPrivateText(output)).not.toMatch(/ABCDEFGH|eyJ|c2lnbmF0|192\.0/);
    }
    expect(redactPrivateText(formatIssuedSession(session))).toContain(
      "Issued bearer access token session-1.",
    );
  });

  it("leaves progress bars and borders", () => {
    const text = "build ████████████████████ 80%\n▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄";
    expect(redactPrivateText(text)).toBe(text);
  });
});

it.each([
  "a-",
  "a.",
  "a",
  "1.",
  "1",
  "1:",
  "a:",
  "::",
  "a@",
  "%40",
  "token-",
  "token ",
  "token=",
  "secret_key",
  "bearer ",
  "authorization: basic ",
  "a://",
  "://a",
  "a://pair",
  "pairingUrl",
  "$1",
  "$1,",
  "1,",
  "€1",
  "[a@a ",
  "eyJ",
  "sk-",
  "sk-a",
  "password:",
  'token="',
  "token:a(",
  "npm_",
  "git@",
  "::ffff:",
  "/home/",
  "\\Users\\",
  "/Users/a ",
  "a.local.",
  "a.ts.net-",
  "█ ",
  `█${" ".repeat(500)}`,
  "▀\n",
])("reads a long line of %j before the test times out", (unit) => {
  // A quadratic pattern takes over a minute on a line this long, a linear one well under a second.
  const text = unit.repeat(Math.ceil(400_000 / unit.length));
  expect(privateRanges(text).every(({ start, end }) => start < end)).toBe(true);
});

describe("private names", () => {
  beforeEach(() => {
    setBroadcastMask(false);
    startBroadcastMask();
  });

  it("hides a machine, account or user name as a word of its own", () => {
    rememberPrivateNames(["studio", "studio-mini", "自宅サーバー", "Work (EU)", "ab", "Codex"]);
    expect(redactPrivateText("studio studio-mini studios")).toBe("••• ••• studios");
    expect(redactPrivateText("今は自宅サーバーで実行")).toBe("今は•••で実行");
    expect(redactPrivateText("signed in as Work (EU)")).toBe("signed in as •••");
    // Too short, or the product's own name.
    expect(redactPrivateText("ab Codex")).toBe("ab Codex");
  });

  it("reads the machine's name out of its host name", () => {
    rememberPrivateNames(hostNames("Atelier.example.net"));
    expect(redactPrivateText("Atelier and atelier.example.net")).toBe("••• and •••");
    expect(hostNames("192.0.2.7")).toEqual([]);
  });

  it("does not turn a service's host into a word to hide", () => {
    rememberPrivateNames([
      ...fullHostNames("github.com"),
      ...urlFullHostNames("https://api.gateway.example/v1"),
      ...hostNames("app.example.net"),
      "git",
    ]);
    const text = "git push to github.com, then call the api from the app";
    expect(redactPrivateText(text)).toBe(text);
    expect(redactPrivateText("api.gateway.example app.example.net")).toBe("••• •••");
  });

  it("forgets the names when it is turned off", () => {
    rememberPrivateNames(["observatory"]);
    setBroadcastMask(false);
    startBroadcastMask();
    expect(redactPrivateText("observatory")).toBe("observatory");
  });

  it("changes text only while broadcasting, and says when to look again", () => {
    setBroadcastMask(false);
    const changed = vi.fn();
    const unsubscribe = subscribeBroadcastMask(changed);
    expect(broadcastSafeText("Open on observatory")).toBe("Open on observatory");
    startBroadcastMask();
    expect(changed).toHaveBeenCalledTimes(1);
    rememberPrivateNames(["observatory"]);
    expect(changed).toHaveBeenCalledTimes(2);
    rememberPrivateNames(["observatory"]);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(broadcastSafeText("Open on observatory")).toBe("Open on •••");
    unsubscribe();
  });
});
