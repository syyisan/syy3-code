import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { resolveAccessEnvironmentId } from "../components/settings/ConnectionsSettings.logic";
import { inCatalogOrder } from "./environmentOrder";

const first = { environmentId: EnvironmentId.make("first"), connected: true };
const second = { environmentId: EnvironmentId.make("second"), connected: true };
const unsaved = { environmentId: EnvironmentId.make("unsaved"), connected: true };
const catalog = new Map([first, second].map((entry) => [entry.environmentId, entry]));

it("keeps the implicit access environment when another one is pinned to the top", () => {
  const pinnedOrder = [unsaved, second, first];
  expect(inCatalogOrder(pinnedOrder, catalog)).toEqual([first, second, unsaved]);
  expect(
    resolveAccessEnvironmentId({
      primaryEnvironmentId: null,
      environments: inCatalogOrder(pinnedOrder, catalog),
      selected: null,
    }),
  ).toBe(first.environmentId);
});
