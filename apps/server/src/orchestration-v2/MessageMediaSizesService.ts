import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2MessageMediaSizes,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import {
  classifyMarkdownImageSource,
  markdownImageSizeKey,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import { decodeMarkdownLinkEscapes } from "@t3tools/shared/markdownPipeline";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { readLocalImageDimensions } from "../assets/AssetAccess.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

// Later images in a reply that embeds more size themselves as their asset URLs arrive.
const MESSAGE_MEDIA_SIZES_MAX = 32;
// As in MARKDOWN_IMAGE_PATTERN.
const DESTINATION_MAX_CHARS = 1024;
const SCANNED_MAX_CHARS = 256 * 1024;
const READ_DEADLINE = "2 seconds";

const MARKDOWN_IMAGE_PATTERN =
  /!\[[^[\]]{0,1000}\]\([ \t]*(?:<([^<>\n]{1,1024})>|((?:\\[^\s]|\((?:\\[^\s]|[^\s()<>\\])*\)|[^\s()<>\\]){1,1024}))/g;
const HTML_IMAGE_PATTERN = /<img\b([^<>]{1,4096})>/gi;
const HTML_SOURCE_PATTERN = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp)\b/i;

/**
 * Image destinations as authored. A full Markdown parse of a long table blocks the server for over
 * a second, so this finds only the usual spellings; an image it misses just gets no size.
 */
function* imageDestinations(markdown: string): Generator<string> {
  const text = markdown.slice(0, SCANNED_MAX_CHARS);
  for (const match of text.matchAll(MARKDOWN_IMAGE_PATTERN)) yield (match[1] ?? match[2])!;
  for (const tag of text.matchAll(HTML_IMAGE_PATTERN)) {
    const source = HTML_SOURCE_PATTERN.exec(tag[1]!);
    const destination = source?.[1] ?? source?.[2] ?? source?.[3];
    if (destination && destination.length <= DESTINATION_MAX_CHARS) yield destination;
  }
}

/** The local images a message embeds: their paths by the key clients look a size up with. */
export function messageImageFiles(
  markdown: string,
  workspaceRoot: string,
): ReadonlyMap<string, string> {
  // Capped before decoding, which parses each destination.
  const authored = new Set<string>();
  for (const destination of imageDestinations(markdown)) {
    if (authored.size === MESSAGE_MEDIA_SIZES_MAX) break;
    if (IMAGE_EXTENSION_PATTERN.test(destination) && !/^https?:/i.test(destination)) {
      authored.add(destination);
    }
  }
  const files = new Map<string, string>();
  for (const destination of [...authored].map(decodeMarkdownLinkEscapes)) {
    const source = classifyMarkdownImageSource(destination, workspaceRoot);
    if (source._tag === "WorkspaceFile") files.set(markdownImageSizeKey(destination), source.path);
  }
  return files;
}

type SizedTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" | "dynamic_tool" }
>;
type TurnItemEvent = Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }>;
type SizedTurnItemEvent = TurnItemEvent & { readonly payload: SizedTurnItem };

/** Finished provider output that names a local image and has no size yet. */
function awaitsMediaSizes(event: OrchestrationV2DomainEvent): event is SizedTurnItemEvent {
  // Only live provider output has a driver; imported history would read a file per old image.
  if (event.type !== "turn-item.updated" || event.driver === undefined) return false;
  const item = event.payload;
  if (item.status !== "completed") return false;
  switch (item.type) {
    case "assistant_message":
      return (
        !item.streaming &&
        item.mediaSizes === undefined &&
        /!\[|<img\b/i.test(item.text) &&
        IMAGE_EXTENSION_PATTERN.test(item.text)
      );
    case "dynamic_tool":
      return (
        item.viewedImageDimensions === undefined &&
        viewedImagePreviewPath(item.viewedImagePath) !== undefined
      );
    default:
      return false;
  }
}

// Interrupting only drops the wait for a file operation, which would free the permit early. An
// interrupted reply therefore stops between two images, never inside one.
const readImageSize = (input: Parameters<typeof readLocalImageDimensions>[0]) =>
  Effect.uninterruptible(readLocalImageDimensions(input));

const readMessageMediaSizes = Effect.fn("MessageMediaSizes.readMessage")(function* (
  threadId: ThreadId,
  markdown: string,
  workspaceRoot: string,
) {
  const entries: Array<readonly [string, OrchestrationV2MessageMediaSizes[string]]> = [];
  for (const [key, filePath] of messageImageFiles(markdown, workspaceRoot)) {
    const size = yield* readImageSize({ threadId, path: filePath, workspaceRoot });
    if (size !== null) entries.push([key, size]);
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
});

const withMediaSizes = Effect.fn("MessageMediaSizes.withMediaSizes")(function* (
  item: SizedTurnItem,
  workspaceRoot: string,
): Effect.fn.Return<
  SizedTurnItem | null,
  never,
  Effect.Services<ReturnType<typeof readLocalImageDimensions>>
> {
  if (item.type === "assistant_message") {
    const mediaSizes = yield* readMessageMediaSizes(item.threadId, item.text, workspaceRoot);
    return mediaSizes === undefined ? null : { ...item, mediaSizes };
  }
  const viewedPath = viewedImagePreviewPath(item.viewedImagePath);
  if (viewedPath === undefined) return null;
  // The clients' own rule for a viewed path, which also refuses most network paths.
  const source = classifyMarkdownImageSource(viewedImageMarkdownSource(viewedPath), workspaceRoot);
  if (source._tag !== "WorkspaceFile") return null;
  const viewedImageDimensions = yield* readImageSize({
    threadId: item.threadId,
    path: source.path,
    workspaceRoot,
  });
  return viewedImageDimensions === null ? null : { ...item, viewedImageDimensions };
});

/**
 * Adds the pixel sizes of local images to finished replies and tool calls, so clients can reserve
 * their space before they load. It follows stored events: a slow disk delays only the sizes,
 * never a provider's stream, another thread or the end of a turn.
 */
export const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  // Held until the read itself ends, not its deadline: reads stuck on a dead mount each take one
  // of the few threads every file operation shares.
  const reading = yield* Semaphore.make(1);

  const addSizes = Effect.fn("MessageMediaSizes.addSizes")(
    function* (event: SizedTurnItemEvent) {
      const thread = yield* projections.getThread(event.payload.threadId);
      const project = yield* projects.get(thread.projectId);
      const workspaceRoot =
        thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot ?? null;
      if (workspaceRoot === null) return;
      // Opening a file cannot be interrupted, so the read is detached and only its wait times out.
      const read = yield* withMediaSizes(event.payload, workspaceRoot).pipe(
        reading.withPermits(1),
        Effect.forkDetach,
      );
      const sized = yield* Fiber.join(read).pipe(Effect.timeoutOption(READ_DEADLINE));
      if (Option.isNone(sized)) {
        yield* Effect.forkDetach(Fiber.interrupt(read));
        return;
      }
      if (sized.value === null) return;
      yield* eventSink.writeIfTurnItemUnchanged({
        expected: event.payload,
        events: [
          {
            ...event,
            id: yield* ids.allocate.event({ threadId: event.threadId }),
            occurredAt: yield* DateTime.now,
            cleanup: true,
            payload: sized.value,
          },
        ],
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("image sizes were not added", {
              threadId: event.payload.threadId,
              itemId: event.payload.id,
              cause,
            }),
        ),
      ),
  );

  const start = Effect.fn("MessageMediaSizes.start")(function* () {
    // Taken before the fork, so an item stored while it subscribes is replayed, not missed.
    const afterSequence = yield* eventSink.latestSequence();
    yield* forkParked(
      eventSink.stream({ afterSequence, eventType: "turn-item.updated" }).pipe(
        Stream.map((stored) => stored.event),
        Stream.filter(awaitsMediaSizes),
        // While a read waits, only the few events with images are held, not every event.
        Stream.buffer({ capacity: "unbounded" }),
        Stream.runForEach(addSizes),
      ),
    );
  });
  return { start };
});
