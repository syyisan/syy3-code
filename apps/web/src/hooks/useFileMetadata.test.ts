import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../state/session"), () => ({ useEnvironmentScope: () => true }));
vi.mock(import("../state/query"), () => ({
  useEnvironmentQuery: () => ({ data: undefined }) as never,
}));
vi.mock(import("../state/projects"), () => ({
  projectEnvironment: {
    fileMetadata: ({ input }: { input: { path: string } }) => input.path,
  } as never,
}));

import { getFileMetadataQueryAtom } from "./useFileMetadata";

const environmentId = EnvironmentId.make("env-a");

it("stats an absolute path longer than 512 characters", () => {
  const path = `/${"segment/".repeat(75)}deep.txt`;
  expect(getFileMetadataQueryAtom(environmentId, path)).toBe(path);
});

it.each([
  ["docs ", "/workspace"],
  ["/workspace/docs ", undefined],
  ["file:///workspace/docs%20", undefined],
])("stats %s with trailing path whitespace", (path, cwd) => {
  expect(getFileMetadataQueryAtom(environmentId, path, cwd)).toBe("/workspace/docs ");
});
