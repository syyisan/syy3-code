// @effect-diagnostics nodeBuiltinImport:off -- Fake Electron net request and response emitters.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { FileWithEmbeddedBlockMapDifferentialDownloader } from "electron-updater/out/differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader.js";
import { GenericDifferentialDownloader } from "electron-updater/out/differentialDownloader/GenericDifferentialDownloader.js";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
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
  const response = Object.assign(new NodeStream.PassThrough(), { statusCode: 206, headers: {} });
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
