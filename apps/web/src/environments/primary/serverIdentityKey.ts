const STORAGE_KEY = "t3code:primary-server-identity-key:v1";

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

export function writePrimaryServerIdentityKey(key: string | null): void {
  if (key === null) window.localStorage.removeItem(STORAGE_KEY);
  else window.localStorage.setItem(STORAGE_KEY, key);
}
