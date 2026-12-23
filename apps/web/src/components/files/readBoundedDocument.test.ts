import { expect, it, vi } from "vite-plus/test";

import { readBoundedDocument } from "./readBoundedDocument";

it.each([
  ["an error answer", { status: 404 }],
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

it("downloads a document again after the tunnel answered while its host was away", async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response("report"));
  vi.stubGlobal("fetch", fetch);
  try {
    const bytes = readBoundedDocument("/report.pdf", new AbortController().signal, 10);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(new TextDecoder().decode(await bytes)).toBe("report");
    expect(fetch).toHaveBeenLastCalledWith(
      "/report.pdf",
      expect.objectContaining({ cache: "reload" }),
    );
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
