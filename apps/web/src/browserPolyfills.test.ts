import { expect, it, vi } from "vite-plus/test";

function withoutNewStatics() {
  const removed = (
    [
      [Promise, "withResolvers"],
      [Map, "groupBy"],
      [AbortSignal, "any"],
    ] as const
  ).map(([owner, name]) => {
    const original = Object.getOwnPropertyDescriptor(owner, name)!;
    Reflect.deleteProperty(owner, name);
    return () => Object.defineProperty(owner, name, original);
  });
  return { [Symbol.dispose]: () => removed.forEach((restore) => restore()) };
}

it("fills in what Safari before 17.4 lacks", async () => {
  using _oldSafari = withoutNewStatics();
  vi.resetModules();
  await vi.importActual("./browserPolyfills");

  const sent = Promise.withResolvers<string>();
  sent.resolve("sent");
  expect(await sent.promise).toBe("sent");
  const failed = Promise.withResolvers<string>();
  failed.reject(new Error("failed"));
  await expect(failed.promise).rejects.toThrow("failed");

  expect([...Map.groupBy([1, 2, 3], (item) => item % 2)]).toEqual([
    [1, [1, 3]],
    [0, [2]],
  ]);

  const controller = new AbortController();
  const any = AbortSignal.any([new AbortController().signal, controller.signal]);
  expect(any.aborted).toBe(false);
  controller.abort("stop");
  expect(any.reason).toBe("stop");
});
