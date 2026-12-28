import { notingCurrentDirectoryLookup } from "../process/currentDirectoryLookup.ts";

export function retryableImport<A>(load: () => Promise<A>): () => Promise<A> {
  let pending: Promise<A> | undefined;
  return () =>
    (pending ??= load().catch((cause) => {
      pending = undefined;
      throw cause;
    }));
}

export const loadClaudeAgentSdk = retryableImport(() =>
  notingCurrentDirectoryLookup(() => import("@anthropic-ai/claude-agent-sdk")),
);
export const loadCodexAppServerClient = retryableImport(
  () => import("effect-codex-app-server/client"),
);
