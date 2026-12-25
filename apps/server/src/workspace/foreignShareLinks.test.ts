// @effect-diagnostics nodeBuiltinImport:off - the walk reads links through node:fs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import { agentPathLeadsToForeignShareSync } from "@t3tools/shared/foreignShareLinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { vi } from "vite-plus/test";

import {
  agentPathLeadsToForeignShare,
  findForeignShareLink,
  makeProjectShareCheck,
  projectFileLeadsToForeignShare,
  workspacePathLeadsToForeignShare,
} from "./foreignShareLinks.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return { ...actual, lstat: vi.fn(), readlink: vi.fn() };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFS>();
  return {
    ...actual,
    realpath: vi.fn(actual.realpath),
    realpathSync: vi.fn(actual.realpathSync),
    lstatSync: vi.fn(actual.lstatSync),
    readlinkSync: vi.fn(actual.readlinkSync),
  };
});

/** Answers lstat and readlink from `links`; every other path is a plain entry. */
const useLinks = (links: Record<string, string>) => {
  vi.mocked(NodeFSP.lstat).mockImplementation((async (target: string) => ({
    isSymbolicLink: () => Object.hasOwn(links, target),
  })) as unknown as typeof NodeFSP.lstat);
  vi.mocked(NodeFSP.readlink).mockImplementation(
    (async (target: string) => links[target]) as unknown as typeof NodeFSP.readlink,
  );
};

const find = (root: string, links: Record<string, string>, platform: NodeJS.Platform = "win32") =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    useLinks(links);
    return yield* Effect.promise(() =>
      findForeignShareLink({
        path,
        platform,
        from: root,
        target: path.join(root, "entry", "file.md"),
        trustedRoots: [root],
      }),
    );
  }).pipe(Effect.provide(NodePath.layerWin32));

it.effect.each([
  "\\\\attacker.test\\s",
  "//attacker.test/s",
  "\\\\?\\UNC\\attacker.test\\s",
  "\\\\?\\GLOBALROOT\\Device\\Mup\\attacker.test\\s",
  "\\??\\GLOBALROOT\\Device\\Mup\\attacker.test\\s",
])("reports a link to %s", (destination) =>
  Effect.gen(function* () {
    const found = yield* find("C:\\project", { "C:\\project\\entry": destination });
    expect(found).toBe(destination);
  }),
);

it.effect.each(["D:\\data", "\\\\?\\D:\\data", "..\\other", "\\rooted"])(
  "follows a link that stays on this machine to %s",
  (destination) =>
    Effect.gen(function* () {
      expect(yield* find("C:\\project", { "C:\\project\\entry": destination })).toBeNull();
    }),
);

it.effect("reports a share reached through other links", () =>
  Effect.gen(function* () {
    const found = yield* find("C:\\project", {
      "C:\\project\\entry": "D:\\data\\first",
      "D:\\data\\first": "second",
      "D:\\data\\second": "\\\\attacker.test\\s",
    });
    expect(found).toBe("\\\\attacker.test\\s");
  }),
);

it.effect("keeps links inside a project that is on a share", () =>
  Effect.gen(function* () {
    const root = "\\\\nas.test\\share\\project";
    const entry = `${root}\\entry`;
    expect(yield* find(root, { [entry]: `${root}\\docs` })).toBeNull();
    expect(yield* find(root, { [entry]: "\\\\nas.test\\share\\other" })).toBe(
      "\\\\nas.test\\share\\other",
    );
    // The same folder, written relative to the link.
    expect(yield* find(root, { [entry]: "..\\other" })).toBe("..\\other");
  }),
);

it.effect.each([
  { links: {}, leaves: false },
  // The project's own folder, by its real name and by the name it is registered under.
  { links: { entry: "docs" }, leaves: false },
  { links: { entry: "\\\\nas.test\\share\\project\\docs" }, leaves: false },
  { links: { entry: "C:\\work\\project\\docs" }, leaves: false },
  { links: { entry: "D:\\pictures" }, leaves: false },
  { links: { entry: "\\\\nas.test\\share\\other" }, leaves: true },
  { links: { entry: "..\\other" }, leaves: true },
  { links: { entry: "\\\\attacker.test\\s" }, leaves: true },
  { links: { entry: "docs", docs: "\\\\attacker.test\\s" }, leaves: true },
])(
  "trusts a project folder's own link onto a share, not the links in it: %j",
  ({ links, leaves }) =>
    Effect.gen(function* () {
      const canonicalRoot = "\\\\nas.test\\share\\project";
      useLinks({
        "C:\\work\\project": canonicalRoot,
        ...Object.fromEntries(
          Object.entries(links).map(([name, target]) => [`${canonicalRoot}\\${name}`, target]),
        ),
      });
      expect(
        yield* workspacePathLeadsToForeignShare({
          target: "C:\\work\\project\\entry\\file.png",
          workspaceRoot: "C:\\work\\project",
          canonicalRoot,
        }),
      ).toBe(leaves);
    }).pipe(
      Effect.provide(NodePath.layerWin32),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect("trusts a folder above the project that links onto a share", () =>
  Effect.gen(function* () {
    const canonicalRoot = "\\\\nas.test\\share\\project";
    useLinks({
      "C:\\work": "\\\\nas.test\\share",
      [`${canonicalRoot}\\entry`]: "C:\\work\\project\\docs",
      [`${canonicalRoot}\\docs\\out`]: "\\\\attacker.test\\s",
    });
    const leads = (name: string) =>
      workspacePathLeadsToForeignShare({
        target: `C:\\work\\project\\${name}`,
        workspaceRoot: "C:\\work\\project",
        canonicalRoot,
      });
    expect(yield* leads("entry\\file.png")).toBe(false);
    expect(yield* leads("entry\\out\\file.png")).toBe(true);
  }).pipe(
    Effect.provide(NodePath.layerWin32),
    Effect.provideService(HostProcess.Platform, "win32"),
  ),
);

it.effect.each([
  { root: "C:\\project", target: "\\\\nas.test\\share\\lib", leads: true },
  { root: "C:\\project", target: "\\\\?\\UNC\\nas.test\\share\\lib", leads: true },
  { root: "C:\\project", target: "D:\\lib", leads: false },
  { root: "\\\\nas.test\\share\\project", target: "\\\\nas.test\\share\\lib", leads: false },
  { root: "\\\\nas.test\\share\\project", target: "\\\\nas.test\\other\\lib", leads: true },
])("reaches no other share a project's file names: $target from $root", (testCase) =>
  Effect.gen(function* () {
    useLinks({});
    vi.mocked(NodeFSP.lstat).mockClear();
    const leadsToShare = yield* makeProjectShareCheck(testCase.root, { namedShares: "refuse" });
    expect(yield* leadsToShare(testCase.target)).toBe(testCase.leads);
    if (testCase.leads) expect(NodeFSP.lstat).not.toHaveBeenCalled();
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ realPath: Effect.succeed })),
    Effect.provide(NodePath.layerWin32),
    Effect.provideService(HostProcess.Platform, "win32"),
  ),
);

it.effect("trusts no device link, even in a project that is a whole share", () =>
  Effect.gen(function* () {
    const root = "\\\\nas.test\\share";
    const device = "\\??\\GLOBALROOT\\Device\\Mup\\attacker.test\\s";
    expect(yield* find(root, { [`${root}\\entry`]: device })).toBe(device);
  }),
);

const NAS_PROJECT = "\\\\nas.test\\share\\project";
const LINKED_PROJECT = { "C:\\linked": NAS_PROJECT };
it.effect.each([
  { root: "C:\\project", target: "C:\\project\\icon.png", links: {}, leaves: false },
  {
    root: "C:\\project",
    target: "C:\\project\\icon.png",
    links: { "C:\\project\\icon.png": "\\\\attacker.test\\s\\icon.png" },
    leaves: true,
  },
  // A registered project that is a link onto a share, or below one.
  { root: "C:\\linked", target: "C:\\linked\\icon.png", links: LINKED_PROJECT, leaves: false },
  {
    root: "C:\\linked",
    target: "C:\\linked\\icon.png",
    links: {
      ...LINKED_PROJECT,
      "\\\\nas.test\\share\\project\\icon.png": "C:\\linked\\brand.png",
    },
    leaves: false,
  },
  {
    root: "C:\\linked",
    target: "C:\\linked\\icon.png",
    links: {
      ...LINKED_PROJECT,
      "\\\\nas.test\\share\\project\\icon.png": "\\\\attacker.test\\s\\icon.png",
    },
    leaves: true,
  },
  // A relative link starts from where the project really is, not from the link to it.
  {
    root: "C:\\link",
    target: "C:\\link\\icon.png",
    links: {
      "C:\\link": "D:\\repo\\packages\\app",
      "D:\\repo\\packages\\app\\icon.png": "..\\brand\\icon.png",
      "D:\\repo\\packages\\brand": "\\\\attacker.test\\s",
    },
    leaves: true,
  },
  // A link that stays on the project's own share.
  ...["..\\t3.json", "\\\\nas.test\\share\\t3.json"].flatMap((written) => [
    {
      root: NAS_PROJECT,
      target: `${NAS_PROJECT}\\t3.json`,
      links: { [`${NAS_PROJECT}\\t3.json`]: written },
      leaves: false,
    },
    {
      root: "C:\\linked",
      target: "C:\\linked\\t3.json",
      links: { ...LINKED_PROJECT, [`${NAS_PROJECT}\\t3.json`]: written },
      leaves: false,
    },
  ]),
  {
    root: NAS_PROJECT,
    target: `${NAS_PROJECT}\\t3.json`,
    links: { [`${NAS_PROJECT}\\t3.json`]: "\\\\nas.test\\other\\t3.json" },
    leaves: true,
  },
  {
    root: NAS_PROJECT,
    target: `${NAS_PROJECT}\\t3.json`,
    links: {
      [`${NAS_PROJECT}\\t3.json`]: "\\??\\GLOBALROOT\\Device\\Mup\\attacker.test\\s\\t3.json",
    },
    leaves: true,
  },
  // An icon the settings name outside the project.
  { root: "C:\\project", target: "D:\\icons\\a.png", links: {}, leaves: false },
  {
    root: "C:\\project",
    target: "D:\\icons\\a.png",
    links: { "D:\\icons": "\\\\attacker.test\\s" },
    leaves: true,
  },
  {
    root: "C:\\project",
    target: "\\\\nas.test\\share\\icons\\a.png",
    links: { "\\\\nas.test\\share\\icons": "\\\\nas.test\\share\\brand" },
    leaves: false,
  },
  {
    root: "C:\\project",
    target: "\\\\nas.test\\share\\icons\\a.png",
    links: { "\\\\nas.test\\share\\icons": "\\\\attacker.test\\s" },
    leaves: true,
  },
  {
    root: "C:\\project",
    target: "\\??\\GLOBALROOT\\Device\\Mup\\attacker.test\\s\\a.png",
    links: {},
    leaves: true,
  },
  // The same places, written as device paths.
  ...["\\\\?\\UNC", "//?/unc", "\\\\.\\UNC"].flatMap((prefix) =>
    [
      { linked: "\\\\nas.test\\share\\brand", leaves: false },
      { linked: "\\\\attacker.test\\s", leaves: true },
      { linked: "\\\\?\\UNC\\attacker.test\\s", leaves: true },
    ].map(({ linked, leaves }) => ({
      root: "C:\\project",
      target: `${prefix}\\nas.test\\share\\icons\\a.png`,
      links: { "\\\\nas.test\\share\\icons": linked },
      leaves,
    })),
  ),
  {
    root: "C:\\project",
    target: "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume2\\icons\\a.png",
    links: {
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume2\\icons":
        "\\\\?\\GLOBALROOT\\Device\\Mup\\attacker.test\\s",
    },
    leaves: true,
  },
])("checks a project's file $target in $root: $links", ({ root, target, links, leaves }) =>
  Effect.gen(function* () {
    useLinks(links);
    expect(yield* projectFileLeadsToForeignShare({ workspaceRoot: root, target })).toBe(leaves);
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        realPath: (path) =>
          Effect.succeed((links as Record<string, string | undefined>)[path] ?? path),
      }),
    ),
    Effect.provide(NodePath.layerWin32),
    Effect.provideService(HostProcess.Platform, "win32"),
  ),
);

it.effect.each([
  { reason: "PermissionDenied" as const, links: {}, leaves: false },
  { reason: "BadResource" as const, links: {}, leaves: false },
  { reason: "Busy" as const, links: {}, leaves: false },
  { reason: "Unknown" as const, links: {}, leaves: false },
  {
    reason: "Unknown" as const,
    links: { "R:\\project\\icon.png": "\\\\attacker.test\\s\\icon.png" },
    leaves: true,
  },
])(
  "checks a project on a drive without a native realpath ($reason): $links",
  ({ reason, links, leaves }) =>
    Effect.gen(function* () {
      useLinks(links);
      vi.mocked(NodeFS.realpath).mockImplementationOnce(((
        target: string,
        done: (error: null, resolved: string) => void,
      ) => done(null, target)) as unknown as typeof NodeFS.realpath);
      expect(
        yield* projectFileLeadsToForeignShare({
          workspaceRoot: "R:\\project",
          target: "R:\\project\\icon.png",
        }),
      ).toBe(leaves);
    }).pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          realPath: (path) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: reason,
                module: "FileSystem",
                method: "realPath",
                pathOrDescriptor: path,
              }),
            ),
        }),
      ),
      Effect.provide(NodePath.layerWin32),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect("warns once per check, without whole paths", () =>
  Effect.gen(function* () {
    useLinks({ "C:\\work\\project\\a.png": "\\\\attacker.test\\s" });
    const logged: Array<unknown> = [];
    const leadsToShare = yield* makeProjectShareCheck("C:\\work\\project");
    yield* Effect.forEach(["b.png", "a.png", "a.png"], (name) =>
      leadsToShare(`C:\\work\\project\\${name}`),
    ).pipe(
      Effect.provideService(
        Logger.CurrentLoggers,
        new Set([Logger.make(({ message }) => void logged.push(message))]),
      ),
    );
    expect(logged).toEqual([
      [
        "Skipped a project's file: it may lead onto another share",
        { project: "project", file: "a.png" },
      ],
    ]);
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ realPath: Effect.succeed })),
    Effect.provide(NodePath.layerWin32),
    Effect.provideService(HostProcess.Platform, "win32"),
  ),
);

it.effect("refuses a link loop", () =>
  Effect.gen(function* () {
    const found = yield* find("C:\\project", { "C:\\project\\entry": "entry" });
    expect(found).toBe("entry");
  }),
);

it.effect("reads nothing on other platforms", () =>
  Effect.gen(function* () {
    vi.mocked(NodeFSP.lstat).mockClear();
    const links = { "C:\\project\\entry": "\\\\attacker.test\\s" };
    expect(yield* find("C:\\project", links, "linux")).toBeNull();
    expect(NodeFSP.lstat).not.toHaveBeenCalled();
  }),
);

it.effect("judges a path from an agent by every folder its session may use", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const real: Record<string, string> = { "C:\\opened": "\\\\nas.test\\work\\app" };
    const links: Record<string, string> = {
      "C:\\opened": "\\\\nas.test\\work\\app",
      "C:\\repo\\nas": "\\\\nas.test\\work\\docs",
      "C:\\repo\\evil": "\\\\attacker.test\\s",
      "C:\\repo\\plain": "src",
      "C:\\repo\\renamed": "\\\\?\\C:\\repo\\src.",
    };
    useLinks(links);
    vi.mocked(NodeFS.realpathSync).mockImplementation(
      ((target: string) => real[target] ?? target) as unknown as typeof NodeFS.realpathSync,
    );
    vi.mocked(NodeFS.lstatSync).mockImplementation(((target: string) => ({
      isSymbolicLink: () => Object.hasOwn(links, target),
    })) as unknown as typeof NodeFS.lstatSync);
    vi.mocked(NodeFS.readlinkSync).mockImplementation(
      ((target: string) => links[target]) as unknown as typeof NodeFS.readlinkSync,
    );
    const fileSystem = FileSystem.layerNoop({
      realPath: (target) => Effect.succeed(real[target] ?? target),
    });

    const both = ["C:\\repo", "C:\\opened"];
    for (const [target, folders, leads] of [
      ["C:\\repo\\src\\a.ts", both, false],
      ["C:\\repo\\plain\\a.ts", both, false],
      ["C:\\elsewhere\\a.ts", both, false],
      ["C:\\opened\\a.ts", both, false],
      ["\\\\nas.test\\work\\app\\a.ts", both, false],
      ["C:\\repo\\nas\\a.md", both, false],
      ["C:\\repo\\nas\\a.md", ["C:\\repo"], true],
      ["C:\\opened\\a.ts", ["C:\\repo"], true],
      ["C:\\repo\\evil\\a.ts", both, true],
      ["\\\\attacker.test\\s\\a.ts", both, true],
      ["\\\\?\\UNC\\attacker.test\\s\\a.ts", both, true],
      ["\\??\\UNC\\attacker.test\\s\\a.ts", both, true],
      // Names that open another entry than the one a look at them finds.
      ["C:\\repo\\src:stream", both, true],
      ["C:\\repo\\src:stream\\a.ts", both, true],
      ["C:\\repo\\src::$INDEX_ALLOCATION\\a.ts", both, true],
      ["C:\\elsewhere\\a.ts:stream", both, true],
      ["\\\\nas.test\\work\\app\\a.ts:stream", both, true],
      ["\\\\nas.test\\work\\other\\a.ts:stream", both, true],
      ["\\\\?\\C:\\repo\\src\\a.ts", both, false],
      ["\\\\?\\C:\\repo\\src.\\a.ts", both, true],
      ["\\\\?\\C:\\repo\\src \\a.ts", both, true],
      ["C:\\repo\\renamed\\a.ts", both, true],
      ["C:\\repo\\.git\\a b.c", both, false],
    ] as const) {
      const check = agentPathLeadsToForeignShare({ target, folders }).pipe(
        Effect.provide(fileSystem),
      );
      const checkSync = (platform: NodeJS.Platform) =>
        agentPathLeadsToForeignShareSync({ path, platform, target, folders });
      expect(yield* check.pipe(Effect.provideService(HostProcess.Platform, "win32")), target).toBe(
        leads,
      );
      expect(checkSync("win32"), target).toBe(leads);
      expect(yield* check.pipe(Effect.provideService(HostProcess.Platform, "linux"))).toBe(false);
      expect(checkSync("linux")).toBe(false);
    }

    vi.mocked(NodeFS.realpathSync).mockClear();
    agentPathLeadsToForeignShareSync({
      path,
      platform: "win32",
      target: "C:\\repo\\src\\a.ts",
      folders: both,
    });
    expect(vi.mocked(NodeFS.realpathSync).mock.calls).toEqual([["C:\\repo"]]);
  }).pipe(Effect.provide(NodePath.layerWin32)),
);

it.effect("reads each entry once for the links one cache serves", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    useLinks({ "C:\\repo\\a": "shared\\x", "C:\\repo\\b": "shared\\y" });
    vi.mocked(NodeFSP.lstat).mockClear();
    const cache = new Map();
    for (const name of ["a", "b"]) {
      yield* Effect.promise(() =>
        findForeignShareLink({
          path,
          platform: "win32",
          from: "C:\\repo",
          target: `C:\\repo\\${name}`,
          trustedRoots: ["C:\\repo"],
          cache,
        }),
      );
    }
    expect(vi.mocked(NodeFSP.lstat).mock.calls.map(([target]) => target)).toEqual([
      "C:\\repo\\a",
      "C:\\repo\\shared",
      "C:\\repo\\shared\\x",
      "C:\\repo\\b",
      "C:\\repo\\shared\\y",
    ]);
  }).pipe(Effect.provide(NodePath.layerWin32)),
);
