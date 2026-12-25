import { APP_NAME } from "@t3tools/shared/appIdentity";

const NO_ANSWER = `No passkey or security key answered in this ${APP_NAME} browser tab. Choose another sign-in method, or use your own browser.`;

/** Source text, not a function: the bundler can add helpers that a page does not have. */
export const PASSKEYS_SCRIPT = `(() => {
  if (typeof PublicKeyCredential !== "function") return;
  const container = CredentialsContainer.prototype;
  for (const name of ["create", "get"]) {
    const native = container[name];
    const replacement = {
      async [name](options) {
        if (!options?.publicKey || options.mediation === "conditional") {
          return native.call(this, options);
        }
        // Headless Chromium has no prompt and can leave a request pending for hours. A page can't tell
        // whether a security key is plugged into the host, hence a deadline and not a refusal.
        const deadline = new AbortController();
        const timer = setTimeout(() => {
          const message = ${JSON.stringify(NO_ANSWER)};
          console.warn(message);
          deadline.abort(new DOMException(message, "NotAllowedError"));
        }, 30_000);
        try {
          const signal = AbortSignal.any(
            options.signal !== undefined ? [options.signal, deadline.signal] : [deadline.signal],
          );
          // A copy would drop inherited and non-enumerable options, which Chromium reads.
          const bounded = new Proxy(
            {},
            {
              get: (_, key) => (key === "signal" ? signal : options[key]),
            },
          );
          return await native.call(this, bounded);
        } finally {
          clearTimeout(timer);
        }
      },
    };
    container[name] = replacement[name];
  }
})();`;
