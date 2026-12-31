/**
 * The picker preload runs in its own JavaScript world; PageWorld.ts holds what must run in the page's.
 * Guests are transparent by default, and a recording shows whatever a page leaves unpainted as black.
 */
export const PREVIEW_WEBVIEW_PREFERENCES =
  "contextIsolation=true,sandbox=true,nodeIntegration=false,transparent=false";
