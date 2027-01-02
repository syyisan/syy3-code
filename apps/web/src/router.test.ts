import { createMemoryHistory } from "@tanstack/react-router";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { getRouter } from "./router";
import { Route as PairRoute } from "./routes/pair";

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["/guest", false],
  ["/", "intent"],
] as const)("preloads app pages from %s: %s", (pathname, preload) => {
  vi.stubGlobal("window", { location: new URL(pathname, "http://localhost") });

  const router = getRouter(createMemoryHistory({ initialEntries: [pathname] }));

  expect(router.options.defaultPreload).toBe(preload);
});

it("keeps a guest on the pairing route instead of redirecting", async () => {
  const authGateState = { status: "guest" } as const;
  const beforeLoad = PairRoute.options.beforeLoad as unknown as (input: {
    context: { authGateState: typeof authGateState };
  }) => Promise<unknown>;

  await expect(beforeLoad({ context: { authGateState } })).resolves.toEqual({ authGateState });
});
