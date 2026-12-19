import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { buildRemoteOpenUrl, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  remoteFallbackEditors,
  resolveRemoteOpenState,
  retainKnownRemoteOpenState,
  type RemoteOpenState,
} from "./remoteOpen";

const environmentId = EnvironmentId.make("environment-1");

const primaryTarget = (httpBaseUrl: string) =>
  new PrimaryConnectionTarget({
    environmentId,
    label: "sol",
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace("http", "ws"),
  });

const sshRoute = (target: { readonly alias: string; readonly username: string | null }) => ({
  target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
  profile: Option.some(
    new SshConnectionProfile({
      connectionId: "ssh-1",
      environmentId,
      label: "sol",
      target: { ...target, hostname: "sol.tail1234.ts.net", port: null },
    }),
  ),
});

const TAILSCALE_TARGETS = [
  { kind: "tailscale", host: "sol.tail1234.ts.net" },
  { kind: "mdns", host: "sol.local" },
] as const;

describe("resolveRemoteOpenState", () => {
  it("keeps exec behavior for a loopback primary target", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("http://127.0.0.1:8000"),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({ mode: "local-exec" });
  });

  it("uses deep links for a primary target reached over the network", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("https://sol.tail1234.ts.net"),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "tailscale", host: "sol.tail1234.ts.net" },
    });
  });

  it("keeps exec behavior for the desktop app's own primary even on a NAT URL", () => {
    // wsl-only binds the desktop-owned primary to its WSL2 NAT address.
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("http://172.29.112.1:14369"),
        routes: [],
        isDesktopRenderer: true,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({ mode: "local-exec" });
  });

  it("keeps exec behavior for the environment that owns the desktop's T3 home", () => {
    // With Local environment off, a background service on this machine can own the
    // desktop's home and still be reached through Remote Connect.
    expect(
      resolveRemoteOpenState({
        target: new RelayConnectionTarget({ environmentId, label: "sol" }),
        routes: [],
        isDesktopRenderer: true,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: environmentId,
      }),
    ).toEqual({ mode: "local-exec" });
  });

  it("uses deep links for other environments when the desktop home has its own", () => {
    expect(
      resolveRemoteOpenState({
        target: new RelayConnectionTarget({ environmentId, label: "sol" }),
        routes: [],
        isDesktopRenderer: true,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: EnvironmentId.make("environment-host"),
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "tailscale", host: "sol.tail1234.ts.net" },
    });
  });

  it("leaves a bare desktop SSH alias for the editor to resolve through SSH config", () => {
    const state = resolveRemoteOpenState({
      target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
      routes: [sshRoute({ alias: "sol", username: null })],
      isDesktopRenderer: true,
      remoteOpenTargets: [
        { kind: "tailscale", host: "sol.tail1234.ts.net", username: "server-user" },
      ],
      hostEnvironmentId: null,
    });
    expect(state).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } });
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+sol/work/project?windowId=_blank");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/sol/work/project");
    expect(
      buildRemoteOpenUrl({ editor: "idea", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=sol&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject",
    );
  });

  it.each([
    { alias: "server", username: "admin-user" },
    { alias: "admin-user@server", username: null },
    { alias: "old-user@server", username: "admin-user" },
    { alias: "admin-user@server", username: "" },
    { alias: "admin-user@server", username: "  " },
  ])("keeps one login username in editor links for $alias (username: '$username')", (sshTarget) => {
    const state = resolveRemoteOpenState({
      target: new SshConnectionTarget({ environmentId, label: "server", connectionId: "ssh-1" }),
      routes: [sshRoute(sshTarget)],
      isDesktopRenderer: true,
      remoteOpenTargets: TAILSCALE_TARGETS,
      hostEnvironmentId: null,
    });
    expect(state.mode).toBe("remote-links");
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+admin-user%40server/work/project?windowId=_blank");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/admin-user@server/work/project");
    expect(
      buildRemoteOpenUrl({ editor: "idea", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=server&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject&u=admin-user",
    );
  });

  it("uses the advertised login username in editor links over a relay", () => {
    const state = resolveRemoteOpenState({
      target: new RelayConnectionTarget({ environmentId, label: "server" }),
      routes: [],
      isDesktopRenderer: false,
      remoteOpenTargets: [
        { kind: "tailscale", host: "server.tail1234.ts.net", username: "admin-user" },
      ],
      hostEnvironmentId: null,
    });
    expect(state.mode).toBe("remote-links");
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "cursor", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "cursor://vscode-remote/ssh-remote+admin-user%40server.tail1234.ts.net/work/project?windowId=_blank",
    );
  });

  it("reports unavailable when a remote environment advertises no hosts", () => {
    for (const remoteOpenTargets of [[], undefined] as const) {
      expect(
        resolveRemoteOpenState({
          target: new RelayConnectionTarget({ environmentId, label: "sol" }),
          routes: [],
          isDesktopRenderer: false,
          remoteOpenTargets,
          hostEnvironmentId: null,
        }),
      ).toEqual({ mode: "remote-unavailable", confirmed: true, reasons: [] });
    }
  });

  it.each([
    {
      name: "a probe that has not answered leaves the route unknown",
      remoteOpenStatus: { resolved: false, unavailableReasons: [] },
      expected: { confirmed: false, reasons: [] },
    },
    {
      name: "a finished probe confirms there is no route and says why",
      remoteOpenStatus: {
        resolved: true,
        unavailableReasons: ["sshd-not-listening", "tailscale-ssh-unsupported-on-windows"],
      },
      expected: {
        confirmed: true,
        reasons: ["sshd-not-listening", "tailscale-ssh-unsupported-on-windows"],
      },
    },
  ] as const)("$name", ({ remoteOpenStatus, expected }) => {
    expect(
      resolveRemoteOpenState({
        target: new RelayConnectionTarget({ environmentId, label: "windows-host" }),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: [],
        remoteOpenStatus,
        hostEnvironmentId: null,
      }),
    ).toEqual({ mode: "remote-unavailable", ...expected });
  });

  const resolveWithSshConfig = (
    sshConfigHosts: ReadonlyArray<{ readonly alias: string; readonly hostname: string }>,
  ) =>
    resolveRemoteOpenState({
      target: new RelayConnectionTarget({ environmentId, label: "windows-host" }),
      routes: [],
      isDesktopRenderer: true,
      remoteOpenTargets: [
        { kind: "tailscale", host: "windows-host.tail1234.ts.net", username: "claude" },
        { kind: "mdns", host: "windows-host.local", username: "claude" },
      ],
      sshConfigHosts,
      hostEnvironmentId: null,
    });

  it.each([
    { name: "alias is an advertised name", alias: "Windows-Host.local", hostname: "192.168.1.20" },
    { name: "HostName is an advertised name", alias: "win", hostname: "Windows-Host.local" },
  ])("prefers this computer's SSH config Host when its $name", (sshConfigHost) => {
    // No username: the Host entry's own User and IdentityFile apply.
    expect(
      resolveWithSshConfig([{ alias: "other", hostname: "other.example" }, sshConfigHost]),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "ssh-alias", host: sshConfigHost.alias },
    });
  });

  it.each([
    // `Host windows-host` may be a different machine that only shares the short name.
    { name: "shares only the machine's short name", alias: "windows-host", hostname: "10.0.0.5" },
    { name: "has the short name as its HostName", alias: "win", hostname: "windows-host" },
    { name: "is unrelated", alias: "other", hostname: "other.example" },
  ])("keeps the advertised name and username when an SSH config Host $name", (sshConfigHost) => {
    expect(resolveWithSshConfig([sshConfigHost])).toEqual({
      mode: "remote-links",
      host: { kind: "tailscale", host: "windows-host.tail1234.ts.net", username: "claude" },
    });
  });

  it("keeps the advertised order when several SSH config Hosts match", () => {
    expect(
      resolveWithSshConfig([
        { alias: "win-lan", hostname: "windows-host.local" },
        { alias: "win-tailnet", hostname: "windows-host.tail1234.ts.net" },
      ]),
    ).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "win-tailnet" } });
  });

  it("uses a saved SSH route's alias when a Tailscale route is preferred", () => {
    const target = new BearerConnectionTarget({
      environmentId,
      label: "sol",
      connectionId: "ts-1",
    });
    const state = resolveRemoteOpenState({
      target,
      routes: [
        {
          target,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "ts-1",
              environmentId,
              label: "sol",
              httpBaseUrl: "https://sol.tail1234.ts.net",
              wsBaseUrl: "wss://sol.tail1234.ts.net",
              network: "tailscale",
            }),
          ),
        },
        sshRoute({ alias: "sol-alias", username: null }),
      ],
      isDesktopRenderer: false,
      remoteOpenTargets: [
        { kind: "tailscale", host: "sol.tail1234.ts.net", username: "server-user" },
      ],
      hostEnvironmentId: null,
    });
    expect(state).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "sol-alias" } });
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/sol-alias/work/project");
  });
});

describe("retainKnownRemoteOpenState", () => {
  const links: RemoteOpenState = {
    mode: "remote-links",
    host: { kind: "tailscale", host: "windows-host.tail1234.ts.net" },
  };
  const unknown: RemoteOpenState = { mode: "remote-unavailable", confirmed: false, reasons: [] };
  const none: RemoteOpenState = {
    mode: "remote-unavailable",
    confirmed: true,
    reasons: ["sshd-not-listening"],
  };

  it("keeps a known route through a snapshot the host has not probed for", () => {
    // A reconnect's first snapshot and a timed-out server.getConfig both carry no targets.
    expect(retainKnownRemoteOpenState(links, unknown, false)).toBe(links);
    // An older server cannot say whether its empty list is final.
    expect(
      retainKnownRemoteOpenState(
        links,
        { mode: "remote-unavailable", confirmed: true, reasons: [] },
        false,
      ),
    ).toBe(links);
    expect(retainKnownRemoteOpenState(none, unknown, false)).toBe(none);
  });

  it("drops the route once a finished probe finds none", () => {
    expect(retainKnownRemoteOpenState(links, none, true)).toBe(none);
  });

  it("forgets a saved SSH route that was removed before the host answered", () => {
    const saved: RemoteOpenState = {
      mode: "remote-links",
      host: { kind: "ssh-alias", host: "sol-alias" },
    };
    expect(retainKnownRemoteOpenState(saved, unknown, false, true)).toBe(unknown);
    expect(retainKnownRemoteOpenState(saved, unknown, false, false)).toBe(saved);
  });

  it("shows the unknown state until the first probe answers", () => {
    expect(retainKnownRemoteOpenState(null, unknown, false)).toBe(unknown);
    expect(retainKnownRemoteOpenState(unknown, links, false)).toBe(links);
  });
});

describe("remoteFallbackEditors", () => {
  it.each([
    {
      // iPadOS Safari requests the desktop site with a Macintosh user agent by default.
      device: "iPad with a desktop user agent",
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
    },
    {
      device: "iPhone",
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
    },
    {
      device: "Android phone",
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
      platform: "Linux armv81",
      maxTouchPoints: 5,
    },
  ])("offers no desktop editor for remote links on an $device", ({ device: _, ...identity }) => {
    expect(remoteFallbackEditors(identity)).toEqual([]);
  });

  it("keeps the VS Code fallback for remote links on a Mac", () => {
    expect(
      remoteFallbackEditors({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toEqual(["vscode"]);
  });
});

describe("buildRemoteOpenUrl", () => {
  it("roots Windows paths", () => {
    expect(
      buildRemoteOpenUrl({ editor: "vscode", host: "sol", absolutePath: "C:\\Users\\theo" }),
    ).toBe("vscode://vscode-remote/ssh-remote+sol/C%3A/Users/theo?windowId=_blank");
  });

  it("keeps a plus in the SSH username through Remote-SSH's authority parsing", () => {
    const url = buildRemoteOpenUrl({
      editor: "vscode",
      host: "ssh.example.com",
      username: "vm+demo",
      absolutePath: "/workspace/project",
    });
    // VS Code decodes the authority, then Remote-SSH (0.129) takes `authority.split("+")[1]` and
    // reads it as hex-encoded JSON `{ hostName, user }` or as `user@host`.
    const authority = decodeURIComponent(new URL(url ?? "").pathname.split("/")[1] ?? "");
    const destination = authority.split("+")[1] ?? "";
    const hexBytes = /^(?:[0-9a-f]{2})+$/i.test(destination)
      ? destination.match(/../g)?.map((byte) => Number.parseInt(byte, 16))
      : undefined;
    const resolved =
      hexBytes === undefined
        ? destination.match(/^(?:(?<user>.*)@)?(?<hostName>.+?)$/)?.groups
        : JSON.parse(new TextDecoder().decode(new Uint8Array(hexBytes)));
    expect({ user: resolved?.user, hostName: resolved?.hostName }).toEqual({
      user: "vm+demo",
      hostName: "ssh.example.com",
    });
  });

  it("asks VS Code to open a remote project folder in a new window", () => {
    // Without windowId=_blank, VS Code reuses (and replaces) the last active window.
    const url = buildRemoteOpenUrl({
      editor: "vscode",
      host: "sol",
      absolutePath: "/work/project",
    });
    expect(new URL(url ?? "").searchParams.get("windowId")).toBe("_blank");
  });

  it("drops the Windows drive letter for Zed", () => {
    expect(
      buildRemoteOpenUrl({ editor: "zed", host: "sol", absolutePath: "C:\\Users\\theo" }),
    ).toBe("zed://ssh/sol/Users/theo");
    expect(buildRemoteOpenUrl({ editor: "zed", host: "sol", absolutePath: "/C:/project" })).toBe(
      "zed://ssh/sol/C%3A/project",
    );
  });

  it("adds a file position only for confirmed VS Code-family file targets", () => {
    const targets = [
      ["vscode", true, "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md:1:1"],
      ["cursor", true, "cursor://vscode-remote/ssh-remote+sol/tmp/my%20file.md:1:1"],
      ["vscode", false, "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md?windowId=_blank"],
      [
        "vscode",
        undefined,
        "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md?windowId=_blank",
      ],
      ["zed", true, "zed://ssh/sol/tmp/my%20file.md"],
      [
        "pycharm",
        true,
        "jetbrains://gateway/ssh/environment?h=sol&launchIde=true&ideHint=PY&projectHint=%2Ftmp%2Fmy+file.md",
      ],
    ] as const;

    for (const [editor, isFile, expected] of targets) {
      expect(
        buildRemoteOpenUrl({
          editor,
          host: "sol",
          absolutePath: "/tmp/my file.md",
          ...(isFile === undefined ? {} : { isFile }),
        }),
        `${editor}, isFile=${isFile}`,
      ).toBe(expected);
    }
  });
});
