import * as NodeZlib from "node:zlib";
import * as DateTime from "effect/DateTime";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vite-plus/test";
import { boundedZip } from "./boundedZip.ts";

interface SyntheticZipEntry {
  name: string;
  data: Uint8Array;
  method?: 0 | 8;
  dosTime?: number;
  dataDescriptor?: boolean;
  trailingJunk?: Uint8Array;
  overrideUncompSize?: number;
  externalAttrs?: number;
}

function buildZip(entries: readonly SyntheticZipEntry[]): ArrayBuffer {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const method = entry.method ?? 8;
    const flags = entry.dataDescriptor ? 0x0008 : 0;
    const dosTime = entry.dosTime ?? 0;
    const compressedBase =
      method === 0 ? entry.data : new Uint8Array(NodeZlib.deflateRawSync(entry.data));
    const compressed = entry.trailingJunk
      ? new Uint8Array([...compressedBase, ...entry.trailingJunk])
      : compressedBase;
    const uncompSize = entry.overrideUncompSize ?? entry.data.byteLength;
    const compSize = compressed.byteLength;
    const localHeaderOffset = offset;

    const local = new Uint8Array(30 + nameBytes.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, flags, true);
    localView.setUint16(8, method, true);
    localView.setUint32(10, dosTime, true);
    localView.setUint32(14, 0, true);
    localView.setUint32(18, entry.dataDescriptor ? 0 : compSize, true);
    localView.setUint32(22, entry.dataDescriptor ? 0 : uncompSize, true);
    localView.setUint16(26, nameBytes.byteLength, true);
    localView.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    parts.push(local, compressed);
    offset += local.byteLength + compressed.byteLength;

    if (entry.dataDescriptor) {
      const desc = new Uint8Array(16);
      const descView = new DataView(desc.buffer);
      descView.setUint32(0, 0x08074b50, true);
      descView.setUint32(4, 0, true);
      descView.setUint32(8, compSize, true);
      descView.setUint32(12, uncompSize, true);
      parts.push(desc);
      offset += desc.byteLength;
    }

    const central = new Uint8Array(46 + nameBytes.byteLength);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 0x0314, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, flags, true);
    centralView.setUint16(10, method, true);
    centralView.setUint32(12, dosTime, true);
    centralView.setUint32(16, 0, true);
    centralView.setUint32(20, compSize, true);
    centralView.setUint32(24, uncompSize, true);
    centralView.setUint16(28, nameBytes.byteLength, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, entry.externalAttrs ?? 0, true);
    centralView.setUint32(42, localHeaderOffset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const part of centralParts) {
    parts.push(part);
    cdSize += part.byteLength;
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdOffset, true);
  eocdView.setUint16(20, 0, true);
  parts.push(eocd);

  const out = new Uint8Array(cdOffset + cdSize + eocd.byteLength);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out.buffer;
}

async function readWithJsZip(bytes: ArrayBuffer) {
  const zip = await JSZip.loadAsync(bytes);
  const result = new Map<string, { bytes: Uint8Array; date: string; directory: boolean }>();
  for (const entry of Object.values(zip.files)) {
    result.set(entry.name, {
      bytes: await entry.async("uint8array"),
      date: entry.date.toISOString(),
      directory: entry.dir,
    });
  }
  return result;
}

function summarize(files: Map<string, { bytes: Uint8Array; date: Date; directory: boolean }>) {
  return new Map(
    [...files].map(([name, file]) => [
      name,
      { bytes: file.bytes, date: file.date.toISOString(), directory: file.directory },
    ]),
  );
}

describe("folders separated by backslashes", () => {
  const text = (value: string) => new TextEncoder().encode(value);
  const withMadeBy = (bytes: ArrayBuffer, system: number) => {
    const view = new DataView(bytes);
    const eocd = bytes.byteLength - 22;
    let offset = view.getUint32(eocd + 16, true);
    for (let index = view.getUint16(eocd + 10, true); index > 0; index -= 1) {
      view.setUint8(offset + 5, system);
      offset += 46 + view.getUint16(offset + 28, true);
    }
    return bytes;
  };
  const paths = async (names: readonly string[], system = 0) => {
    const bytes = withMadeBy(
      buildZip(names.map((name) => ({ name, data: text(name.endsWith("\\") ? "" : name) }))),
      system,
    );
    return [...(await boundedZip(bytes))].map(([name, file]) => [name, file.directory]);
  };

  it("opens as folders in an archive Windows made", async () => {
    expect(await paths(["site\\", "site\\css\\main.css", "readme.txt"])).toEqual([
      ["site/", true],
      ["site/css/main.css", false],
      ["readme.txt", false],
    ]);
  });

  it("stay part of the file name when another system made the archive or it also uses slashes", async () => {
    expect(await paths(["a\\b.txt"], 3)).toEqual([["a\\b.txt", false]]);
    expect(await paths(["a\\b.txt", "c/d.txt"])).toEqual([
      ["a\\b.txt", false],
      ["c/d.txt", false],
    ]);
  });

  it("keeps every file when two names would become the same path, and never leaves the archive", async () => {
    expect(await paths(["\\a.txt", "a.txt"])).toEqual([
      ["\\a.txt", false],
      ["a.txt", false],
    ]);
    expect(await paths(["..\\a.txt"])).toEqual([["..\\a.txt", false]]);
  });
});

it("enforces xmlLimit whatever the case of the extension", async () => {
  const bytes = await new JSZip()
    .file("word/document.XML", "x".repeat(200))
    .generateAsync({ type: "arraybuffer", compression: "STORE" });
  await expect(boundedZip(bytes, 1000, { xmlLimit: 100 })).rejects.toMatchObject({
    code: "archive-expanded-too-large",
  });
});

it("matches JSZip bytes, directory flags, and UTC DOS timestamps across STORE, DEFLATE, and data descriptors", async () => {
  const encoder = new TextEncoder();
  const dosTime = (44 << 25) | (12 << 21) | (3 << 16) | (14 << 11) | (15 << 5) | 8;
  const bytes = buildZip([
    {
      name: "dir/",
      data: new Uint8Array(0),
      method: 0,
      dosTime: 0,
      externalAttrs: (0o040755 << 16) | 0x10,
    },
    {
      name: "stored.txt",
      data: encoder.encode("plain stored content"),
      method: 0,
      dosTime,
    },
    {
      name: "deflated.txt",
      data: encoder.encode("compressed payload ".repeat(500)),
      method: 8,
      dosTime,
      dataDescriptor: true,
    },
    {
      name: "empty.txt",
      data: new Uint8Array(0),
      method: 8,
      dosTime: 0,
    },
  ]);

  const actual = await boundedZip(bytes);
  const expected = await readWithJsZip(bytes);
  expect([...actual.keys()]).toEqual([...expected.keys()]);
  expect(summarize(actual)).toEqual(expected);
  expect(actual.get("dir/")?.date.toISOString()).toBe("1979-11-30T00:00:00.000Z");
  expect(actual.get("stored.txt")?.date.toISOString()).toBe("2024-12-03T14:15:16.000Z");
});

it("enforces entryLimit and markupLimit during native decompression without unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const bombPayload = new Uint8Array(64 * 1024 * 1024);
    const bombBytes = buildZip([
      {
        name: "bomb.bin",
        data: bombPayload,
        method: 8,
      },
    ]);
    await expect(
      boundedZip(bombBytes, 256 * 1024, { ratioFloor: 128 * 1024 * 1024 }),
    ).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });

    const xmlBytes = buildZip([
      {
        name: "doc.txt",
        data: new TextEncoder().encode("<a/><b/><c/><d/>"),
        method: 8,
      },
    ]);
    await expect(boundedZip(xmlBytes, 1024, { markupLimit: 3 })).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });

    await Promise.resolve();
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

it("falls back to JSZip for trailing deflate junk and missing DecompressionStream, and rejects size mismatches", async () => {
  const encoder = new TextEncoder();

  const junkBytes = buildZip([
    {
      name: "junk.txt",
      data: encoder.encode("trailing junk test ".repeat(20)),
      method: 8,
      trailingJunk: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    },
  ]);
  expect(summarize(await boundedZip(junkBytes))).toEqual(await readWithJsZip(junkBytes));

  const badSizeBytes = buildZip([
    {
      name: "wrong-size.txt",
      data: encoder.encode("hello world"),
      method: 8,
      overrideUncompSize: 99,
    },
  ]);
  await expect(boundedZip(badSizeBytes)).rejects.toThrow("Bug : uncompressed data size mismatch");

  const fallbackBytes = buildZip([
    {
      name: "fallback.txt",
      data: encoder.encode("without DecompressionStream"),
      method: 8,
    },
  ]);
  vi.stubGlobal("DecompressionStream", undefined);
  try {
    expect(summarize(await boundedZip(fallbackBytes))).toEqual(await readWithJsZip(fallbackBytes));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("asks for the password of an encrypted archive", async () => {
  const data = new TextEncoder().encode("content");

  const encrypted = buildZip([{ name: "a.txt", data }]);
  const view = new DataView(encrypted);
  const directoryOffset = view.getUint32(encrypted.byteLength - 6, true);
  view.setUint16(6, 1, true);
  view.setUint16(directoryOffset + 8, 1, true);
  await expect(boundedZip(encrypted)).rejects.toMatchObject({
    code: "password-required",
  });
});

it.each([false, true])("opens a password-protected ZIP (ZipCrypto: %s)", async (zipCrypto) => {
  const { Uint8ArrayWriter, TextReader, ZipWriter } =
    await import("@zip.js/zip.js/index-native.js");
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add("public.txt", new TextReader("Public"), {
    lastModDate: DateTime.toDateUtc(DateTime.makeUnsafe("2025-01-01T00:00:00.000Z")),
    rawLastModDate: (44 << 25) | (12 << 21) | (3 << 16) | (14 << 11) | (15 << 5) | 8,
  });
  await writer.add("secret.txt", new TextReader("Unlocked ZIP".repeat(30)), {
    password: "open me",
    zipCrypto,
  });
  const bytes = (await writer.close()).buffer;
  await expect(boundedZip(bytes)).rejects.toMatchObject({ code: "password-required" });
  await expect(boundedZip(bytes, undefined, { password: "wrong" })).rejects.toMatchObject({
    code: "password-incorrect",
  });
  const files = await boundedZip(bytes, undefined, { password: "open me" });
  expect(new TextDecoder().decode(files.get("public.txt")?.bytes)).toBe("Public");
  expect(files.get("public.txt")?.date.toISOString()).toBe("2024-12-03T14:15:16.000Z");
  expect(new TextDecoder().decode(files.get("secret.txt")?.bytes)).toBe("Unlocked ZIP".repeat(30));
  await expect(boundedZip(bytes, 50, { password: "open me" })).rejects.toMatchObject({
    code: "archive-expanded-too-large",
  });
});

it("rejects an encrypted ZIP whose Unicode path field exceeds the filename limit", async () => {
  const { Uint8ArrayWriter, TextReader, ZipWriter } =
    await import("@zip.js/zip.js/index-native.js");
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
    useUnicodeFileNames: false,
  });
  const fallback = "name.txt";
  const name = new TextEncoder().encode("a".repeat(1025));
  const unicodePath = new Uint8Array(5 + name.length);
  unicodePath[0] = 1;
  new DataView(unicodePath.buffer).setUint32(1, NodeZlib.crc32(fallback), true);
  unicodePath.set(name, 5);
  await writer.add(fallback, new TextReader("Locked"), {
    password: "open me",
    extraField: new Map([[0x7075, unicodePath]]),
  });
  const bytes = (await writer.close()).buffer;
  await expect(boundedZip(bytes, undefined, { password: "open me" })).rejects.toMatchObject({
    code: "archive-path-too-long",
  });
});

async function zipOf(
  files: ReadonlyArray<readonly [name: string, text: string]>,
  password?: string,
) {
  const { Uint8ArrayWriter, TextReader, ZipWriter } =
    await import("@zip.js/zip.js/index-native.js");
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [name, text] of files)
    await writer.add(name, name.endsWith("/") ? undefined : new TextReader(text), {
      directory: name.endsWith("/"),
      ...(password === undefined ? {} : { password }),
    });
  return (await writer.close()).buffer;
}

it("counts the entries zip.js reads, not only those a ZIP64 directory declares", async () => {
  const count = 2049;
  const many = new Uint8Array(
    buildZip(
      Array.from({ length: count }, (_, i) => ({
        name: `${i}.txt`,
        data: new Uint8Array(),
        method: 0 as const,
      })),
    ),
  );
  const end = many.byteLength - 22;
  // One encrypted entry in a ZIP64 directory, which the ordinary end record does not point to.
  const single = new Uint8Array(buildZip([{ name: "a.txt", data: new Uint8Array(), method: 0 }]));
  const directory = single.slice(
    new DataView(single.buffer).getUint32(single.byteLength - 6, true),
    single.byteLength - 22,
  );
  new DataView(directory.buffer).setUint16(8, 1, true);
  const record = end + directory.byteLength;
  const bytes = new Uint8Array(record + 56 + 20 + 22);
  bytes.set(many.subarray(0, end));
  bytes.set(directory, end);
  bytes.set(many.subarray(end), record + 76);
  const view = new DataView(bytes.buffer);
  view.setUint32(record, 0x06064b50, true);
  view.setBigUint64(record + 4, 44n, true);
  view.setBigUint64(record + 24, 1n, true);
  view.setBigUint64(record + 32, 1n, true);
  view.setBigUint64(record + 40, BigInt(directory.byteLength), true);
  view.setBigUint64(record + 48, BigInt(end), true);
  view.setUint32(record + 56, 0x07064b50, true);
  view.setBigUint64(record + 64, BigInt(record), true);
  view.setUint32(record + 72, 1, true);
  view.setUint16(record + 76 + 8, 0xffff, true);

  await expect(boundedZip(bytes.buffer, undefined, { password: "open me" })).rejects.toMatchObject({
    code: "archive-too-many-entries",
  });
});

it("names the entries of an encrypted ZIP like those of an unencrypted one", async () => {
  const files = [
    ["/rooted.txt", "1"],
    ["../parent.txt", "2"],
    ["C:\\drive.txt", "3"],
    ["a//./b/../c.txt", "4"],
    ["/folder/", ""],
    ["plain.txt", "5"],
  ] as const;
  const read = async (bytes: ArrayBuffer, password?: string) =>
    [...(await boundedZip(bytes, undefined, { password }))].map(([name, file]) => [
      name,
      file.directory,
      new TextDecoder().decode(file.bytes),
    ]);
  const encrypted = await read(await zipOf(files, "open me"), "open me");
  expect(encrypted).toEqual(await read(await zipOf(files)));
  expect(encrypted.map(([name]) => name)).toEqual([
    "/rooted.txt",
    "parent.txt",
    "C:\\drive.txt",
    "a/c.txt",
    "/folder/",
    "plain.txt",
  ]);
});

it.each([
  ["damaged data", (view: DataView) => view.setUint8(80, view.getUint8(80) ^ 0xff)],
  [
    "a wrong size",
    (view: DataView) => {
      const directory = view.getUint32(view.byteLength - 6, true);
      view.setUint32(directory + 24, view.getUint32(directory + 24, true) + 1, true);
    },
  ],
])("reports %s in an encrypted ZIP with a code, not library text", async (_case, damage) => {
  const bytes = await zipOf([["a.txt", "Locked ".repeat(40)]], "open me");
  damage(new DataView(bytes));
  await expect(boundedZip(bytes, undefined, { password: "open me" })).rejects.toMatchObject({
    code: "zip-unreadable",
  });
});

// Writes each name as raw bytes with no UTF-8 flag, as legacy and macOS archivers do.
async function zipWithRawNames(entries: ReadonlyArray<readonly [number[], string]>) {
  const placeholders = entries.map(([raw], index) => String(index).padStart(raw.length, "_"));
  const bytes = new Uint8Array(
    await entries
      .reduce((zip, [, content], index) => zip.file(placeholders[index]!, content), new JSZip())
      .generateAsync({ type: "arraybuffer", compression: "STORE" }),
  );
  const text = new TextDecoder("latin1").decode(bytes);
  entries.forEach(([raw], index) => {
    for (const match of text.matchAll(new RegExp(placeholders[index]!, "g")))
      bytes.set(raw, match.index);
  });
  return bytes.buffer;
}

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

describe("boundedZip", () => {
  it("decodes unflagged names as UTF-8, else CP437, without merging entries", async () => {
    const files = await boundedZip(
      await zipWithRawNames([
        [[...ascii("caf"), 0x82, ...ascii(".txt")], "CP437 e-acute"],
        [[...ascii("caf"), 0x8a, ...ascii(".txt")], "CP437 e-grave"],
        [[...ascii("na"), 0xc3, 0xaf, ...ascii("ve.txt")], "UTF-8"],
        [[0xef, 0xbb, 0xbf, ...ascii("a.txt")], "UTF-8 with BOM"],
        [ascii("a.txt"), "ASCII"],
      ]),
    );
    expect([...files].map(([name, file]) => [name, new TextDecoder().decode(file.bytes)])).toEqual([
      ["café.txt", "CP437 e-acute"],
      ["cafè.txt", "CP437 e-grave"],
      ["naïve.txt", "UTF-8"],
      ["\uFEFFa.txt", "UTF-8 with BOM"],
      ["a.txt", "ASCII"],
    ]);
  });

  it("enforces xmlLimit case-insensitively on unencrypted and encrypted ZIP entries", async () => {
    const payload = "x".repeat(200);
    const bytes = await new JSZip()
      .file("word/document.XML", payload)
      .generateAsync({ type: "arraybuffer", compression: "STORE" });
    await expect(boundedZip(bytes, 1000, { xmlLimit: 100 })).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });

    const { Uint8ArrayWriter, TextReader, ZipWriter } =
      await import("@zip.js/zip.js/index-native.js");
    const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await writer.add("word/document.XML", new TextReader(payload), { password: "open me" });
    const encryptedBytes = (await writer.close()).buffer;
    await expect(
      boundedZip(encryptedBytes, 1000, { password: "open me", xmlLimit: 100 }),
    ).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });
  });
});
