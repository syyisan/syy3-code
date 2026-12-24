import { useEffect } from "react";

const MAX_SCOPES = 100;

/**
 * Session-only view state by scope, such as one pull request's folds. Past the limit the least
 * recently used scope is forgotten, but never one a mounted view retains.
 */
export class ScopedViewState<T> {
  private readonly entries = new Map<string, T>();
  private readonly retained = new Map<string, number>();
  private readonly maxScopes: number;

  constructor(maxScopes = MAX_SCOPES) {
    this.maxScopes = maxScopes;
  }

  get(key: string): T | undefined {
    const value = this.entries.get(key);
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size <= this.maxScopes) return;
    for (const candidate of this.entries.keys()) {
      if (candidate === key || this.retained.has(candidate)) continue;
      this.entries.delete(candidate);
      if (this.entries.size <= this.maxScopes) return;
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  retain(key: string): () => void {
    this.retained.set(key, (this.retained.get(key) ?? 0) + 1);
    return () => {
      const count = this.retained.get(key) ?? 0;
      if (count > 1) this.retained.set(key, count - 1);
      else this.retained.delete(key);
    };
  }
}

export function useRetainedViewState<T>(state: ScopedViewState<T>, key: string | null): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the scope in a module-level store for as long as the view is mounted
  useEffect(() => (key === null ? undefined : state.retain(key)), [state, key]);
}
