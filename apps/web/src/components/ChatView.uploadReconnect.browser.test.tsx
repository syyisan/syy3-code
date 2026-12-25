import { createMemoryHistory } from "@tanstack/react-router";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { readAttachmentUpload, releaseAttachmentUpload } from "~/lib/attachmentUploadQueue";
import { getRouter } from "~/router";
import { readPreparedConnection } from "~/state/session";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render, stubGlobal } from "../../test/render";

const GIB = 1024 ** 3;

const socket = vi.hoisted(() => ({
  // The test server, which is loopback and so a direct route.
  httpBaseUrl: window.location.origin,
  drop: (): void => {},
  /** While set, a reconnect waits on it. */
  gate: null as Promise<void> | null,
}));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  const connect: FakeDriver["connect"] = (entry) =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => socket.gate);
      const lease = yield* fakeDriver.connect(entry);
      const dropped = new Promise<void>((resolve) => (socket.drop = resolve));
      const error = new ConnectionTransientError({
        reason: "network",
        detail: "The socket closed.",
      });
      const closed = Effect.promise(() => dropped).pipe(Effect.andThen(Effect.fail(error)));
      return {
        ...lease,
        prepared: { ...lease.prepared, httpBaseUrl: socket.httpBaseUrl },
        session: { ...lease.session, closed },
      };
    });
  return {
    ...actual,
    layer: Layer.succeed(actual.ConnectionDriver, { ...fakeDriver, connect }),
  };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

/** An upload whose bytes stay on their way until something aborts it. */
class HeldRequest extends EventTarget {
  static requests: HeldRequest[] = [];
  readonly upload = new EventTarget();
  timeout = 0;
  aborted = false;
  open() {}
  setRequestHeader() {}
  send() {
    HeldRequest.requests.push(this);
  }
  abort() {
    this.aborted = true;
    this.dispatchEvent(new Event("abort"));
  }
}

it("a failed upload whose chip was deleted stays cancelled on reconnect, until undo brings it back", async () => {
  const thread = threadWithHistory("thread-upload-deleted-chip", 1);
  using _environment = installFakeEnvironment([thread], { maxUploadBytes: 2 * GIB });
  using _uploadUrl = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({
      attachmentId: "pending-deleted",
      relativeUrl: "/api/attachments/upload/pending-deleted",
      expiresAt: 4_102_444_800_000,
    }),
  );
  HeldRequest.requests = [];
  socket.gate = null;
  socket.httpBaseUrl = window.location.origin;
  using _request = stubGlobal("XMLHttpRequest", HeldRequest);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const draftFiles = () =>
    useComposerDraftStore
      .getState()
      .getComposerDraft(target)
      ?.files.map((file) => file.id) ?? [];
  using _draft = {
    [Symbol.dispose]: () => {
      releaseAttachmentUpload("deleted");
      useComposerDraftStore.getState().clearComposerContent(target);
    },
  };
  useComposerDraftStore.getState().addFiles(
    target,
    [
      {
        type: "file",
        id: "deleted",
        name: "notes.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 4,
        file: new File(["disk"], "notes.bin"),
      },
    ],
    { appendReference: true },
  );
  await vi.waitFor(() => expect(HeldRequest.requests).toHaveLength(1));

  let open!: () => void;
  socket.gate = new Promise((resolve) => (open = resolve));
  socket.drop();
  HeldRequest.requests[0]!.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(readPreparedConnection(ENVIRONMENT_ID)).toBeNull());
  await vi.waitFor(() => expect(readAttachmentUpload("deleted")?.status).toBe("failed"));

  page.getByTestId("composer-editor").element().focus();
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(draftFiles()).toEqual([]));
  expect(readAttachmentUpload("deleted")).toBeUndefined();

  open();
  await vi.waitFor(() => expect(readPreparedConnection(ENVIRONMENT_ID)).not.toBeNull(), {
    timeout: 10_000,
  });
  expect(readAttachmentUpload("deleted")).toBeUndefined();
  expect(HeldRequest.requests).toHaveLength(1);

  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await vi.waitFor(() => expect(draftFiles()).toEqual(["deleted"]));
  await vi.waitFor(() => expect(HeldRequest.requests).toHaveLength(2));
});

it("a large upload outlives a dropped socket, and ends once the route turns out to be a tunnel", async () => {
  const thread = threadWithHistory("thread-upload-reconnect", 1);
  using _environment = installFakeEnvironment([thread], { maxUploadBytes: 2 * GIB });
  using _uploadUrl = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({
      attachmentId: "pending-large",
      relativeUrl: "/api/attachments/upload/pending-large",
      expiresAt: 4_102_444_800_000,
    }),
  );
  HeldRequest.requests = [];
  using _request = stubGlobal("XMLHttpRequest", HeldRequest);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _draft = {
    [Symbol.dispose]: () => {
      releaseAttachmentUpload("large");
      useComposerDraftStore.getState().clearComposerContent(target);
    },
  };
  useComposerDraftStore.getState().addFiles(target, [
    {
      type: "file",
      id: "large",
      name: "disk.img",
      mimeType: "application/octet-stream",
      sizeBytes: GIB,
      file: new File(["disk"], "disk.img"),
    },
  ]);
  await vi.waitFor(() => expect(HeldRequest.requests).toHaveLength(1));

  const reconnect = async (httpBaseUrl: string) => {
    let open!: () => void;
    socket.gate = new Promise((resolve) => (open = resolve));
    socket.httpBaseUrl = httpBaseUrl;
    socket.drop();
    await vi.waitFor(() => expect(readPreparedConnection(ENVIRONMENT_ID)).toBeNull());
    // The composer has rendered without a connection.
    await expect.element(page.getByText("disk.img").first()).toBeVisible();
    const abortedWhileDown = HeldRequest.requests[0]!.aborted;
    open();
    await vi.waitFor(
      () => expect(readPreparedConnection(ENVIRONMENT_ID)?.httpBaseUrl).toBe(httpBaseUrl),
      { timeout: 10_000 },
    );
    return abortedWhileDown;
  };

  expect(await reconnect(window.location.origin)).toBe(false);
  expect(HeldRequest.requests).toHaveLength(1);
  expect(HeldRequest.requests[0]!.aborted).toBe(false);
  expect(readAttachmentUpload("large")?.status).toBe("uploading");

  expect(await reconnect("https://desk.invalid/")).toBe(false);
  await vi.waitFor(() => expect(HeldRequest.requests[0]!.aborted).toBe(true));
  expect(HeldRequest.requests).toHaveLength(1);
});
