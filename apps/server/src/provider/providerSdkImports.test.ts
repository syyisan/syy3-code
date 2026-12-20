import { expect, it, vi } from "vite-plus/test";

import { retryableImport } from "./providerSdkImports.ts";

it("loads on demand, shares an in-flight import, and retries a failed import", async () => {
  const first = Promise.withResolvers<{ readonly query: () => void }>();
  const sdk = { query: () => {} };
  const importSdk = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(sdk);
  const load = retryableImport(importSdk);
  expect(importSdk).not.toHaveBeenCalled();

  const request = load();
  expect(load()).toBe(request);
  expect(importSdk).toHaveBeenCalledTimes(1);
  const error = new Error("SDK load failed");
  first.reject(error);
  await expect(request).rejects.toBe(error);

  const retry = load();
  expect(load()).toBe(retry);
  expect(await retry).toBe(sdk);
  expect(load()).toBe(retry);
  expect(importSdk).toHaveBeenCalledTimes(2);
});
