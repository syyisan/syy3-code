import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { downloadAttachment } from "./attachmentDownload";

const SECOND = 1_000;

/** Serves each URL from a stream the test feeds, and ends it with the request's signal. */
function stubStreams() {
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        streams.set(url, controller);
        init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason));
      },
    });
    return new Response(body, { headers: { "Content-Type": "video/mp4" } });
  });
  return streams;
}

describe("downloadAttachment", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("lets a large file take as long as it keeps moving", async () => {
    const streams = stubStreams();
    const download = downloadAttachment("/large");
    await vi.advanceTimersByTimeAsync(0);
    const part = new Uint8Array(5 * 1024 * 1024);
    for (let index = 0; index < 5; index++) {
      part.fill(index);
      streams.get("/large")!.enqueue(part.slice());
      await vi.advanceTimersByTimeAsync(50 * SECOND);
    }
    streams.get("/large")!.close();
    const blob = (await download)!;
    expect(blob.type).toBe("video/mp4");
    expect(blob.size).toBe(5 * part.byteLength);
    // The parts keep their order.
    for (let index = 0; index < 5; index++) {
      const start = index * part.byteLength;
      expect(new Uint8Array(await blob.slice(start, start + 1).arrayBuffer())).toEqual(
        new Uint8Array([index]),
      );
    }
  });

  it("ends every download once none of them moves", async () => {
    const streams = stubStreams();
    const settled: string[] = [];
    const track = (url: string) =>
      downloadAttachment(url).then(
        () => settled.push(`${url} done`),
        (error: Error) => settled.push(`${url} ${error.name}`),
      );
    void track("/moving");
    void track("/waiting");
    await vi.advanceTimersByTimeAsync(0);
    for (let index = 0; index < 3; index++) {
      await vi.advanceTimersByTimeAsync(50 * SECOND);
      streams.get("/moving")!.enqueue(new Uint8Array(1));
    }
    // One that waits for its turn is kept while another moves.
    expect(settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(59 * SECOND);
    expect(settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(settled.toSorted()).toEqual(["/moving TimeoutError", "/waiting TimeoutError"]);
  });

  it("ends with the caller's signal", async () => {
    stubStreams();
    const caller = new AbortController();
    const download = downloadAttachment("/left", caller.signal).catch((error: Error) => error.name);
    await vi.advanceTimersByTimeAsync(0);
    caller.abort();
    expect(await download).toBe("AbortError");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives null for a file the server refuses", async () => {
    vi.stubGlobal("fetch", async () => new Response("gone", { status: 404 }));
    expect(await downloadAttachment("/gone")).toBeNull();
  });
});
