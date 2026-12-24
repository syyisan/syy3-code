const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
/** Received bytes move into a Blob, which the browser can keep on disk, once they reach this. */
const BLOB_PART_BYTES = 8 * 1024 * 1024;

// A browser runs few requests to one host at a time and the others wait their turn, so all
// downloads share one stall timer: a waiting one is not stalled while another moves.
const running = new Set<AbortController>();
let stallTimer: ReturnType<typeof setTimeout> | undefined;

function restartStallTimer(): void {
  clearTimeout(stallTimer);
  if (running.size === 0) return;
  stallTimer = setTimeout(() => {
    const reason = new DOMException("The download stopped moving.", "TimeoutError");
    for (const controller of running) controller.abort(reason);
  }, DOWNLOAD_STALL_TIMEOUT_MS);
}

/**
 * The attachment at `url`, or null when the server refuses it. It may take any time while bytes
 * arrive, and rejects once they stop for a minute.
 */
export async function downloadAttachment(url: string, signal?: AbortSignal): Promise<Blob | null> {
  const stalled = new AbortController();
  running.add(stalled);
  restartStallTimer();
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal,
    });
    restartStallTimer();
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const parts: Blob[] = [];
    let chunks: Uint8Array<ArrayBuffer>[] = [];
    let chunkBytes = 0;
    const reader = response.body?.getReader();
    while (true) {
      const next = await reader?.read();
      if (next === undefined || next.done) break;
      restartStallTimer();
      chunks.push(next.value);
      chunkBytes += next.value.byteLength;
      if (chunkBytes < BLOB_PART_BYTES) continue;
      parts.push(new Blob(chunks));
      chunks = [];
      chunkBytes = 0;
    }
    return new Blob([...parts, ...chunks], { type: response.headers.get("Content-Type") ?? "" });
  } finally {
    running.delete(stalled);
    if (running.size === 0) clearTimeout(stallTimer);
  }
}
