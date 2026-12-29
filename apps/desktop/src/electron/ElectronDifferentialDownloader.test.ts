// @effect-diagnostics nodeBuiltinImport:off -- Fake Electron net request and response emitters.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";
import { NsisUpdater } from "electron-updater/out/NsisUpdater.js";
import type { DownloadUpdateOptions } from "electron-updater/out/AppUpdater.js";
import { FileWithEmbeddedBlockMapDifferentialDownloader } from "electron-updater/out/differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader.js";
import { GenericDifferentialDownloader } from "electron-updater/out/differentialDownloader/GenericDifferentialDownloader.js";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider.js";
import { expect, it, vi } from "vite-plus/test";

type Options = ConstructorParameters<typeof GenericDifferentialDownloader>[2];
type BlockMap = Parameters<GenericDifferentialDownloader["download"]>[0];

// electron-updater's own dependency, which apps/desktop does not declare.
const { CancellationToken } = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("electron-updater"),
)("builder-util-runtime") as { CancellationToken: new () => Options["cancellationToken"] };

// The first block is copied from the old file; the second has to be downloaded.
const BLOCK = 1 << 17;
const blockMap = (second: string): BlockMap =>
  ({
    version: "2",
    files: [{ name: "file", offset: 0, checksums: ["same", second], sizes: [BLOCK, BLOCK] }],
  }) as unknown as BlockMap;

function setup() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "electron-differential-"));
  const newFile = NodePath.join(dir, "new");
  const oldFile = NodePath.join(dir, "old");
  NodeFS.writeFileSync(oldFile, Buffer.alloc(BLOCK * 2, "o"));
  const requested = Promise.withResolvers<NodeEvents.EventEmitter & { abort: () => void }>();
  const executor = new ElectronHttpExecutor();
  executor.createRequest = (_options, callback) => {
    const request = Object.assign(new NodeEvents.EventEmitter(), {
      abort: vi.fn(),
      end: () => requested.resolve(request),
    });
    request.on("response", callback);
    return request as unknown as Electron.ClientRequest;
  };
  const cancellationToken = new CancellationToken();
  const info = { url: "new", size: BLOCK * 2, blockMapSize: 16, sha512: "unused" };
  const options: Options = {
    newUrl: new URL("https://example.com/new"),
    oldFile,
    newFile,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    requestHeaders: null,
    isUseMultipleRangeRequest: false,
    cancellationToken,
    onProgress: () => {},
  };
  return {
    cancellationToken,
    executor,
    info,
    newFile,
    options,
    request: requested.promise,
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

it("releases the new file when a stalled range request is cancelled", async () => {
  using test = setup();
  const result = new GenericDifferentialDownloader(test.info, test.executor, test.options).download(
    blockMap("old"),
    blockMap("new"),
  );
  const request = await test.request;
  const response = Object.assign(new NodeStream.PassThrough(), {
    statusCode: 206,
    headers: { "content-range": `bytes ${BLOCK}-${2 * BLOCK - 1}/${2 * BLOCK}` },
  });
  request.emit("response", response);

  test.cancellationToken.cancel();

  await expect(result).rejects.toThrow("cancelled");
  expect(request.abort).toHaveBeenCalledOnce();
  // The next download writes the same path; bytes the old request still delivers must not land in it.
  NodeFS.writeFileSync(test.newFile, "next download");
  response.end("late");
  await NodeEvents.EventEmitter.once(response.resume(), "end");
  expect(NodeFS.readFileSync(test.newFile, "utf8")).toBe("next download");
});

it("stops reading an embedded block map when the download is cancelled", async () => {
  using test = setup();
  const result = new FileWithEmbeddedBlockMapDifferentialDownloader(
    test.info,
    test.executor,
    test.options,
  ).download();
  const request = await test.request;

  test.cancellationToken.cancel();

  await expect(result).rejects.toThrow("cancelled");
  expect(request.abort).toHaveBeenCalledOnce();
  expect(NodeFS.existsSync(test.newFile)).toBe(false);
});

class TestNsisUpdater extends NsisUpdater {
  override doDownloadUpdate(options: DownloadUpdateOptions) {
    return super.doDownloadUpdate(options);
  }
}

function nsisFeed(fault?: "missing-map" | "no-range" | "bad-range" | "bad-bytes" | "bad-full") {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nsis-feed-"));
  const config = NodePath.join(dir, "app-update.yml");
  const cache = NodePath.join(dir, "syy3code-updater");
  NodeFS.writeFileSync(config, "updaterCacheDirName: syy3code-updater\n");
  NodeFS.mkdirSync(cache);
  const installer = (version: string) =>
    Buffer.concat([Buffer.alloc(BLOCK, "o"), Buffer.alloc(BLOCK, version)]);
  const install = (version: string) =>
    NodeFS.writeFileSync(NodePath.join(cache, "installer.exe"), installer(version));
  const executor = new ElectronHttpExecutor();
  const requests: Array<string | undefined> = [];
  const abortRange = vi.fn();
  executor.downloadToBuffer = async (url) => {
    if (fault === "missing-map" || !url.pathname.endsWith(".exe.blockmap")) {
      throw new Error("HTTP 404");
    }
    return NodeZlib.gzipSync(JSON.stringify(blockMap(url.pathname)));
  };
  executor.createRequest = (options, callback) => {
    const range = options.headers?.range as string | undefined;
    requests.push(range);
    const version = /\/v([^/]+)\//.exec(options.path ?? "")?.[1] ?? "";
    const full = installer(version);
    const partial = range !== undefined && fault !== "no-range";
    const body = partial ? full.subarray(BLOCK) : full;
    const response = Object.assign(new NodeStream.PassThrough(), {
      statusCode: partial ? 206 : 200,
      headers: {
        "content-length": String(body.length),
        ...(partial
          ? {
              "content-range":
                fault === "bad-range"
                  ? `bytes 0-${BLOCK - 1}/${full.length}`
                  : `bytes ${BLOCK}-${full.length - 1}/${full.length}`,
            }
          : {}),
      },
    });
    const request = Object.assign(new NodeEvents.EventEmitter(), {
      abort: () => {
        abortRange();
        response.destroy();
        queueMicrotask(() => request.emit("abort"));
      },
      end: () =>
        queueMicrotask(() => {
          if ((partial && fault === "bad-bytes") || fault === "bad-full") body.fill("x");
          request.emit("response", response);
          response.end(body);
        }),
    });
    request.on("response", callback);
    return request as unknown as Electron.ClientRequest;
  };

  const update = async (from: string, to: string) => {
    const updater = new TestNsisUpdater(null, {
      version: from,
      name: "syy3code",
      isPackaged: true,
      appUpdateConfigPath: config,
      userDataPath: dir,
      baseCachePath: dir,
      whenReady: async () => {},
      relaunch: () => {},
      quit: () => {},
      onQuit: () => {},
    });
    updater.logger = null;
    Object.assign(updater, { httpExecutor: executor });
    const url = "https://example.com/releases/download/";
    const provider = new GenericProvider({ provider: "generic", url }, updater, {
      executor,
      platform: "win32",
      isUseMultipleRangeRequest: false,
    });
    const full = installer(to);
    const fileUrl = `${url}v${to}/syy3code-${to}-x64.exe`;
    const sha512 = NodeCrypto.createHash("sha512").update(full).digest("base64");
    const [file] = await updater.doDownloadUpdate({
      updateInfoAndProvider: {
        provider,
        info: {
          version: to,
          files: [{ url: fileUrl, size: full.length, sha512 }],
          path: fileUrl,
          sha512,
          releaseDate: "2026-12-28T00:00:00Z",
        },
      },
      requestHeaders: {},
      cancellationToken: new CancellationToken(),
      disableDifferentialDownload: false,
      disableWebInstaller: true,
    });
    expect(NodeFS.readFileSync(file!)).toEqual(full);
  };
  return {
    install,
    update,
    requests,
    abortRange,
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

const secondBlockRange = `bytes=${BLOCK}-${2 * BLOCK - 1}`;

it.each([
  { cached: true, firstRequest: secondBlockRange },
  { cached: false, firstRequest: undefined },
])(
  "updates NSIS twice when the earlier installer cache exists: $cached",
  async ({ cached, firstRequest }) => {
    using feed = nsisFeed();
    if (cached) feed.install("1.2.2-rc.4");
    await feed.update("1.2.2-rc.4", "1.2.2-rc.5");
    feed.install("1.2.2-rc.5");
    await feed.update("1.2.2-rc.5", "1.2.2-rc.6");
    expect(feed.requests).toEqual([firstRequest, secondBlockRange]);
  },
);

it.each(["missing-map", "no-range", "bad-range", "bad-bytes", "bad-full"] as const)(
  "falls back to a checksum-verified full installer for %s",
  async (fault) => {
    using feed = nsisFeed(fault);
    feed.install("1.2.2-rc.4");
    const update = feed.update("1.2.2-rc.4", "1.2.2-rc.5");
    if (fault === "bad-full") {
      await expect(update).rejects.toThrow(/sha512 checksum mismatch/);
    } else {
      await update;
    }
    expect(feed.requests).toEqual(
      fault === "missing-map" ? [undefined] : [secondBlockRange, undefined],
    );
    expect(feed.abortRange).toHaveBeenCalledTimes(
      Number(fault === "no-range" || fault === "bad-range"),
    );
  },
);
