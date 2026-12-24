// @effect-diagnostics nodeBuiltinImport:off - the walk reads links through node:fs.
import * as NodeFSP from "node:fs/promises";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import { findForeignShareLink, workspacePathLeadsToForeignShare } from "./foreignShareLinks.ts";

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
