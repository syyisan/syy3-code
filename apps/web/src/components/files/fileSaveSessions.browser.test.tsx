import { render, fakeTimers } from "../../../test/render";
import {
  AuthFilesystemWriteScope,
  type AuthSessionState,
  EnvironmentId,
  ProjectWriteFileError,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

const { runAtomCommand, sessionState, disk } = vi.hoisted(() => ({
  runAtomCommand: vi.fn(),
  sessionState: { atom: null as unknown },
  disk: { text: "read" },
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));
// The real session atom boots the connection runtime, whose endless discovery poll
// would keep vi.runAllTimersAsync from ever draining once its timers are faked.
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const reactivity = await import("effect/reactivity");
  const sessionAtom = reactivity.Atom.make(reactivity.AsyncResult.initial<AuthSessionState>());
  sessionState.atom = sessionAtom;
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: () => sessionAtom },
    readEnvironmentScope: () => true,
  };
});
// The same goes for a real file read, so this one answers at once.
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  const { AsyncResult: Result, Atom } = await import("effect/reactivity");
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      readFile: Atom.family(() =>
        Atom.make(() => Result.success({ contents: disk.text, truncated: false })),
      ) as never,
    },
  };
});

import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  changeFileSaveSession,
  dropFileDraft,
  saveOverChangedFile,
  useFileSaveSession,
} from "./fileSaveSessions";
import { getUnsavedProjectFile, setProjectFileQueryData } from "./projectFilesQueryState";

const target = {
  environmentId: EnvironmentId.make("file-save-sessions-browser"),
  cwd: "/workspace",
  relativePath: "README.md",
};
const onPendingChange = vi.fn();

/** What an editor showing `shown` does when the person's typing makes it `contents`. */
function edit(contents: string, shown: string) {
  setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, contents, shown);
  changeFileSaveSession(target, contents);
}
const draft = () => getUnsavedProjectFile(target.environmentId, target.cwd, target.relativePath);

// The editor and rendered-markdown surfaces are different component types, so
// switching between them unmounts one session holder and mounts another.
function EditorSurface() {
  useFileSaveSession({ ...target }, onPendingChange);
  return <div>editor</div>;
}
function MarkdownSurface() {
  useFileSaveSession({ ...target }, onPendingChange);
  return <div>markdown</div>;
}

describe("file save sessions in React", () => {
  it("writes a pending draft once when the file switches surfaces under StrictMode", async () => {
    let finishWrite = () => {};
    runAtomCommand.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    await using screen = await render(
      <StrictMode>
        <EditorSurface />
      </StrictMode>,
      { router: false }, // no routes involved; the surfaces are bare effect hosts
    );
    using _timers = fakeTimers();
    edit("draft", "read");

    await screen.rerender(
      <StrictMode>
        <MarkdownSurface />
      </StrictMode>,
    );
    finishWrite();
    await vi.runAllTimersAsync();

    expect(runAtomCommand.mock.calls.map(([, , request]) => request)).toEqual([
      {
        environmentId: target.environmentId,
        input: {
          cwd: "/workspace",
          relativePath: "README.md",
          contents: "draft",
          ifRevisions: [fileContentRevision("read")],
        },
      },
    ]);
    expect(onPendingChange).toHaveBeenLastCalledWith(target, false);
  });

  it("writes a draft that failed while disconnected once the environment reconnects", async () => {
    const session = {
      authenticated: true,
      permissions: [AuthFilesystemWriteScope],
    } as unknown as AuthSessionState;
    const sessionAtom = sessionState.atom as Parameters<typeof appAtomRegistry.set>[0];
    appAtomRegistry.set(sessionAtom, AsyncResult.success(session));
    runAtomCommand
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail("host is not connected")))
      .mockResolvedValue(AsyncResult.success(undefined));
    await using _screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();

    // The socket is down, but the last session state still grants write access.
    appAtomRegistry.set(sessionAtom, AsyncResult.waiting(AsyncResult.success(session)));
    edit("- jam", "");
    await vi.runAllTimersAsync();
    expect(runAtomCommand).toHaveBeenCalledOnce();

    // Reconnecting fetches the same grant again; the unsaved draft must be written.
    appAtomRegistry.set(sessionAtom, AsyncResult.success(session));
    await vi.runAllTimersAsync();

    expect(runAtomCommand.mock.calls.map(([, , request]) => request.input.contents)).toEqual([
      "- jam",
      "- jam",
    ]);
    expect(onPendingChange).toHaveBeenLastCalledWith(target, false);
  });

  it("keeps a draft made while disconnected when the file changed on disk meanwhile", async () => {
    disk.text = "read";
    const sessionAtom = sessionState.atom as Parameters<typeof appAtomRegistry.set>[0];
    const session = {
      authenticated: true,
      permissions: [AuthFilesystemWriteScope],
    } as unknown as AuthSessionState;
    const setConnected = (connected: boolean) => {
      const result = AsyncResult.success(session);
      appAtomRegistry.set(sessionAtom, connected ? result : AsyncResult.waiting(result));
    };
    setConnected(false);
    runAtomCommand
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail("host is not connected")))
      .mockImplementation(async (_registry, _command, { input }) => {
        if (input.ifRevisions.includes(fileContentRevision(disk.text))) disk.text = input.contents;
        else {
          const failure = "changed_on_disk";
          return AsyncResult.failure(
            Cause.fail(new ProjectWriteFileError({ cwd: "/", relativePath: "f", failure })),
          );
        }
        return AsyncResult.success(undefined);
      });
    await using screen = await render(<EditorSurface />, { router: false }); // a bare effect host
    using _timers = fakeTimers();
    edit("read, mine", "read");
    await vi.runAllTimersAsync();

    disk.text = "from an agent";
    setConnected(true);
    await vi.runAllTimersAsync();
    // Closing the file and dropping the connection once more must not settle the question.
    await screen.rerender(<></>);
    setConnected(false);
    setConnected(true);
    await screen.rerender(<EditorSurface />);
    await vi.runAllTimersAsync();

    expect(disk.text).toBe("from an agent");
    expect(draft()).toMatchObject({ changedOnDisk: true, data: { contents: "read, mine" } });
    const other = EnvironmentId.make("another-machine");
    expect(getUnsavedProjectFile(other, target.cwd, target.relativePath)).toBeNull();
    dropFileDraft(target);
  });

  it("saves a file closed while disconnected once it reconnects, but not over an outside change", async () => {
    const sessionAtom = sessionState.atom as Parameters<typeof appAtomRegistry.set>[0];
    const session = {
      authenticated: true,
      permissions: [AuthFilesystemWriteScope],
    } as unknown as AuthSessionState;
    let connected = true;
    const setConnected = (next: boolean) => {
      connected = next;
      const result = AsyncResult.success(session);
      appAtomRegistry.set(sessionAtom, connected ? result : AsyncResult.waiting(result));
    };
    runAtomCommand.mockReset().mockImplementation(async (_registry, _command, { input }) => {
      if (!connected) return AsyncResult.failure(Cause.fail("host is not connected"));
      if (!input.ifRevisions.includes(fileContentRevision(disk.text))) {
        const failure = "changed_on_disk";
        return AsyncResult.failure(
          Cause.fail(new ProjectWriteFileError({ cwd: "/", relativePath: "f", failure })),
        );
      }
      disk.text = input.contents;
      return AsyncResult.success(undefined);
    });
    using _timers = fakeTimers();
    for (const outside of [null, "from an agent"]) {
      disk.text = "read";
      setConnected(false);
      await using screen = await render(<EditorSurface />, { router: false });
      edit("read, mine", "read");
      await screen.rerender(<></>);
      await vi.runAllTimersAsync();
      expect(draft()?.data.contents).toBe("read, mine");

      if (outside !== null) disk.text = outside;
      setConnected(true);
      await vi.runAllTimersAsync();
      expect(disk.text).toBe(outside ?? "read, mine");
      if (outside === null) expect(draft()).toBeNull();
      else expect(draft()).toMatchObject({ changedOnDisk: true });
    }
    dropFileDraft(target);
  });

  it("never writes over a change from outside until the person chooses", async () => {
    disk.text = "read";
    runAtomCommand.mockReset().mockImplementation(async (_registry, _command, { input }) => {
      if (input.ifRevisions && !input.ifRevisions.includes(fileContentRevision(disk.text))) {
        const failure = "changed_on_disk";
        return AsyncResult.failure(
          Cause.fail(new ProjectWriteFileError({ cwd: "/", relativePath: "f", failure })),
        );
      }
      disk.text = input.contents;
      return AsyncResult.success(undefined);
    });
    await using screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();
    edit("read, mine", "read");
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("read, mine");

    disk.text = "from an agent";
    edit("read, mine, more", "read, mine");
    // Closing the file saves at once, and the refused draft is there when it opens again.
    await screen.rerender(<></>);
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("from an agent");
    expect(draft()).toMatchObject({ changedOnDisk: true, data: { contents: "read, mine, more" } });
    await screen.rerender(<EditorSurface />);
    await vi.runAllTimersAsync();
    edit("read, mine, more, still", "read, mine, more");
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("from an agent");
    expect(draft()?.data.contents).toBe("read, mine, more, still");

    // The decision covers one save. If that one fails, the next must not remove a later change.
    runAtomCommand.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("host is not connected")));
    saveOverChangedFile(target, onPendingChange);
    await vi.runAllTimersAsync();
    disk.text = "from an agent, later";
    edit("mine, still", "read, mine, more, still");
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("from an agent, later");

    // It writes at once, and the question stays until the answer.
    saveOverChangedFile(target, onPendingChange);
    expect(disk.text).toBe("mine, still");
    expect(draft()?.changedOnDisk).toBe(true);
    await vi.runAllTimersAsync();
    expect(draft()).toBeNull();

    disk.text = "from an agent again";
    edit("mine again", "mine, still");
    await vi.runAllTimersAsync();
    dropFileDraft(target);
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("from an agent again");
    expect(draft()).toBeNull();

    // A save can arrive while its answer is lost. The next one is not a conflict with itself.
    runAtomCommand.mockImplementationOnce(async (_registry, _command, { input }) => {
      disk.text = input.contents;
      return AsyncResult.failure(Cause.interrupt());
    });
    edit("arrived", "from an agent again");
    await vi.runAllTimersAsync();
    edit("arrived, more", "arrived");
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("arrived, more");
  });

  it("asks before the page closes for as long as an edit is not on disk", async () => {
    const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    let answer = (_result: unknown) => {};
    runAtomCommand
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail("host is not connected")))
      .mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await using _screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();
    expect(asks()).toBe(false);
    edit("typed just now", "read");
    expect(asks()).toBe(true);
    expect(runAtomCommand).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(asks()).toBe(true);
    edit("typed just now, more", "typed just now");
    await vi.advanceTimersByTimeAsync(500);
    expect(asks()).toBe(true);
    runAtomCommand.mockResolvedValue(AsyncResult.success(undefined));
    answer(AsyncResult.success(undefined));
    await vi.runAllTimersAsync();
    expect(asks()).toBe(false);
  });

  it("allows leaving after undo unless an older write could still reach the disk", async () => {
    const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const save = Promise.withResolvers<unknown>();
    runAtomCommand
      .mockReset()
      .mockReturnValueOnce(save.promise)
      .mockResolvedValue(AsyncResult.failure(Cause.fail("not connected")));
    await using _screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();
    edit("mine", "read");
    expect(asks()).toBe(true);
    edit("read", "mine");
    expect(asks()).toBe(true);
    save.resolve(AsyncResult.failure(Cause.fail("not connected")));
    await vi.runAllTimersAsync();
    expect(asks()).toBe(false);
    await vi.runAllTimersAsync();
    dropFileDraft(target);
  });

  it("says the disk is full when that is why a save failed", async () => {
    runAtomCommand.mockReset().mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(
          new ProjectWriteFileError({
            cwd: "/",
            relativePath: "f",
            failure: "operation_failed",
            noSpace: true,
          }),
        ),
      ),
    );
    using addToast = vi.spyOn(toastManager, "add");
    await using _screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();
    edit("too much", "read");
    await vi.runAllTimersAsync();

    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({
        description:
          "Not enough disk space to save README.md. Free some space on that machine and try again.",
      }),
    );
    expect(draft()?.data.contents).toBe("too much");
    dropFileDraft(target);
  });
});
