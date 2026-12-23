import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import sharp from "sharp";

import { encodePngIco } from "./lib/icon-export.ts";
import {
  generateSyy3codeIcons,
  ICON_JOBS,
  readIcoRenditions,
  Syy3codeIconsError,
} from "./syy3code-icons.ts";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

it.layer(NodeServices.layer)("syy3code-icons", (it) => {
  it.effect("reproduces the committed icons from the logo", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));

      yield* generateSyy3codeIcons({ sourceRoot: repoRoot, outputRoot: repoRoot, check: true });
    }),
  );

  it.effect("writes every icon, then reports the one that changed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const outputRoot = yield* fs.makeTempDirectoryScoped({ prefix: "syy3code-icons-" });
      const input = { sourceRoot: repoRoot, outputRoot };

      yield* generateSyy3codeIcons({ ...input, check: false });
      yield* generateSyy3codeIcons({ ...input, check: true });
      const favicon = path.join(outputRoot, "apps/web/public/favicon-16x16.png");
      yield* fs.writeFile(
        favicon,
        yield* fs.readFile(path.join(outputRoot, "assets/prod/t3-black-web-favicon-32x32.png")),
      );
      const error = yield* Effect.flip(generateSyy3codeIcons({ ...input, check: true }));

      assert.instanceOf(error, Syy3codeIconsError);
      assert.include(error.message, "apps/web/public/favicon-16x16.png");
      assert.notInclude(error.message, "apps/web/public/favicon-32x32.png");
      assert.strictEqual(
        (yield* Effect.forEach(ICON_JOBS, (job) =>
          fs.exists(path.join(outputRoot, job.path)),
        )).every(Boolean),
        true,
      );
    }),
  );

  it.effect("reports broken PNGs and ICO headers by path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const outputRoot = yield* fs.makeTempDirectoryScoped({ prefix: "syy3code-icons-" });
      const pngPath = "apps/web/public/favicon-16x16.png";
      const icoPath = "apps/web/public/favicon.ico";
      // Rendering every icon for each broken file nearly takes the whole timeout on Windows.
      const jobs = ICON_JOBS.filter((job) => job.path === pngPath || job.path === icoPath);
      const input = { sourceRoot: repoRoot, outputRoot, jobs };
      yield* generateSyy3codeIcons({ ...input, check: false });

      const ico = Buffer.from(yield* fs.readFile(path.join(outputRoot, icoPath)));
      const patched = (patch: (copy: Buffer) => void) => {
        const copy = Buffer.from(ico);
        patch(copy);
        return copy;
      };
      const broken: ReadonlyArray<readonly [string, Buffer]> = [
        [pngPath, Buffer.alloc(0)],
        [icoPath, Buffer.alloc(3)],
        [icoPath, patched((copy) => copy.writeUInt16LE(0, 2))],
        [icoPath, patched((copy) => copy.writeUInt16LE(1, 0))],
        [icoPath, patched((copy) => copy.writeUInt8(copy.readUInt8(6) + 1, 6))],
        [icoPath, patched((copy) => copy.writeUInt8(copy.readUInt8(7) + 1, 7))],
        [icoPath, patched((copy) => copy.writeUInt16LE(24, 12))],
        [icoPath, patched((copy) => copy.writeUInt16LE(0, 4))],
        [icoPath, patched((copy) => copy.writeUInt32LE(copy.length, 18))],
      ];

      for (const [target, contents] of broken) {
        const original = yield* fs.readFile(path.join(outputRoot, target));
        yield* fs.writeFile(path.join(outputRoot, target), contents);
        const error = yield* Effect.flip(generateSyy3codeIcons({ ...input, check: true }));
        yield* fs.writeFile(path.join(outputRoot, target), original);

        assert.instanceOf(error, Syy3codeIconsError);
        assert.include(error.message, target);
      }
      yield* generateSyy3codeIcons({ ...input, check: true });
    }),
  );

  it.effect("rejects an ICO whose renditions are the same pixels in another format", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const outputRoot = yield* fs.makeTempDirectoryScoped({ prefix: "syy3code-icons-" });
      const icoPath = "apps/web/public/favicon.ico";
      const jobs = ICON_JOBS.filter((job) => job.path === icoPath);
      const input = { sourceRoot: repoRoot, outputRoot, jobs };
      yield* generateSyy3codeIcons({ ...input, check: false });

      const target = path.join(outputRoot, icoPath);
      const ico = Buffer.from(yield* fs.readFile(target));
      const rgba = (contents: Buffer) => sharp(contents).ensureAlpha().raw().toBuffer();
      const webpRenditions = yield* Effect.promise(() =>
        Promise.all(
          readIcoRenditions(ico).map(async (rendition) => {
            const contents = await sharp(rendition.png).webp({ lossless: true }).toBuffer();
            assert.isTrue((await rgba(contents)).equals(await rgba(rendition.png)));
            return { size: rendition.width, contents };
          }),
        ),
      );
      const webpIco = encodePngIco(webpRenditions);
      assert.throws(() => readIcoRenditions(webpIco), /does not hold a PNG/);
      yield* fs.writeFile(target, webpIco);

      const error = yield* Effect.flip(generateSyy3codeIcons({ ...input, check: true }));

      assert.instanceOf(error, Syy3codeIconsError);
      assert.include(error.message, icoPath);
    }),
  );

  it.effect("reads the PNG renditions out of an ICO", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const ico = Buffer.from(
        yield* fs.readFile(path.join(repoRoot, "apps/web/public/favicon.ico")),
      );

      const renditions = readIcoRenditions(ico);

      assert.strictEqual(renditions.length, 3);
      for (const rendition of renditions) {
        assert.deepStrictEqual([...rendition.png.subarray(0, 4)], PNG_SIGNATURE);
      }
    }),
  );
});
