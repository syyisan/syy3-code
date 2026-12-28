// @effect-diagnostics nodeBuiltinImport:off - names a file of this checkout.
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { markdownImageSizeKey } from "@t3tools/shared/markdownLinks";
import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as MessageMediaSizesService from "./MessageMediaSizesService.ts";
import { messageImageFiles } from "./MessageMediaSizesService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const disk = vi.hoisted(() => ({
  beforeLstat: undefined as ((file: string) => Promise<void> | undefined) | undefined,
}));
vi.mock(import("node:fs/promises"), async (original) => {
  const actual = await original();
  const lstat = async (...args: Parameters<typeof actual.lstat>) => {
    await disk.beforeLstat?.(String(args[0]));
    return actual.lstat(...args);
  };
  return { ...actual, lstat: lstat as typeof actual.lstat };
});

const PNG_3X2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==",
  "base64",
);
// Outside both the test's project and the temporary folders.
const OUTSIDE_PNG = NodeURL.fileURLToPath(
  new URL("../../../web/public/favicon-16x16.png", import.meta.url),
);
const SIZE = { width: 3, height: 2 };
const now = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");
const driver = ProviderDriverKind.make("claudeAgent");

const layer = Layer.mergeAll(
  EventSink.layer,
  ProjectStore.layer,
  IdAllocator.layer,
  ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-media-sizes-test-" }),
).pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const threadCreated = (threadId: ThreadId, root: string): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  occurredAt: now,
  payload: {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: "Thread",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "haiku" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: root,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  },
});

const itemBase = (threadId: ThreadId, id: string) => ({
  id: TurnItemId.make(id),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const reply = (
  threadId: ThreadId,
  id: string,
  text: string,
  streaming = false,
): OrchestrationV2TurnItem => ({
  ...itemBase(threadId, id),
  status: streaming ? "running" : "completed",
  type: "assistant_message",
  messageId: MessageId.make(`message:${id}`),
  text,
  streaming,
});

const viewed = (threadId: ThreadId, id: string, path: string): OrchestrationV2TurnItem => ({
  ...itemBase(threadId, id),
  type: "dynamic_tool",
  toolName: "Read",
  viewedImagePath: path,
  input: { file_path: path },
});

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

/** Starts the worker with file lookups the test can hold, and collects the sizes it adds. */
const setup = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "media-sizes-" }),
  );
  const image = path.join(root, "shot.png");
  yield* fileSystem.writeFile(image, PNG_3X2);
  yield* sink.write({ events: [threadCreated(threadA, root), threadCreated(threadB, root)] });

  const lookups = yield* Queue.unbounded<string>();
  const holds = new Map<string, Deferred.Deferred<void>>();
  const service = yield* MessageMediaSizesService.make;
  const held = FileSystem.FileSystem.of({
    ...fileSystem,
    realPath: (file) =>
      Queue.offer(lookups, file).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const hold = holds.get(file);
            return hold === undefined ? Effect.void : Deferred.await(hold);
          }),
        ),
        Effect.andThen(fileSystem.realPath(file)),
      ),
  });
  const added = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const subscribed = yield* sink.latestSequence();
  yield* sink.stream({ afterSequence: subscribed, eventType: "turn-item.updated" }).pipe(
    Stream.runForEach(({ event }) =>
      event.cleanup === true ? Queue.offer(added, event) : Effect.void,
    ),
    Effect.forkScoped,
  );
  yield* service.start().pipe(Effect.provideService(FileSystem.FileSystem, held));
  let sequence = 0;
  const store = (item: OrchestrationV2TurnItem, extra: { readonly imported?: true } = {}) =>
    sink.write({
      events: [
        {
          id: EventId.make(`item:${sequence++}`),
          type: "turn-item.updated",
          threadId: item.threadId,
          occurredAt: now,
          ...(extra.imported ? {} : { driver }),
          payload: item,
        },
      ],
    });
  const read = (item: OrchestrationV2TurnItem) =>
    projections.getTurnItem({ threadId: item.threadId, itemId: item.id });
  return { added, fileSystem, holds, image, lookups, path, projections, read, root, store };
});

const sizesOf = (item: OrchestrationV2TurnItem | null | undefined) =>
  item?.type === "assistant_message"
    ? item.mediaSizes
    : item?.type === "dynamic_tool"
      ? item.viewedImageDimensions
      : undefined;

it("finds the usual image spellings under the keys the renderer looks up", () => {
  const markdown = [
    "![one](./shots/one.png)",
    '![two](</tmp/my shot.png> "Title")',
    "![three](./shots/screen\\(1\\).png)",
    "![four](/tmp/a&amp;b.png) ![five](./a(1).jpg 'x')",
    "[![six](./six%20b.gif)](https://example.com)",
    '<img width="10" src="/abs/seven&amp;b.webp">',
    "![no](./notes.txt) ![web](https://example.com/a.png)",
  ].join("\n\n");
  const rendered = chatMarkdownImageSources(markdown)
    .map(markdownImageSizeKey)
    .filter((key) => !/notes|https/.test(key));
  assert.lengthOf(rendered, 7);
  const long = "a".repeat(2_000);
  assert.equal(messageImageFiles(`<img src="${long}.png"> ![x](${long}.png)`, "/repo").size, 0);
  assert.sameMembers([...messageImageFiles(markdown, "/repo").keys()], rendered);
});

it("reads hostile replies without throwing", () => {
  for (const opener of [
    "![",
    "![a](",
    "![a](<",
    "![a]((",
    "![a](\\(",
    "<img ",
    "<img src=",
    "> ",
    "[",
    "*",
  ])
    assert.equal(messageImageFiles(`${opener.repeat(50_000)}a.png`, "/repo").size, 0, opener);
});

it.effect("adds sizes to a stored reply and image read without touching anything else", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const message = reply(threadA, "reply", "Done: ![shot](./shot.png) and ![gone](gone.png)");
    const tool = viewed(threadA, "tool", t.image);
    yield* t.store(message);
    yield* Queue.take(t.added);
    const before = (yield* t.projections.getThread(threadA)).updatedAt;
    yield* t.store(tool);
    yield* Queue.take(t.added);

    const stored = yield* t.read(message);
    assert.deepEqual(sizesOf(stored), { "./shot.png": SIZE });
    assert.deepEqual(sizesOf(yield* t.read(tool)), SIZE);
    assert.deepInclude(stored, { text: message.type === "assistant_message" ? message.text : "" });
    assert.deepEqual(stored?.updatedAt, now);
    assert.deepEqual((yield* t.projections.getThread(threadA)).updatedAt, before);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a stalled image read holds up no other event, and later images still get sizes", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const release = yield* Deferred.make<void>();
    t.holds.set(t.image, release);
    const stalled = reply(threadA, "stalled", "![shot](./shot.png)");
    yield* t.store(stalled);
    assert.equal(yield* Queue.take(t.lookups), t.image);

    // The reply itself, later items of its thread and other threads are stored during the stall.
    const next = reply(threadA, "next", "The next step.");
    const other = reply(threadB, "other", "Another thread's reply.");
    yield* t.store(next);
    yield* t.store(other);
    assert.deepInclude(yield* t.read(stalled), { status: "completed" });
    assert.isUndefined(sizesOf(yield* t.read(stalled)));
    assert.deepInclude(yield* t.read(next), { status: "completed" });
    assert.deepInclude(yield* t.read(other), { status: "completed" });

    yield* TestClock.adjust("2 seconds");
    yield* Deferred.succeed(release, undefined);
    const later = reply(threadB, "later", "![shot](./shot.png)");
    yield* t.store(later);
    assert.equal((yield* Queue.take(t.added)).threadId, threadB);
    assert.deepEqual(sizesOf(yield* t.read(later)), { "./shot.png": SIZE });
    assert.isUndefined(sizesOf(yield* t.read(stalled)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("starts no second read while one is stuck past its deadline", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const second = t.path.join(t.root, "second.png");
    yield* t.fileSystem.writeFile(second, PNG_3X2);
    const release = yield* Deferred.make<void>();
    t.holds.set(t.image, release);
    yield* t.store(reply(threadA, "stuck", "![shot](./shot.png)"));
    assert.equal(yield* Queue.take(t.lookups), t.image);
    yield* t.store(reply(threadA, "waiting", "![second](./second.png)"));
    yield* TestClock.adjust("2 seconds");
    assert.isTrue(Option.isNone(yield* Queue.poll(t.lookups)));

    yield* Deferred.succeed(release, undefined);
    yield* Queue.take(t.added);
    assert.equal(yield* Queue.take(t.lookups), second);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reads no further image of a reply whose sizes came too late", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const second = t.path.join(t.root, "second.png");
    const other = t.path.join(t.root, "other.png");
    for (const file of [second, other]) yield* t.fileSystem.writeFile(file, PNG_3X2);
    const release = yield* Deferred.make<void>();
    t.holds.set(t.image, release);
    yield* t.store(reply(threadA, "late", "![shot](./shot.png) ![second](./second.png)"));
    assert.equal(yield* Queue.take(t.lookups), t.image);
    yield* TestClock.adjust("2 seconds");
    yield* t.store(reply(threadB, "next", "![other](./other.png)"));
    yield* Deferred.succeed(release, undefined);
    let looked = yield* Queue.take(t.lookups);
    while (looked === t.image) looked = yield* Queue.take(t.lookups);
    assert.equal(looked, other);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps one folder check at a time when the disk stops answering", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const names = ["one.png", "two.png", "three.png"];
    for (const name of names) yield* t.fileSystem.writeFile(t.path.join(t.root, name), PNG_3X2);
    const started = yield* Queue.unbounded<string>();
    const answer = Promise.withResolvers<void>();
    disk.beforeLstat = (file) => {
      if (!names.includes(t.path.basename(file))) return undefined;
      Queue.offerUnsafe(started, file);
      return answer.promise;
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disk.beforeLstat = undefined;
        answer.resolve();
      }),
    );
    for (const name of names) yield* t.store(reply(threadA, name, `![a](./${name})`));
    assert.equal(yield* Queue.take(started), t.path.join(t.root, "one.png"));
    for (const _ of names) {
      yield* TestClock.adjust("2 seconds");
      // Far more disk round trips than a second check needs to reach its first image.
      for (let trip = 0; trip < 60; trip += 1) yield* t.fileSystem.stat(t.image);
      assert.isTrue(Option.isNone(yield* Queue.poll(started)));
    }

    answer.resolve();
    yield* t.store(reply(threadB, "after", "![shot](./shot.png)"));
    let last = yield* Queue.take(t.added);
    while (last.threadId !== threadB) last = yield* Queue.take(t.added);
    assert.isUndefined(sizesOf(yield* t.read(reply(threadA, "one.png", ""))));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses an image whose folder is swapped for a link after the check", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const at = (...names: string[]) => t.path.join(t.root, ...names);
    for (const folder of ["dir", "elsewhere"]) {
      yield* t.fileSystem.makeDirectory(at(folder));
      yield* t.fileSystem.writeFile(at(folder, "a.png"), PNG_3X2);
    }
    const release = yield* Deferred.make<void>();
    t.holds.set(at("dir", "a.png"), release);
    const swapped = reply(threadA, "swapped", "![a](./dir/a.png)");
    yield* t.store(swapped);
    assert.equal(yield* Queue.take(t.lookups), at("dir", "a.png"));
    yield* t.fileSystem.remove(at("dir"), { recursive: true });
    yield* t.fileSystem.symlink(at("elsewhere"), at("dir"));
    yield* Deferred.succeed(release, undefined);
    yield* t.store(reply(threadB, "after", "![shot](./shot.png)"));
    assert.equal((yield* Queue.take(t.added)).threadId, threadB);
    assert.isUndefined(sizesOf(yield* t.read(swapped)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("late sizes never overwrite a newer version of the item", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const release = yield* Deferred.make<void>();
    t.holds.set(t.image, release);
    yield* t.store(reply(threadA, "edited", "![shot](./shot.png)"));
    yield* Queue.take(t.lookups);
    const newer = reply(threadA, "edited", "Replaced, without an image.");
    yield* t.store(newer);
    yield* Deferred.succeed(release, undefined);
    // A later reply's sizes prove the stale write already had its turn.
    yield* t.store(reply(threadB, "after", "![shot](./shot.png)"));
    assert.equal((yield* Queue.take(t.added)).threadId, threadB);
    const stored = yield* t.read(newer);
    assert.deepInclude(stored, { text: "Replaced, without an image." });
    assert.isUndefined(sizesOf(stored));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("looks up only finished, live output that names a local image", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    // Links out of the project must not be followed: a lookup alone can mount or download.
    yield* t.fileSystem.symlink(OUTSIDE_PNG, t.path.join(t.root, "out.png"));
    yield* t.fileSystem.symlink(t.path.dirname(OUTSIDE_PNG), t.path.join(t.root, "out"));
    yield* t.store(reply(threadA, "streaming", "![shot](./shot.png)", true));
    yield* t.store(reply(threadA, "imported", "![shot](./shot.png)"), { imported: true });
    yield* t.store(
      reply(threadA, "outside", `![a](${OUTSIDE_PNG}) ![b](./out.png) ![c](./out/a.png)`),
    );
    yield* t.store(viewed(threadA, "outside-tool", OUTSIDE_PNG));
    yield* t.store(
      reply(threadA, "remote", "![a](https://example.com/a.png) ![b](//host/s/b.png)"),
    );
    yield* t.store(reply(threadA, "unc", "![a](\\\\\\\\host\\\\share\\\\a.png)"));
    yield* t.store(reply(threadA, "text", "![a](./.env) ![b](./notes.txt)"));
    yield* t.store(viewed(threadA, "share", "\\\\host\\share\\x.png"));
    yield* t.store(viewed(threadA, "share-url", "file://host/share/x.png"));
    yield* t.store(viewed(threadA, "last", t.image));
    yield* Queue.take(t.added);
    const lookups = new Set(yield* Queue.takeAll(t.lookups));
    assert.deepEqual(
      [...lookups].filter((file) =>
        [t.root, "host", OUTSIDE_PNG].some((part) => file.includes(part)),
      ),
      [t.image],
    );
    assert.isUndefined(sizesOf(yield* t.read(reply(threadA, "imported", ""))));
    assert.isUndefined(sizesOf(yield* t.read(reply(threadA, "streaming", ""))));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "leaves out broken files, folders and disguised files, and reads only a huge file's start",
  () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const at = (name: string) => t.path.join(t.root, name);
      yield* t.fileSystem.writeFile(at("broken.png"), new Uint8Array([1, 2, 3]));
      yield* t.fileSystem.writeFile(at("empty.png"), new Uint8Array());
      yield* t.fileSystem.makeDirectory(at("folder.png"));
      yield* t.fileSystem.writeFile(at("secret.txt"), PNG_3X2);
      yield* t.fileSystem.symlink(at("secret.txt"), at("disguised.png"));
      yield* t.fileSystem.symlink(at("shot.png"), at("link.png"));
      // Sparse, and past what a whole-file read accepts.
      yield* t.fileSystem.writeFile(at("huge.png"), PNG_3X2);
      yield* t.fileSystem.truncate(at("huge.png"), 5 * 1024 ** 3);
      const names = ["broken", "empty", "folder", "disguised", "link", "huge"];
      const message = reply(threadA, "files", names.map((n) => `![${n}](./${n}.png)`).join("\n\n"));
      yield* t.store(message);
      yield* Queue.take(t.added);
      assert.deepEqual(sizesOf(yield* t.read(message)), { "./link.png": SIZE, "./huge.png": SIZE });
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
