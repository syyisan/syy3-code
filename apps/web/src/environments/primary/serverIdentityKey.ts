const STORAGE_KEY = "t3code:primary-server-identity-key:v1";
const PROBE_STORAGE_KEY = `${STORAGE_KEY}:probe`;

/**
 * The E2EE identity key of the server that serves this page, from the pairing link this browser
 * opened. It is public. Storage belongs to the page's origin, so it names that one server.
 */
export function readPrimaryServerIdentityKey(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Throws when this browser cannot keep `key`, without touching the saved one. */
export function assertCanKeepPrimaryServerIdentityKey(key: string): void {
  window.localStorage.setItem(PROBE_STORAGE_KEY, key);
  window.localStorage.removeItem(PROBE_STORAGE_KEY);
}

export function writePrimaryServerIdentityKey(key: string | null): void {
  if (key === null) window.localStorage.removeItem(STORAGE_KEY);
  else window.localStorage.setItem(STORAGE_KEY, key);
}
