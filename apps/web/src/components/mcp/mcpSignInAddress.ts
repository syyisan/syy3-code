import { isWebUrl } from "@t3tools/shared/url";

/** What a sign-in page's URL says about the sign-in, to show before it opens. */
export interface McpSignInPage {
  /** Where the page is, without the parts that belong to this one sign-in. */
  readonly address: string;
  /** The local address the browser goes to after approving, when the page's URL names one. */
  readonly returnsTo: string | null;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const withoutQuery = (url: URL) => `${url.origin}${url.pathname}`;

const parseWebUrl = (text: string) => (isWebUrl(text) ? new URL(text) : null);

/**
 * Null for anything but an http(s) page, which is never opened. Nor is one that carries a user name
 * or a password: that part can pass for the site it opens.
 */
export function mcpSignInPage(authorizationUrl: string): McpSignInPage | null {
  const url = parseWebUrl(authorizationUrl);
  if (url === null || url.username !== "" || url.password !== "") return null;
  const redirect = parseWebUrl(url.searchParams.get("redirect_uri") ?? "");
  return {
    address: withoutQuery(url),
    // A hosted one may send the browser on, so only a local one is where it surely ends up.
    returnsTo:
      redirect !== null && LOOPBACK_HOSTS.has(redirect.hostname) ? withoutQuery(redirect) : null,
  };
}

export type PastedAddressProblem =
  | "not-address"
  | "sign-in-page"
  | "other-address"
  | "other-attempt"
  | "incomplete"
  | "declined";

/** The pasted address to send, or what is wrong with it as far as the sign-in page's URL tells. */
export function readPastedAddress(
  authorizationUrl: string,
  pasted: string,
):
  | { readonly address: string; readonly problem?: undefined }
  | { readonly problem: PastedAddressProblem } {
  const text = pasted.trim();
  // Browsers can hide `http://`, and copy the address without it.
  const address = /^https?:\/\//i.test(text) ? text : `http://${text}`;
  const url = parseWebUrl(address);
  if (url === null || /\s/.test(text)) return { problem: "not-address" };
  const page = mcpSignInPage(authorizationUrl);
  if (page === null || page.returnsTo === null) return { address };
  const signIn = new URL(authorizationUrl);
  if (withoutQuery(url) !== page.returnsTo) {
    return { problem: url.origin === signIn.origin ? "sign-in-page" : "other-address" };
  }
  const state = signIn.searchParams.get("state");
  const returned = url.searchParams.get("state");
  if (state !== null && returned !== state) {
    return { problem: returned === null ? "incomplete" : "other-attempt" };
  }
  if (url.searchParams.get("error") === "access_denied") return { problem: "declined" };
  return url.searchParams.has("code") || url.searchParams.has("error")
    ? { address }
    : { problem: "incomplete" };
}
