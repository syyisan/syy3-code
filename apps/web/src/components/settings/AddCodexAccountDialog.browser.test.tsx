import "../../index.css";

import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry as registry } from "../../rpc/atomRegistry";
import { toastManager } from "../ui/toast";

const setup = vi.hoisted(() => ({
  update: vi.fn(async () => ({ _tag: "Success" as const })),
  mutateProviderInstance: vi.fn(async () => AsyncResult.success({})),
}));

const providersAtom = vi.hoisted(() => ({ current: null as unknown }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => providersAtom.current) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: setup.update as never,
      mutateProviderInstance: setup.mutateProviderInstance as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({
    providerInstances: {
      existing: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Existing Claude",
        enabled: true,
      },
    },
  })) as never,
}));

import { AddCodexAccountDialog } from "./AddCodexAccountDialog";

const environmentId = EnvironmentId.make("local");

function codexProvider(
  instanceId: ProviderInstanceId,
  auth: ServerProvider["auth"],
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    installed: true,
    enabled: true,
    version: "test-version",
    status: "ready",
    auth,
    checkedAt: "2026-09-02T00:00:00.000Z",
    models: [],
    skills: [],
    slashCommands: [],
    setup: { canAuthenticate: true, canInstall: false },
  };
}

function createdInstanceId(): ProviderInstanceId {
  const [call] = setup.mutateProviderInstance.mock.calls as unknown as [
    [{ input: { providerInstanceMutation: { instanceId: ProviderInstanceId } } }],
  ];
  return call[0].input.providerInstanceMutation.instanceId;
}

function Owner({
  onClose,
  onAccountCreated,
}: {
  readonly onClose: () => void;
  readonly onAccountCreated: (instanceId: ProviderInstanceId) => void;
}) {
  const [shown, setShown] = useState(true);
  return shown ? (
    <AddCodexAccountDialog
      environmentId={environmentId}
      onClose={() => {
        onClose();
        setShown(false);
      }}
      onAccountCreated={onAccountCreated}
      renderSetup={() => <p>Sign in to ChatGPT</p>}
    />
  ) : null;
}

function resetSetup() {
  setup.update.mockClear();
  setup.mutateProviderInstance.mockReset().mockResolvedValue(AsyncResult.success({}));
}

describe("AddCodexAccountDialog", () => {
  it("creates the managed account via providerInstanceMutation without replacing providerInstances", async () => {
    resetSetup();
    const atom = Atom.make<ReadonlyArray<ServerProvider> | null>([]).pipe(Atom.keepAlive);
    providersAtom.current = atom;
    const onAccountCreated = vi.fn();

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Owner onClose={vi.fn()} onAccountCreated={onAccountCreated} />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Continue" }));

    expect(setup.update).not.toHaveBeenCalled();
    expect(setup.mutateProviderInstance).toHaveBeenCalledTimes(1);
    const [request] = setup.mutateProviderInstance.mock.calls[0] as unknown as [
      {
        environmentId: EnvironmentId;
        input: {
          patch: Record<string, unknown>;
          providerInstanceMutation: {
            operation: string;
            instanceId: ProviderInstanceId;
            instance: Record<string, unknown>;
          };
        };
      },
    ];
    expect(request.environmentId).toBe(environmentId);
    expect(request.input.patch).toEqual({});
    expect(request.input.providerInstanceMutation).toMatchObject({
      operation: "create",
      instance: {
        driver: ProviderDriverKind.make("codex"),
        displayName: "ChatGPT - Personal",
        enabled: true,
        config: { enabled: true, setupMode: "managed" },
      },
    });
    expect(onAccountCreated).toHaveBeenCalledWith(
      request.input.providerInstanceMutation.instanceId,
      "ChatGPT - Personal",
    );
  });

  it("reports an error toast and keeps the form open when creation fails", async () => {
    resetSetup();
    const atom = Atom.make<ReadonlyArray<ServerProvider> | null>([]).pipe(Atom.keepAlive);
    providersAtom.current = atom;
    const toastSpy = vi.spyOn(toastManager, "add");
    using _toastSpy = { [Symbol.dispose]: () => toastSpy.mockRestore() };
    setup.mutateProviderInstance.mockResolvedValueOnce(
      AsyncResult.fail(new Error("instance limit reached")) as never,
    );
    const onAccountCreated = vi.fn();

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Owner onClose={vi.fn()} onAccountCreated={onAccountCreated} />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Continue" }));

    expect(onAccountCreated).not.toHaveBeenCalled();
    await expect.element(page.getByRole("button", { name: "Continue" })).toBeVisible();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description: "instance limit reached",
      }),
    );
  });

  it("plays its close animation before the owner unmounts it once the account connects", async () => {
    resetSetup();
    const atom = Atom.make<ReadonlyArray<ServerProvider> | null>([]).pipe(Atom.keepAlive);
    providersAtom.current = atom;
    const onClose = vi.fn();
    const onAccountCreated = vi.fn();
    // A long exit transition that the test finishes by hand, so the close is
    // observable mid-animation without waiting on real time.
    const style = document.createElement("style");
    style.textContent = `[data-slot="dialog-popup"] { transition: opacity 600s; }
      [data-slot="dialog-popup"][data-ending-style] { opacity: 0; }`;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Owner onClose={onClose} onAccountCreated={onAccountCreated} />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    const instanceId = createdInstanceId();
    await act(() => registry.set(atom, [codexProvider(instanceId, { status: "unauthenticated" })]));
    // Telling the owner about the account does not skip the dialog's own sign-in.
    await expect.element(page.getByText("Sign in to ChatGPT")).toBeVisible();

    await act(() =>
      registry.set(atom, [
        codexProvider(instanceId, { status: "authenticated", subscriptionSharing: true }),
      ]),
    );
    // Closing the dialog starts its exit animation; unmounting now would cut it off.
    await vi.waitFor(() => expect(document.getAnimations()).not.toHaveLength(0));
    expect(onClose).not.toHaveBeenCalled();

    await act(() => {
      for (const animation of document.getAnimations()) animation.finish();
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    // onClose runs before the owner's unmount commits, so wait for the dialog to leave the DOM.
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
