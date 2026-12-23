import { expect, it, vi } from "vite-plus/test";

import { readBoundedDocument } from "./readBoundedDocument";

it.each([
  ["an error answer", { status: 500 }],
  ["a file over the limit", { headers: { "content-length": "11" } }],
])("cancels the body of %s", async (_name, init) => {
  const cancel = vi.fn();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ cancel }), init));
  try {
    await expect(
      readBoundedDocument("/report.pdf", new AbortController().signal, 10),
    ).rejects.toMatchObject({ code: "document-unavailable-or-too-large" });
    expect(cancel).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
