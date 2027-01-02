import { describe, expect, it, vi } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import {
  decodeUndeclaredUtf8Html,
  downloadWithRetry,
  readFilePreviewResponse,
} from "./filePreview.ts";

describe("decodeUndeclaredUtf8Html", () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  it.each([
    ["a comment", '<!-- legacy\n<meta charset="windows-1252">\n--><p>caffè</p>'],
    ["a description", '<meta name="description" content="Use charset=windows-1252"><p>caffè</p>'],
  ])("ignores a charset in %s", (_, html) => {
    expect(decodeUndeclaredUtf8Html(encode(html))).toBe(html);
  });

  it.each([
    ["after a comment", '<!-- legacy --><meta charset="windows-1252">'],
    ["after a title with comment syntax", '<title>What <!-- means</title><meta charset="big5">'],
    ["after a stray quote", '<html lang="en""><head><meta charset="big5">'],
    [
      "in a legacy Content-Type",
      '<meta http-equiv="content&#45;type" content="text/html; charset=big5">',
    ],
  ])("keeps a declaration %s", (_, html) => {
    expect(decodeUndeclaredUtf8Html(encode(html))).toBeNull();
  });
});

describe("readFilePreviewResponse", () => {
  it("cancels a pending read when its preview closes", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const result = readFilePreviewResponse(new Response(body), controller.signal);
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(cancelled).toBe(true);
  });
  it("supports native AbortSignal implementations without throwIfAborted", async () => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "throwIfAborted", { value: undefined });
    await expect(readFilePreviewResponse(new Response("native text"), signal)).resolves.toEqual({
      text: "native text",
      truncated: false,
    });
  });

  it("stops consuming an unbounded response and cancels its stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readFilePreviewResponse(new Response(body), new AbortController().signal);
    expect(result.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(cancelled).toBe(true);
  });
});

describe("downloadWithRetry", () => {
  it.each([
    ["a network error", () => Promise.reject(new TypeError("Failed to fetch")), 2],
    ["a tunnel whose host is away", async () => new Response("", { status: 502 }), 2],
    ["a refusal", async () => new Response("", { status: 404 }), 1],
    ["bytes that are not text", async () => new Response("a\0b"), 1],
  ])("downloads again after a wait only when that can help: %s", async (_name, fail, downloads) => {
    vi.useFakeTimers();
    try {
      const { signal } = new AbortController();
      const responses = [fail, async () => new Response("text")];
      const download = vi.fn(async () =>
        readFilePreviewResponse(await responses.shift()!(), signal),
      );
      const result = downloadWithRetry(download, { signal }).then(
        ({ text }) => text,
        () => "failed",
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(download).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await result).toBe(downloads === 2 ? "text" : "failed");
      expect(download).toHaveBeenCalledTimes(downloads);
    } finally {
      vi.useRealTimers();
    }
  });
});
