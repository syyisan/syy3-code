import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../index.css";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import * as primaryAuth from "~/environments/primary/auth";
import { getRouter } from "~/router";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The whole app answers here; the one-second default runs out on a loaded machine.
const APP_WAIT = { timeout: 10_000 };

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const first = threadWithHistory("search-first", 1);
const second = threadWithHistory("search-second", 1);
const storageKey = "t3code:thread-search-history:v1";

// Makes `pointer` media rules match as on a touch device. CDP touch emulation is no substitute:
// turning it off leaves `any-hover: hover` and `pointer: fine` false for every later test file.
function matchTouchPointerStyles(): Disposable {
  const originals = new Map<MediaList, string>();
  const visit = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule && /\(pointer:/.test(rule.media.mediaText)) {
        originals.set(rule.media, rule.media.mediaText);
        rule.media.mediaText = rule.media.mediaText
          .replaceAll("(pointer: fine)", "(width < 0px)")
          .replaceAll("(pointer: coarse)", "(width >= 0px)");
      }
      if (rule instanceof CSSGroupingRule || rule instanceof CSSStyleRule) visit(rule.cssRules);
    }
  };
  for (const sheet of document.styleSheets) visit(sheet.cssRules);
  expect(originals.size).toBeGreaterThan(0);
  return {
    [Symbol.dispose]: () => {
      for (const [media, text] of originals) media.mediaText = text;
    },
  };
}

// Mounts the whole app on the second thread with `history` as the saved recent searches.
// Each test mounts its own app: one long flow overran the per-test timeout on slow CI runners.
async function openSearchApp(history: ReadonlyArray<string> = []) {
  await using stack = new AsyncDisposableStack();
  const searchHistory = useSearchQueryHistoryStore.getState();
  searchHistory.clear();
  for (const query of history) searchHistory.remember(query);
  stack.use(installFakeEnvironment([first, second]));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${second.id}`] }),
  );
  await router.load();
  // AppRoot owns the application router.
  const screen = stack.use(await render(<AppRoot router={router} />, { router: false }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  }, APP_WAIT);
  // The threads arrive after the first render; search once the sidebar lists them.
  await expect.element(screen.getByText(first.title).first()).toBeVisible();
  return {
    app: stack.move(),
    router,
    search: screen.getByRole("combobox", { name: "Search threads" }),
    results: screen.getByRole("listbox", { name: "Thread search results" }),
    recent: screen.getByRole("button", { name: "Recent searches" }),
    clearSearch: screen.getByRole("button", { name: "Clear thread search" }),
  };
}

const menuItem = (name: string) => page.getByRole("menuitem", { name, exact: true });

it("keeps the search query and results after opening a result", async () => {
  const { app, router, search, results } = await openSearchApp();
  await using _app = app;
  await userEvent.fill(search, "search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  }, APP_WAIT);
  await expect.element(search).toHaveValue("search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  // The mounted second row moves up, and a click on it must use its new place and query.
  await userEvent.fill(search, "search-second");
  await expect.element(results.getByRole("option")).toHaveLength(1);
  await results.getByRole("option", { name: new RegExp(second.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  expect(useSearchQueryHistoryStore.getState().queries[0]).toBe("search-second");
});

it("reopens and clears recent searches", async () => {
  const { app, search, results, recent, clearSearch } = await openSearchApp(["search-"]);
  await using _app = app;
  await userEvent.fill(search, "no matching thread");
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await recent.click();
  await expect.element(menuItem("no matching thread")).toBeVisible();
  await menuItem("search-").click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toHaveFocus();
  await expect.element(results.getByRole("option")).toHaveLength(2);
  await clearSearch.click();
  await recent.click();
  await expect.element(menuItem("search-")).toHaveLength(1);
  await menuItem("search-").click();
  await recent.click();
  await page.getByRole("menuitem", { name: "Clear search history" }).click();
  await expect.element(search).toHaveValue("");
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(recent).not.toBeInTheDocument();
});

it("shares recent searches across tabs and keeps them for the session when storage is full", async () => {
  const { app, router, search, results, recent } = await openSearchApp();
  await using _app = app;
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await userEvent.fill(search, "current tab");
  await userEvent.keyboard("{Escape}");
  await recent.click();
  await expect.element(menuItem("other tab")).toBeVisible();
  await menuItem("current tab").click();
  localStorage.removeItem(storageKey);
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, storageArea: localStorage }));
  await expect.element(recent).not.toBeInTheDocument();

  const setItem = Storage.prototype.setItem;
  using _quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === storageKey) throw new DOMException("Storage is full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  await userEvent.fill(search, "search-");
  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  }, APP_WAIT);
  await userEvent.fill(search, "session only");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await recent.click();
  await expect.element(menuItem("search-")).toBeVisible();
  await expect.element(menuItem("session only")).toBeVisible();
  await page.getByRole("menuitem", { name: "Clear search history" }).click();
  await expect.element(recent).not.toBeInTheDocument();
});

it("widens the header icon buttons' touch targets without covering each other", async () => {
  using _touch = matchTouchPointerStyles();
  const { app } = await openSearchApp();
  await using _app = app;
  const projectsLocator = page.getByRole("combobox", { name: "Projects" });
  await expect.element(projectsLocator).toBeVisible();
  const projects = projectsLocator.element();
  const newThread = page.getByRole("button", { name: "New thread" }).element();
  const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
  const box = newThread.getBoundingClientRect();
  expect(hit(box.left + box.width / 2, box.bottom + 8)).toBe(newThread);
  const edge = projects.getBoundingClientRect();
  expect(hit(edge.right - 2, edge.top + edge.height / 2)).toBe(projects);
});

it("does not scroll the results when the pointer lands on a partly hidden row", async () => {
  const threads = Array.from({ length: 24 }, (_, index) => threadWithHistory(`search-${index}`, 0));
  using _environment = installFakeEnvironment(threads);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });
  await page.viewport(1400, 480);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the application router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const search = screen.getByRole("combobox", { name: "Search threads" });
  await userEvent.fill(search, "search-");

  const resultsLocator = screen.getByRole("listbox", { name: "Thread search results" });
  await expect.element(resultsLocator.getByRole("option")).toHaveLength(24);
  const results = resultsLocator.element();
  const viewport = results.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  const rows = Array.from(results.querySelectorAll<HTMLElement>('[role="option"]'));
  const middleRow = rows[5]!.getBoundingClientRect();
  const viewportBottom = viewport.getBoundingClientRect().bottom;
  await page.viewport(
    1400,
    Math.floor(window.innerHeight + middleRow.top + middleRow.height / 2 - viewportBottom),
  );
  expect(viewport.scrollTop).toBe(0);
  const viewportRect = viewport.getBoundingClientRect();
  const clippedIndex = rows.findIndex((row) => {
    const rect = row.getBoundingClientRect();
    return rect.top < viewportRect.bottom - 4 && rect.bottom > viewportRect.bottom;
  });
  expect(clippedIndex).toBeGreaterThan(0);
  expect(clippedIndex).toBeLessThan(rows.length - 1);

  const clippedRow = rows[clippedIndex]!;
  const clippedRect = clippedRow.getBoundingClientRect();
  await userEvent.hover(page.elementLocator(viewport), {
    position: {
      x: Math.floor(clippedRect.left - viewportRect.left + 24),
      y: Math.floor((clippedRect.top + viewportRect.bottom) / 2 - viewportRect.top),
    },
  });
  expect(clippedRow.getAttribute("aria-selected")).toBe("true");
  expect(viewport.scrollTop).toBe(0);

  await userEvent.hover(search);
  await userEvent.keyboard("{ArrowDown}");
  expect(rows[clippedIndex + 1]!.getAttribute("aria-selected")).toBe("true");
  expect(viewport.scrollTop).toBeGreaterThan(0);
});
