import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

const readFileRevision = vi.hoisted(() => vi.fn());
vi.mock("./MediaFile.ts", () => ({ readFileRevision }));

import * as WorkspacePreviewRevisions from "./WorkspacePreviewRevisions.ts";

it.effect("stops reading a page's files once it has more than are tracked", () =>
  Effect.gen(function* () {
    readFileRevision.mockReturnValue(Effect.succeed("1"));
    const revisions = yield* WorkspacePreviewRevisions.WorkspacePreviewRevisions;
    const page = { workspaceRoot: "/repo", entryRelativePath: "index.html" };
    expect(yield* revisions.revision(page)).toBeDefined();
    for (let i = 0; i < WorkspacePreviewRevisions.MAX_TRACKED_FILES_PER_DOCUMENT; i++)
      yield* revisions.observe(page, `chunk-${i}.js`);
    readFileRevision.mockClear();

    expect(yield* revisions.revision(page)).toBeUndefined();
    yield* revisions.observe(page, "one-more.js");
    expect(readFileRevision).not.toHaveBeenCalled();
  }).pipe(
    Effect.provide(
      WorkspacePreviewRevisions.layer.pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(SecureRandom.layerWebCrypto),
      ),
    ),
  ),
);
