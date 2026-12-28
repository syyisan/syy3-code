import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentCatalog } from "../connection/catalog";

/**
 * Puts environments back in the order this device saved them, which pinning does not change.
 * Anything picked on the user's behalf uses it, so a pin only moves rows in a list.
 */
export function inCatalogOrder<T extends { readonly environmentId: EnvironmentId }>(
  environments: ReadonlyArray<T>,
  catalogEntries: ReadonlyMap<EnvironmentId, unknown>,
): T[] {
  const rank = new Map([...catalogEntries.keys()].map((id, index) => [id, index]));
  return environments.toSorted(
    (left, right) =>
      (rank.get(left.environmentId) ?? rank.size) - (rank.get(right.environmentId) ?? rank.size),
  );
}

export function useInCatalogOrder<T extends { readonly environmentId: EnvironmentId }>(
  environments: ReadonlyArray<T>,
): T[] {
  return inCatalogOrder(environments, useAtomValue(environmentCatalog.catalogValueAtom).entries);
}
