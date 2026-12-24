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
  /** The page's script runs and waits for the chapter. */
  Schema.Struct({ type: Schema.Literal("ready") }),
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

const Envelope = Schema.Struct({ key: Schema.String, report: EpubFrameReport });
const decode = Schema.decodeUnknownOption(Envelope);

/** The report in a window message, if it has the key only this frame's own page was given. */
export function readEpubFrameReport(data: unknown, key: string): EpubFrameReport | undefined {
  const message = Option.getOrUndefined(decode(data));
  return message?.key === key ? message.report : undefined;
}
