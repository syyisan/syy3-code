// @effect-diagnostics nodeBuiltinImport:off - Node says what the URI of a path is on each OS.
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const electron = vi.hoisted(() => ({
  holdsFiles: true,
  write: vi.fn(async (_items: ReadonlyArray<{ formats: Record<string, string> }>) => undefined),
}));

vi.mock("electron", () => ({
  app: { once: vi.fn(), removeListener: vi.fn() },
  BrowserWindow: { getFocusedWindow: () => ({}) },
  clipboard: { write: electron.write, has: async () => electron.holdsFiles },
  ClipboardItem: class {
    readonly formats: Record<string, string>;
    constructor(formats: Record<string, string>) {
      this.formats = formats;
    }
  },
}));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { copyFile } from "./copyFile.ts";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const URL_OF_FILE = "https://remote.test/api/assets/token/report.txt";
const remote = { environmentId: "remote", path: "/srv/report.txt", url: URL_OF_FILE };

const setup = Effect.fn(function* (platform: NodeJS.Platform = "linux") {
  electron.write.mockReset().mockResolvedValue(undefined);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const stateDir = path.join(root, "userdata");
  yield* fs.makeDirectory(stateDir);
  yield* fs.writeFileString(path.join(stateDir, "environment-id"), "host\n");
  const copies = path.join(stateDir, "copied-files");
  const fetch = vi.fn<Fetch>(async () => new Response("remote bytes"));
  const services = Layer.mergeAll(
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      path,
      stateDir,
      platform,
    } as DesktopEnvironment.DesktopEnvironment["Service"]),
    Layer.succeed(ElectronWindow.ElectronWindow, {
      main: Effect.succeedSome({ webContents: { session: { fetch } } }),
    } as unknown as ElectronWindow.ElectronWindow["Service"]),
    Layer.succeed(HostProcess.Platform, platform),
    Layer.succeed(HostProcess.Environment, {}),
  );
  return {
    fs,
    path,
    root,
    stateDir,
    fetch,
    copy: (input: typeof remote & { name: string }) =>
      copyFile.handler(input).pipe(Effect.provide(services)),
    services,
    copies,
    leftovers: fs.readDirectory(copies).pipe(Effect.orElseSucceed((): string[] => [])),
    /** The formats of the last write, and the file its URI names. */
    clipboard: Effect.gen(function* () {
      const formats = electron.write.mock.lastCall![0][0]!.formats;
      const file = yield* path.fromFileUrl(new URL(formats["text/uri-list"]!));
      return { formats, file };
    }),
  };
});

const streamOf = (pull: (controller: ReadableStreamDefaultController<unknown>) => void) =>
  new Response(new ReadableStream({ pull }) as ReadableStream<Uint8Array>);

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("puts this computer's own file on the clipboard without copying it", () =>
  run(
    Effect.gen(function* () {
      const t = yield* setup();
      const file = t.path.join(t.root, "own file.txt");
      yield* t.fs.writeFileString(file, "own");
      const input = { ...remote, environmentId: "host", path: file, name: "own file.txt" };
      expect(yield* t.copy(input)).toBe("copied");
      const { formats } = yield* t.clipboard;
      const uri = NodeURL.pathToFileURL(file).href;
      expect(uri).toMatch(/^file:\/\/\/.*\/own%20file\.txt$/);
      expect(formats).toEqual({
        "text/uri-list": uri,
        'electron application/osclipboard;format="x-special/gnome-copied-files"': `copy\n${uri}`,
      });
      expect(t.fetch).not.toHaveBeenCalled();

      // The same path on another computer is another file.
      expect(yield* t.copy({ ...input, environmentId: "remote" })).toBe("copied");
      expect(t.fetch).toHaveBeenCalledOnce();
      // The server decides about the app's own state, whatever path the page sends.
      const secret = t.path.join(t.stateDir, "environment-id");
      t.fetch.mockResolvedValueOnce(new Response("no", { status: 404 }));
      expect(yield* t.copy({ ...input, path: secret })).toBe("fetch-failed");
    }),
  ),
);

it.effect("downloads a remote file under a safe name and marks it on Windows", () =>
  run(
    Effect.gen(function* () {
      const t = yield* setup("win32");
      expect(yield* t.copy({ ...remote, name: "..\\nul.txt" })).toBe("copied");
      const { formats, file } = yield* t.clipboard;
      expect(Object.keys(formats)).toEqual(["text/uri-list"]);
      expect(t.path.basename(file)).toBe(".._nul.txt");
      expect(file.startsWith(t.path.join(t.stateDir, "copied-files") + t.path.sep)).toBe(true);
      expect(yield* t.fs.readFileString(file)).toBe("remote bytes");
      expect(yield* t.fs.readFileString(`${file}:Zone.Identifier`)).toContain("ZoneId=3");
    }),
  ),
);

it.effect("keeps a downloaded copy until the clipboard no longer needs it", () =>
  run(
    Effect.gen(function* () {
      const t = yield* setup();
      yield* t.copy({ ...remote, name: "first.txt" });
      const first = yield* t.clipboard;
      t.fetch.mockRejectedValueOnce(new Error("offline"));
      expect(yield* t.copy({ ...remote, name: "failed.txt" })).toBe("fetch-failed");
      expect(yield* t.fs.exists(first.file)).toBe(true);
      expect(yield* t.leftovers).toHaveLength(1);

      yield* t.copy({ ...remote, name: "second.txt" });
      expect(yield* t.fs.exists(first.file)).toBe(false);
      expect(yield* t.leftovers).toHaveLength(1);
    }),
  ),
);

it.effect.each([
  {
    name: "a sign-in page",
    respond: () => new Response("", { headers: { "content-type": "text/html" } }),
    result: "web-page",
  },
  {
    name: "a declared size over the limit",
    respond: () => new Response("x", { headers: { "content-length": String(3 * 1024 ** 3) } }),
    result: "too-large",
  },
  {
    name: "an undeclared size over the limit",
    respond: () => streamOf((stream) => stream.enqueue({ byteLength: 3 * 1024 ** 3 })),
    result: "too-large",
  },
  {
    name: "a transfer that breaks off",
    respond: () => streamOf((stream) => stream.error(new Error("reset"))),
    result: "fetch-failed",
  },
])("leaves nothing behind after $name", ({ respond, result }) =>
  run(
    Effect.gen(function* () {
      const t = yield* setup();
      t.fetch.mockImplementationOnce(async () => respond());
      expect(yield* t.copy({ ...remote, name: "a.txt" })).toBe(result);
      expect(electron.write).not.toHaveBeenCalled();
      expect(yield* t.leftovers).toEqual([]);
    }),
  ),
);

it.effect("never fetches anything but http and https", () =>
  run(
    Effect.gen(function* () {
      const t = yield* setup();
      for (const url of ["file:///etc/passwd", "blob:https://a/1", "nonsense"]) {
        expect(yield* t.copy({ ...remote, url, name: "a" })).toBe("fetch-failed");
      }
      expect(t.fetch).not.toHaveBeenCalled();
    }),
  ),
);

it.effect("gives up on a transfer that stalls, and closes its connection", () =>
  run(
    Effect.gen(function* () {
      const t = yield* setup();
      const stalled = Promise.withResolvers<AbortSignal>();
      t.fetch.mockImplementationOnce(async (_url, init) => {
        return new Response(
          new ReadableStream({ pull: () => stalled.resolve(init.signal as AbortSignal) }),
        );
      });
      const copy = yield* t.copy({ ...remote, name: "a.txt" }).pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => stalled.promise);
      yield* TestClock.adjust("31 seconds");
      expect(yield* Fiber.join(copy)).toBe("fetch-failed");
      expect(signal.aborted).toBe(true);
      expect(yield* t.leftovers).toEqual([]);
    }),
  ),
);

it.effect("lets only the newest copy reach the clipboard", () =>
  run(
    Effect.gen(function* () {
      const t = yield* setup();
      const started = Promise.withResolvers<void>();
      t.fetch.mockImplementationOnce(() => {
        started.resolve();
        return new Promise(() => {});
      });
      const slow = yield* t.copy({ ...remote, name: "slow.txt" }).pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      expect(yield* t.copy({ ...remote, name: "new.txt" })).toBe("copied");
      expect(yield* Fiber.join(slow)).toBe("superseded");
      expect(electron.write).toHaveBeenCalledOnce();
      expect(yield* t.leftovers).toHaveLength(1);
    }),
  ),
);

it.effect("keeps a file written to the clipboard when a newer copy fails", () =>
  run(
    Effect.gen(function* () {
      const t = yield* setup();
      const writing = Promise.withResolvers<void>();
      const written = Promise.withResolvers<undefined>();
      electron.write.mockImplementationOnce(() => {
        writing.resolve();
        return written.promise;
      });
      const first = yield* t.copy({ ...remote, name: "first.txt" }).pipe(Effect.forkChild);
      yield* Effect.promise(() => writing.promise);
      t.fetch.mockResolvedValueOnce(new Response("no", { status: 404 }));
      expect(yield* t.copy({ ...remote, name: "new.txt" })).toBe("fetch-failed");
      written.resolve(undefined);
      expect(yield* Fiber.join(first)).toBe("superseded");
      const { file } = yield* t.clipboard;
      expect(yield* t.fs.exists(file)).toBe(true);
      expect(yield* t.leftovers).toEqual([t.path.basename(t.path.dirname(file))]);
    }),
  ),
);

it.effect("clears an earlier run's copies at launch unless files are on the clipboard", () =>
  run(
    Effect.gen(function* () {
      const t = yield* setup();
      yield* t.fs.makeDirectory(t.path.join(t.copies, "copy-old"), { recursive: true });
      vi.resetModules();
      const launched = yield* Effect.promise(() => import("./copyFile.ts"));
      const launch = launched.removeStaleCopies.pipe(Effect.provide(t.services));
      electron.holdsFiles = true;
      yield* launch;
      expect(yield* t.leftovers).toEqual(["copy-old"]);
      electron.holdsFiles = false;
      yield* launch;
      expect(yield* t.leftovers).toEqual([]);
    }),
  ),
);
