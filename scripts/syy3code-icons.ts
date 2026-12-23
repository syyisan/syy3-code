#!/usr/bin/env node

// Regenerates the syy3code web and desktop icons from assets/syy3code/logo.svg (logo-small.svg up
// to 32px). These files are the only source of the app icons; nothing redraws them.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp from "sharp";
import { encodePngIco, PNG_SIGNATURE, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const SMALL_MAX = 32;
const PAD = 0.03;
const FAVICON_ICO_SIZES = [16, 32, 48] as const;
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

export class Syy3codeIconsError extends Schema.TaggedError<Syy3codeIconsError>()(
  "Syy3codeIconsError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation}.`;
  }
}

interface IconSource {
  readonly svg: Buffer;
  readonly small: Buffer;
}

const renderPng = (source: IconSource, size: number) =>
  Effect.tryPromise({
    try: async () => {
      const inner = Math.round(size * (1 - PAD * 2));
      const art = await sharp(size <= SMALL_MAX ? source.small : source.svg, {
        density: Math.max(72, (72 * inner) / 200),
      })
        .resize(inner, inner, { fit: "contain", background: TRANSPARENT })
        .png()
        .toBuffer();
      return await sharp({
        create: { width: size, height: size, channels: 4, background: TRANSPARENT },
      })
        .composite([{ input: art, gravity: "center" }])
        .png({ compressionLevel: 9 })
        .toBuffer();
    },
    catch: (cause) => new Syy3codeIconsError({ operation: `render the ${size}px icon`, cause }),
  });

const renderIco = (source: IconSource, sizes: ReadonlyArray<number>) =>
  Effect.forEach(sizes, (size) =>
    renderPng(source, size).pipe(Effect.map((contents) => ({ size, contents }))),
  ).pipe(Effect.map(encodePngIco));

type IconJob =
  | { readonly path: string; readonly png: number }
  | { readonly path: string; readonly ico: ReadonlyArray<number> };

const webSet = (directory: string, prefix: string, names: WebIconNames): ReadonlyArray<IconJob> => [
  ...(names.appIco === null
    ? []
    : [
        { path: `${directory}/${names.appIco ?? `${prefix}windows.ico`}`, ico: WINDOWS_ICON_SIZES },
      ]),
  { path: `${directory}/${names.favIco}`, ico: FAVICON_ICO_SIZES },
  { path: `${directory}/${names.f16}`, png: 16 },
  { path: `${directory}/${names.f32}`, png: 32 },
  { path: `${directory}/${names.touch}`, png: 180 },
  { path: `${directory}/${names.i192}`, png: 192 },
  { path: `${directory}/${names.i512}`, png: 512 },
];

interface WebIconNames {
  readonly appIco?: string | null;
  readonly favIco: string;
  readonly f16: string;
  readonly f32: string;
  readonly touch: string;
  readonly i192: string;
  readonly i512: string;
}

const brandNames = (prefix: string): WebIconNames => ({
  favIco: `${prefix}web-favicon.ico`,
  f16: `${prefix}web-favicon-16x16.png`,
  f32: `${prefix}web-favicon-32x32.png`,
  touch: `${prefix}web-apple-touch-180.png`,
  i192: `${prefix}web-icon-192x192.png`,
  i512: `${prefix}web-icon-512x512.png`,
});

export const ICON_JOBS: ReadonlyArray<IconJob> = [
  ...webSet("assets/prod", "t3-black-", brandNames("t3-black-")),
  ...webSet("assets/dev", "blueprint-", brandNames("blueprint-")),
  ...webSet("assets/nightly", "nightly-", brandNames("nightly-")),
  ...webSet("apps/web/public", "", {
    appIco: null,
    favIco: "favicon.ico",
    f16: "favicon-16x16.png",
    f32: "favicon-32x32.png",
    touch: "apple-touch-icon.png",
    i192: "icon-192x192.png",
    i512: "icon-512x512.png",
  }),
  { path: "assets/syy3code/logo-1024.png", png: 1024 },
  ...["prod/black", "dev/blueprint", "nightly/nightly"].flatMap((name) =>
    ["macos", "universal"].map((kind) => ({
      path: `assets/${name}-${kind}-1024.png`,
      png: 1024,
    })),
  ),
];

const decodePngPixels = Effect.fn("decodePngPixels")(function* (path: string, contents: Buffer) {
  return yield* Effect.tryPromise({
    try: async () => {
      const { data, info } = await sharp(contents)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return { width: info.width, height: info.height, data };
    },
    catch: (cause) => new Syy3codeIconsError({ operation: `decode ${path}`, cause }),
  });
});

const ICO_HEADER_SIZE = 6;
const ICO_ENTRY_SIZE = 16;

/**
 * The PNG renditions an ICO file holds, in directory order. Throws when the header, a directory
 * entry or a payload's format is not what `encodePngIco` writes, since Windows uses them to
 * recognise the file and to pick a size.
 */
export function readIcoRenditions(contents: Buffer) {
  if (contents.length < ICO_HEADER_SIZE) throw new Error("the ICO header is truncated");
  const reserved = contents.readUInt16LE(0);
  const type = contents.readUInt16LE(2);
  const count = contents.readUInt16LE(4);
  if (reserved !== 0 || type !== 1) throw new Error("the ICO header is not an icon header");
  if (count === 0) throw new Error("the ICO file has no renditions");
  if (contents.length < ICO_HEADER_SIZE + count * ICO_ENTRY_SIZE) {
    throw new Error("the ICO directory is truncated");
  }
  return Array.from({ length: count }, (_, index) => {
    const entry = ICO_HEADER_SIZE + index * ICO_ENTRY_SIZE;
    const length = contents.readUInt32LE(entry + 8);
    const offset = contents.readUInt32LE(entry + 12);
    if (
      contents.readUInt8(entry + 2) !== 0 ||
      contents.readUInt8(entry + 3) !== 0 ||
      contents.readUInt16LE(entry + 4) !== 1 ||
      contents.readUInt16LE(entry + 6) !== 32
    ) {
      throw new Error(`ICO directory entry ${index} is not a 32-bit icon entry`);
    }
    if (length === 0 || offset + length > contents.length) {
      throw new Error(`ICO directory entry ${index} points outside the file`);
    }
    const png = contents.subarray(offset, offset + length);
    // Sharp decodes any format it knows, so identical pixels in, say, WebP would otherwise pass.
    if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      throw new Error(`ICO directory entry ${index} does not hold a PNG`);
    }
    return {
      width: contents.readUInt8(entry) || 256,
      height: contents.readUInt8(entry + 1) || 256,
      png,
    };
  });
}

const decodeAll = Effect.fn("decodeAll")(function* (path: string, contents: Buffer) {
  if (!path.endsWith(".ico")) {
    return [yield* decodePngPixels(path, contents)];
  }
  const renditions = yield* Effect.try({
    try: () => readIcoRenditions(contents),
    catch: (cause) => new Syy3codeIconsError({ operation: `read ${path}`, cause }),
  });
  return yield* Effect.forEach(renditions, (rendition, index) =>
    decodePngPixels(path, rendition.png).pipe(
      Effect.filterOrFail(
        (image) => image.width === rendition.width && image.height === rendition.height,
        () =>
          new Syy3codeIconsError({
            operation: `read ${path}`,
            cause: `ICO directory entry ${index} does not match its PNG size`,
          }),
      ),
    ),
  );
});

/**
 * Compares pixels, not bytes: PNG compression may differ between libvips builds. A committed file
 * that cannot be decoded or has a bad ICO header counts as different; the generated one must be fine.
 */
export const sameIcon = Effect.fn("sameIcon")(function* (
  path: string,
  expected: Buffer,
  actual: Buffer,
) {
  const want = yield* Effect.option(decodeAll(path, expected));
  const got = yield* decodeAll(path, actual);
  return (
    want._tag === "Some" &&
    want.value.length === got.length &&
    want.value.every(
      (image, index) =>
        image.width === got[index]?.width &&
        image.height === got[index]?.height &&
        image.data.equals(got[index].data),
    )
  );
});

export const generateSyy3codeIcons = Effect.fn("generateSyy3codeIcons")(function* (input: {
  readonly sourceRoot: string;
  readonly outputRoot: string;
  readonly check: boolean;
  readonly jobs?: ReadonlyArray<IconJob>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (name: string) =>
    fs.readFile(path.join(input.sourceRoot, "assets/syy3code", name)).pipe(
      Effect.map((bytes) => Buffer.from(bytes)),
      Effect.mapError((cause) => new Syy3codeIconsError({ operation: `read ${name}`, cause })),
    );
  const source: IconSource = { svg: yield* read("logo.svg"), small: yield* read("logo-small.svg") };

  const stale: Array<string> = [];
  for (const job of input.jobs ?? ICON_JOBS) {
    const generated = yield* "ico" in job ? renderIco(source, job.ico) : renderPng(source, job.png);
    const target = path.join(input.outputRoot, job.path);
    if (input.check) {
      const committed = yield* fs.readFile(target).pipe(
        Effect.map((bytes) => Buffer.from(bytes)),
        Effect.option,
      );
      const matches =
        committed._tag === "Some" && (yield* sameIcon(job.path, committed.value, generated));
      if (!matches) stale.push(job.path);
      continue;
    }
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFile(target, generated);
    yield* Console.log(`${String(generated.length).padStart(7)}  ${job.path}`);
  }
  if (stale.length > 0) {
    return yield* new Syy3codeIconsError({
      operation: `reproduce ${stale.join(", ")} (run \`vp run icons:syy3code\`)`,
      cause: "the generated icons differ from the committed ones",
    });
  }
});

export const syy3codeIconsCommand = Command.make(
  "syy3code-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Fail when the committed icons differ in pixels; write nothing."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      yield* generateSyy3codeIcons({ sourceRoot: repoRoot, outputRoot: repoRoot, check });
    }),
).pipe(Command.withDescription("Regenerate the syy3code web and desktop icons from the logo."));

if (import.meta.main) {
  Command.run(syy3codeIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
