import { expect, it, vi } from "vite-plus/test";

import { animatedImageFormat } from "./animatedImageProbe";

const loop = [0x21, 0xff, 11, ...new TextEncoder().encode("NETSCAPE2.0"), 3, 1, 0, 0, 0];

/** One image block whose pixel data takes about `size` bytes. */
function frame(size: number) {
  const blocks = Array.from({ length: Math.ceil(size / 256) }, () => [
    255,
    ...new Array<number>(255).fill(1),
  ]).flat();
  return [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, ...blocks, 0];
}

function gif(...blocks: ReadonlyArray<ReadonlyArray<number>>) {
  const head = [...new TextEncoder().encode("GIF89a"), 1, 0, 1, 0, 0, 0, 0];
  return Uint8Array.from([...head, ...blocks.flat(), 0x3b]);
}

const png = new Uint8Array(20_000);
png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
png.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
png.set([0, 0, 0x4d, 0, 0x49, 0x44, 0x41, 0x54], 33);

/** Serves `file` and records what was asked for and how many bytes were taken. */
function serve(file: Uint8Array, { ranges = true } = {}) {
  const requests: Array<string | null> = [];
  const taken = { bytes: 0 };
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const range = new Headers(init?.headers).get("range");
    requests.push(range);
    const [start = 0, last = 0] = (range ?? "").match(/\d+/g)?.map(Number) ?? [];
    if (ranges && start >= file.length) return new Response(null, { status: 416 });
    const body = ranges ? file.subarray(start, last + 1) : file;
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (offset >= body.length) return controller.close();
            const chunk = body.slice(offset, offset + 16_384);
            offset += chunk.length;
            taken.bytes += chunk.length;
            controller.enqueue(chunk);
          },
        },
        { highWaterMark: 0 },
      ),
      { status: ranges ? 206 : 200 },
    );
  });
  return { requests, taken, [Symbol.dispose]: () => fetchSpy.mockRestore() };
}

it("reads only the head of a still PNG, once per URL", async () => {
  using server = serve(png);
  const source = { src: "https://host.test/assets/1/shot.png?v=1" };
  expect(await animatedImageFormat(source)).toBeNull();
  expect(await animatedImageFormat({ src: `${source.src}#part` })).toBeNull();
  expect(server.requests).toEqual(["bytes=0-4095"]);
  expect(server.taken.bytes).toBe(4096);
});

it("reads a GIF up to its second frame", async () => {
  using server = serve(gif(frame(50_000), frame(500_000)));
  expect(await animatedImageFormat({ src: "https://host.test/assets/2/loop.gif" })).toBe("GIF");
  expect(server.requests).toEqual(["bytes=0-4095", "bytes=4096-1048575"]);
  expect(server.taken.bytes).toBeLessThan(80_000);
});

it("stops the transfer of a server that ignores ranges", async () => {
  using server = serve(gif(frame(50_000), frame(500_000)), { ranges: false });
  expect(await animatedImageFormat({ src: "https://host.test/assets/3/loop.gif" })).toBe("GIF");
  expect(server.requests).toHaveLength(1);
  expect(server.taken.bytes).toBeLessThan(80_000);
});

it("goes by the loop request when the first frame is larger than the cap", async () => {
  using server = serve(gif(loop, frame(1_500_000), frame(10)));
  expect(await animatedImageFormat({ src: "https://host.test/assets/4/loop.gif" })).toBe("GIF");
  expect(server.taken.bytes).toBe(1024 * 1024);
});

it("asks another site for nothing and leaves other formats alone", async () => {
  using server = serve(gif(frame(1), frame(1)));
  const external = (src: string) => animatedImageFormat({ src, external: true });
  expect(await external("https://elsewhere.test/cat.gif?x=1")).toBe("GIF");
  expect(await external("https://elsewhere.test/cat.webp")).toBeNull();
  expect(await animatedImageFormat({ src: "https://host.test/assets/5/photo.jpg" })).toBeNull();
  expect(server.requests).toEqual([]);
});

it("forgets a failed read, so the image is asked for again", async () => {
  const src = "https://host.test/assets/6/loop.gif";
  {
    using _offline = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    expect(await animatedImageFormat({ src })).toBeNull();
  }
  using _server = serve(gif(frame(1), frame(1)));
  expect(await animatedImageFormat({ src })).toBe("GIF");
});

it("reads bytes already at hand: a file and a data URL", async () => {
  using server = serve(png);
  const moving = gif(frame(10_000), frame(1));
  expect(await animatedImageFormat({ src: new File([moving], "a", { type: "image/gif" }) })).toBe(
    "GIF",
  );
  const base64 = Buffer.from(moving).toString("base64");
  expect(await animatedImageFormat({ src: `data:image/gif;base64,${base64}` })).toBe("GIF");
  expect(await animatedImageFormat({ src: "data:image/gif;base64,%%%" })).toBeNull();
  expect(server.requests).toEqual([]);
});
