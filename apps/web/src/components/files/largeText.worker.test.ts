import { expect, it, vi } from "vite-plus/test";

import {
  PREVIEW_PAGE_ROWS,
  type TextPreviewRequest,
  type TextPreviewResult,
} from "./largeTextProtocol";

async function openWorker(input: Omit<Extract<TextPreviewRequest, { type: "open" }>, "type">) {
  const worker = new EventTarget();
  let resolvePage = (_rows: string[][]) => {};
  let rejectPage = (_cause: Error) => {};
  let pageIndex = 0;
  let complete = false;
  const loaded = Promise.withResolvers<void>();
  vi.stubGlobal(
    "self",
    Object.assign(worker, {
      postMessage: (result: TextPreviewResult) => {
        if (result.type === "error") {
          loaded.reject(new Error(result.code ?? result.message));
          rejectPage(new Error(result.code ?? result.message));
        }
        if (result.type === "meta") complete = result.complete;
        if (result.type === "page") {
          if (complete) loaded.resolve();
          if (result.index === pageIndex) resolvePage(result.rows);
        }
      },
    }),
  );
  vi.resetModules();
  await import("./largeText.worker");
  worker.dispatchEvent(new MessageEvent("message", { data: { type: "open", ...input } }));
  await loaded.promise;
  return (index: number) =>
    new Promise<string[][]>((resolve, reject) => {
      pageIndex = index;
      resolvePage = resolve;
      rejectPage = reject;
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "page", index } }));
    });
}

const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);

it.each([
  [
    "a GBK CSV",
    ",",
    ["Name,Status\n", "Other,x\n".repeat(PREVIEW_PAGE_ROWS - 1), gbk, ",Done\n"],
    1,
    ["中文", "Done"],
  ],
  [
    "a GBK TSV whose first field looks like a partial BOM",
    "\t",
    ["\n", new Uint8Array([0xbb, 0xbf]), "\nx\n"],
    0,
    ["豢"],
  ],
] as const)(
  "pages %s the same way as a small GBK preview",
  async (_name, delimiter, parts, index, row) => {
    vi.stubGlobal("fetch", async () => new Response(new Blob([...parts])));
    try {
      const page = await openWorker({ src: "/export.csv", delimiter });
      expect(await page(index)).toContainEqual(row);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("replaces a page sent as UTF-8 once a later chunk shows the file is GBK", async () => {
  const later = Promise.withResolvers<void>();
  const body = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(
        new Uint8Array([...encoder.encode("a\n".repeat(PREVIEW_PAGE_ROWS)), 0xc2, 0xa9, 10]),
      );
      await later.promise;
      controller.enqueue(new Uint8Array([...gbk, 10]));
      controller.close();
    },
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  const worker = new EventTarget();
  const pageOne: string[][][] = [];
  const done = Promise.withResolvers<void>();
  let complete = false;
  vi.stubGlobal(
    "self",
    Object.assign(worker, {
      postMessage: (result: TextPreviewResult) => {
        if (result.type === "error") done.reject(new Error(result.code ?? result.message));
        if (result.type === "meta") {
          complete = result.complete;
          if (!complete && pageOne.length === 0)
            worker.dispatchEvent(new MessageEvent("message", { data: { type: "page", index: 1 } }));
        }
        if (result.type === "page" && result.index === 1) {
          pageOne.push(result.rows);
          later.resolve();
        }
        if (result.type === "page" && complete) done.resolve();
      },
    }),
  );
  try {
    vi.resetModules();
    await import("./largeText.worker");
    worker.dispatchEvent(
      new MessageEvent("message", { data: { type: "open", src: "/export.tsv", delimiter: null } }),
    );
    await done.promise;
    expect(pageOne.at(-1)?.[0]).toEqual([
      new TextDecoder("gb18030").decode(new Uint8Array([0xc2, 0xa9])),
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reports a Windows-1252 CSV as not UTF-8 text", async () => {
  // Excel on Western Windows saves "Café" as 43 61 66 E9, which is neither UTF-8 nor GB18030.
  const bytes = new Uint8Array([...new TextEncoder().encode("Name,Place\nAnna,Caf"), 0xe9, 0x0a]);
  vi.stubGlobal("fetch", async () => new Response(new Blob([bytes])));
  try {
    await expect(openWorker({ src: "/export.csv", delimiter: "," })).rejects.toThrow(
      "text-not-utf8",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
