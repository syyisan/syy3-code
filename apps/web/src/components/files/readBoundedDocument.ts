import { downloadWithRetry } from "@t3tools/client-runtime/file-preview";
import { isPreviewError, PreviewError } from "./previewFailure";

export function readBoundedDocument(
  src: string,
  signal: AbortSignal,
  limit: number,
  cache: RequestCache = "default",
) {
  return downloadWithRetry((isRetry) => readOnce(src, signal, limit, isRetry ? "reload" : cache), {
    signal,
    canRetry: (cause) =>
      !src.startsWith("blob:") && (!isPreviewError(cause) || cause.code === "document-unavailable"),
  });
}

async function readOnce(src: string, signal: AbortSignal, limit: number, cache: RequestCache) {
  const response = await fetch(src, { signal, cache });
  if (!response.ok || Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw new PreviewError({
      // A tunnel answers with a 5xx while its host is away.
      code: response.status >= 500 ? "document-unavailable" : "document-unavailable-or-too-large",
    });
  }
  const reader = response.body?.getReader();
  if (!reader) throw new PreviewError({ code: "document-unavailable" });
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new PreviewError({ code: "document-too-large" });
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(chunks).arrayBuffer();
}
