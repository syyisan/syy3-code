import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";

const state = vi.hoisted(() => ({
  add: vi.fn(() => "toast-1"),
  close: vi.fn(),
  connection: null as unknown,
}));

vi.mock("../state/environments", () => ({ usePrimaryEnvironment: () => ({}) }));
vi.mock("./settings/ConnectionDiagnosisDetails", () => ({
  useConnectionDiagnosis: () => state.connection,
}));
vi.mock("./ui/toast", () => ({ toastManager: { add: state.add, close: state.close } }));

import { SavedKeyNotice } from "./SavedKeyNotice";

const failing = (phase: string, attempt: number, keyHelp: string | null) => ({
  diagnosis: { headline: "The host did not answer", keyHelp },
  state: { phase, attempt },
});

it("explains a saved key once the server stays away, until it connects", async () => {
  state.connection = failing("backoff", 1, "Create a new link.");
  await using screen = await render(<SavedKeyNotice />);
  expect(state.add).not.toHaveBeenCalled();

  state.connection = failing("backoff", 3, null);
  await screen.rerender(<SavedKeyNotice />);
  expect(state.add).not.toHaveBeenCalled();

  state.connection = failing("backoff", 3, "Create a new link.");
  await screen.rerender(<SavedKeyNotice />);
  state.connection = failing("connecting", 4, "Create a new link.");
  await screen.rerender(<SavedKeyNotice />);
  expect(state.add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      title: "The host did not answer",
      description: "Create a new link.",
    }),
  );
  expect(state.close).not.toHaveBeenCalled();

  state.connection = { diagnosis: null, state: { phase: "connected", attempt: 0 } };
  await screen.rerender(<SavedKeyNotice />);
  expect(state.close).toHaveBeenCalledExactlyOnceWith("toast-1");
});

it("explains a changed key at once", async () => {
  state.add.mockClear();
  state.connection = failing("blocked", 1, "Create a new link.");
  await using _screen = await render(<SavedKeyNotice />);
  expect(state.add).toHaveBeenCalledOnce();
});
