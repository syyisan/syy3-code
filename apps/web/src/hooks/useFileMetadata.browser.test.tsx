import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type FilesystemEntryMetadata } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { useFileMetadata } from "./useFileMetadata";

const query = Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null, never>>(
  AsyncResult.initial(),
);
vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: { ...actual.projectEnvironment, fileMetadata: () => query },
  };
});
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

function FileSize() {
  const metadata = useFileMetadata(EnvironmentId.make("metadata-test"), "/workspace/file.txt");
  return <output>{metadata?.byteLength}</output>;
}

it("re-renders a file link only when its metadata changes", async () => {
  const registry = AtomRegistry.make();
  using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
  const loaded = AsyncResult.success<FilesystemEntryMetadata>(
    { kind: "file", byteLength: 12 },
    { timestamp: 1 },
  );
  registry.set(query, loaded);
  const onRender = vi.fn();
  await using screen = await render(
    <RegistryContext value={registry}>
      <Profiler id="file-metadata" onRender={onRender}>
        <FileSize />
      </Profiler>
    </RegistryContext>,
    // This probe only reads metadata.
    { router: false },
  );
  expect(screen.getByRole("status").element()).toHaveTextContent("12");

  const first = onRender.mock.calls.length;
  await act(() => registry.set(query, AsyncResult.waiting(loaded)));
  await act(() =>
    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 12 }, { timestamp: 2 })),
  );
  expect(onRender).toHaveBeenCalledTimes(first);
  await act(() =>
    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 13 }, { timestamp: 3 })),
  );
  expect(screen.getByRole("status").element()).toHaveTextContent("13");
  expect(onRender).toHaveBeenCalledTimes(first + 1);
});
