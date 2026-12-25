// @effect-diagnostics nodeBuiltinImport:off - Runs the page script in a context of its own.
import * as NodeVM from "node:vm";
import { APP_NAME } from "@t3tools/shared/appIdentity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { PASSKEYS_SCRIPT } from "./passkeysScript.ts";

interface CredentialRequest {
  readonly publicKey?: object;
  readonly mediation?: string;
  readonly signal?: AbortSignal;
}

/** A browser whose native request ends only when its signal aborts, or when `answer` is given. */
const installPage = (answer?: object) => {
  const native = vi.fn(async (options?: CredentialRequest) => {
    if (answer !== undefined) return answer;
    return new Promise((_, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
    });
  });
  const prototype = { create: native, get: native };
  const warn = vi.fn();
  NodeVM.runInNewContext(PASSKEYS_SCRIPT, {
    AbortController,
    AbortSignal,
    CredentialsContainer: { prototype },
    DOMException,
    PublicKeyCredential: () => {},
    clearTimeout,
    console: { warn },
    setTimeout,
  });
  const credentials = Object.create(prototype) as Record<
    "create" | "get",
    (options?: CredentialRequest) => Promise<unknown>
  >;
  return { credentials, native, warn };
};

describe("PASSKEYS_SCRIPT", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each(["create", "get"] as const)(
    "fails a %s request nothing answers after 30 seconds",
    async (name) => {
      const { credentials, warn } = installPage();
      const settled = vi.fn();
      const request = credentials[name]({ publicKey: {} }).catch(settled);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await request;
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          name: "NotAllowedError",
          message: expect.stringContaining(APP_NAME),
        }),
      );
      expect(warn).toHaveBeenCalledOnce();
    },
  );

  it("keeps the page's own abort, and stops the deadline once a request ends", async () => {
    const { credentials } = installPage();
    const page = new AbortController();
    const request = credentials.get({ publicKey: {}, signal: page.signal });
    page.abort(new Error("left the page"));
    await expect(request).rejects.toThrow("left the page");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes on an answer and the page's own options", async () => {
    const credential = { id: "key" };
    const { credentials, native } = installPage(credential);
    const publicKey = { challenge: "abc" };
    await expect(credentials.get(Object.create({ publicKey }))).resolves.toBe(credential);
    expect(native.mock.calls[0]?.[0]?.publicKey).toBe(publicKey);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves passkey autofill and other credentials without a deadline", () => {
    const { credentials, native } = installPage();
    const autofill = { publicKey: {}, mediation: "conditional" };
    void credentials.get(autofill);
    void credentials.get({});
    expect(native.mock.calls).toEqual([[autofill], [{}]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
