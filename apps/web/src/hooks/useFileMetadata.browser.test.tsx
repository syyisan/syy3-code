import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId, type FilesystemEntryMetadata } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { MarkdownFileLink } from "../components/chat/MarkdownFileLink";
import { SharedTooltipProvider } from "../components/ui/shared-tooltip";
import { FileMetadataThreadContext } from "./FileMetadataThreadProvider";
import { useFileMetadata } from "./useFileMetadata";

const query = Atom.make<AsyncResult.AsyncResult<FilesystemEntryMetadata | null, never>>(
  AsyncResult.initial(),
);
const readMetadata = vi.hoisted(() => vi.fn());
vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: { ...actual.projectEnvironment, fileMetadata: readMetadata },
  };
});
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

readMetadata.mockImplementation(() => query);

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

it("reads a file link's tooltip size through the thread the link is in", async () => {
  const registry = AtomRegistry.make();
  using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
  registry.set(query, AsyncResult.success({ kind: "file", byteLength: 12 }));
  const environmentId = EnvironmentId.make("metadata-test");
  const threadRef = { environmentId, threadId: ThreadId.make("metadata-thread") };
  const unused = () => Promise.reject(new Error("not used"));
  await using screen = await render(
    <RegistryContext value={registry}>
      <SharedTooltipProvider>
        <FileMetadataThreadContext value={threadRef}>
          <MarkdownFileLink
            environmentId={environmentId}
            href="file:///workspace/file.txt"
            targetPath="/workspace/file.txt"
            iconPath="/workspace/file.txt"
            workspaceRelativePath={null}
            panelPath={null}
            label="file.txt"
            copyMarkdown=""
            theme="light"
            openInEditorMenuLabel=""
            onOpenInPanel={() => {}}
            resolveDragPath={unused}
            resolveCopyPaths={unused}
          />
        </FileMetadataThreadContext>
      </SharedTooltipProvider>
    </RegistryContext>,
  );
  readMetadata.mockClear();
  await userEvent.hover(screen.getByRole("button", { name: /file\.txt/ }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain("1 KB"),
  );
  expect(readMetadata).toHaveBeenCalled();
  for (const [request] of readMetadata.mock.calls) {
    expect(request.input).toEqual({ path: "/workspace/file.txt", threadId: threadRef.threadId });
  }
});
