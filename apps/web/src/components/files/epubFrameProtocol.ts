import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * What the app and a book's frame say to each other. The frame has an opaque origin and usually its
 * own process, so nothing else crosses. `epubFrame.ts` runs inside it and is bundled into the page.
 */
export type EpubFrameCommand =
  | {
      readonly type: "open";
      readonly html: string;
      /** The book's images and media by the address `html` gives them; the frame cannot read those. */
      readonly files: ReadonlyMap<string, Blob>;
      readonly zoom: number | undefined;
      readonly anchor: string | undefined;
    }
  | { readonly type: "zoom"; readonly zoom: number }
  | { readonly type: "go"; readonly anchor: string | undefined }
  | { readonly type: "mark"; readonly anchor: string | undefined }
  | { readonly type: "pause" }
  | { readonly type: "ping" };

const EpubFrameReport = Schema.Union([
  Schema.Struct({ type: Schema.Literal("pong") }),
  /** Something in the chapter plays, and `started` when it only now began. */
  Schema.Struct({ type: Schema.Literal("playing"), started: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("link"),
    url: Schema.String.check(Schema.isMaxLength(8_192)),
  }),
  Schema.Struct({
    type: Schema.Literal("go"),
    index: Schema.Int,
    anchor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8_192))),
  }),
]);
export type EpubFrameReport = typeof EpubFrameReport.Type;

const decode = Schema.decodeUnknownOption(EpubFrameReport);

/** Whether a window message is the page's script offering its port, by the key only it was given. */
export const isEpubFrameReady = (data: unknown, key: string) =>
  typeof data === "object" && data !== null && Reflect.get(data, "epubFrameReady") === key;

export const readEpubFrameReport = (data: unknown): EpubFrameReport | undefined =>
  Option.getOrUndefined(decode(data));
