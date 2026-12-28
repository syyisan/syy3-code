import {
  ERR_ENCRYPTED,
  ERR_ENCRYPTED_CENTRAL_DIRECTORY,
  ERR_INVALID_PASSWORD,
  ERR_INVALID_CRC32,
  ERR_INVALID_COMPRESSED_DATA,
  ERR_INVALID_UNCOMPRESSED_SIZE,
  ERR_UNSUPPORTED_COMPRESSION,
  ERR_UNSUPPORTED_CRYPTO_API,
  ERR_UNSUPPORTED_ENCRYPTION,
  Uint8ArrayReader,
  ZipReader,
  type Entry,
  type FileEntry,
} from "@zip.js/zip.js/index-native.cjs";
import * as DateTime from "effect/DateTime";

import { isZipError, ZipError } from "./zipError.ts";

const UNSUPPORTED = [
  ERR_ENCRYPTED_CENTRAL_DIRECTORY,
  ERR_UNSUPPORTED_COMPRESSION,
  ERR_UNSUPPORTED_CRYPTO_API,
  ERR_UNSUPPORTED_ENCRYPTION,
];

export async function readEncryptedZip(
  bytes: ArrayBuffer,
  password: string,
  limits: {
    readonly maxEntries: number;
    readonly entryLimit: number;
    readonly totalLimit: number;
    readonly xmlLimit: number;
    readonly markupLimit: number | undefined;
    readonly decodeFileName: (name: Uint8Array) => string;
  },
) {
  const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(bytes)), {
    useWebWorkers: false,
    // Names are only map keys here, and `entryName` resolves them.
    filenameValidation: "tolerant",
    decodeText: (name, encoding, type) =>
      type === "filename" && encoding !== "utf-8" ? limits.decodeFileName(name) : undefined,
  });
  const files = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; date: Date; directory: boolean }
  >();
  let total = 0;
  let markup = 0;
  try {
    // zip.js can read another directory than `checkZipDirectory` counted, so count again.
    const entries: Entry[] = [];
    for await (const entry of reader.getEntriesGenerator()) {
      if (entries.length >= limits.maxEntries)
        throw new ZipError({ code: "archive-too-many-entries" });
      if (entry.filename.length > 1024) throw new ZipError({ code: "archive-path-too-long" });
      entries.push(entry);
    }
    for (const entry of entries) {
      const name = entryName(entry);
      total += entry.uncompressedSize;
      if (
        total > limits.totalLimit ||
        entry.uncompressedSize > limits.entryLimit ||
        (name.toLowerCase().endsWith(".xml") && entry.uncompressedSize > limits.xmlLimit)
      )
        throw new ZipError({ code: "archive-expanded-too-large" });
      const content = entry.directory ? new Uint8Array() : await readEntry(entry, password);
      if (limits.markupLimit !== undefined) {
        for (const byte of content) if (byte === 0x3c) markup++;
        if (markup > limits.markupLimit) throw new ZipError({ code: "archive-expanded-too-large" });
      }
      files.set(name, {
        bytes: content,
        date: dosDateInUtc(Number(entry.rawLastModDate)),
        directory: entry.directory,
      });
    }
    return files;
  } catch (cause) {
    if (isZipError(cause)) throw cause;
    const message = cause instanceof Error ? cause.message : "";
    if (message === ERR_INVALID_PASSWORD || message === ERR_ENCRYPTED)
      throw new ZipError({ code: "password-incorrect" });
    throw new ZipError({
      code: UNSUPPORTED.includes(message) ? "encryption-unsupported" : "zip-unreadable",
    });
  } finally {
    await reader.close();
  }
}

// Matches JSZip, which names the entries of archives without encryption.
function entryName(entry: Entry) {
  const parts = entry.filename.split("/");
  const name = parts
    .reduce<string[]>((result, part, index) => {
      if (part === "..") result.pop();
      else if (part !== "." && (part || index === 0 || index === parts.length - 1))
        result.push(part);
      return result;
    }, [])
    .join("/");
  return entry.directory && !name.endsWith("/") ? `${name}/` : name;
}

function dosDateInUtc(packed: number) {
  // The archive viewer treats DOS dates as wall-clock times and uses UTC to store them.
  const time = Date.UTC(
    1980 + (packed >>> 25),
    ((packed >>> 21) & 15) - 1,
    (packed >>> 16) & 31,
    (packed >>> 11) & 31,
    (packed >>> 5) & 63,
    (packed & 31) * 2,
  );
  return DateTime.toDateUtc(DateTime.makeUnsafe(time));
}

async function readEntry(entry: FileEntry, password: string) {
  const content = new Uint8Array(entry.uncompressedSize);
  let offset = 0;
  try {
    await entry.getData(
      new WritableStream<Uint8Array>({
        write(chunk) {
          if (offset + chunk.length > content.length)
            throw new ZipError({ code: "archive-expanded-too-large" });
          content.set(chunk, offset);
          offset += chunk.length;
        },
      }),
      {
        ...(entry.encrypted ? { password } : {}),
        checkCrc32: true,
        checkAuthenticationCode: true,
      },
    );
  } catch (cause) {
    // ZipCrypto checks only one byte of the password before decompression.
    if (
      entry.encrypted &&
      entry.zipCrypto &&
      cause instanceof Error &&
      [ERR_INVALID_CRC32, ERR_INVALID_COMPRESSED_DATA, ERR_INVALID_UNCOMPRESSED_SIZE].includes(
        cause.message,
      )
    )
      throw new ZipError({ code: "password-incorrect" });
    throw cause;
  }
  return content;
}
