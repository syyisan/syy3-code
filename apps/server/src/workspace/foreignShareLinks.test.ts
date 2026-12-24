// @effect-diagnostics nodeBuiltinImport:off - the walk reads links through node:fs.
import * as NodeFSP from "node:fs/promises";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import {
  findForeignShareLink,
  projectFileLeadsToForeignShare,
  workspacePathLeadsToForeignShare,
} from "./foreignShareLinks.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return { ...actual, lstat: vi.fn(), readlink: vi.fn() };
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

it.effect("trusts no device link, even in a project that is a whole share", () =>
  Effect.gen(function* () {
    const root = "\\\\nas.test\\share";
    const device = "\\??\\GLOBALROOT\\Device\\Mup\\attacker.test\\s";
    expect(yield* find(root, { [`${root}\\entry`]: device })).toBe(device);
  }),
);

const LINKED_PROJECT = { "C:\\linked": "\\\\nas.test\\share\\project" };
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
      "C:\\linked\\icon.png": "\\\\nas.test\\share\\project\\brand.png",
    },
    leaves: false,
  },
  {
    root: "C:\\linked",
    target: "C:\\linked\\icon.png",
    links: { ...LINKED_PROJECT, "C:\\linked\\icon.png": "\\\\attacker.test\\s\\icon.png" },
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
