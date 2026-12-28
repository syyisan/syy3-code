/**
 * An ID that XML, HTML, CSS and a URL all read the same way. Ordinary IDs stay as they are, and
 * different IDs never become the same one.
 */
export function safeId(id: string) {
  if (/^[a-z][\w-]*$/i.test(id) && !/^t3-id-/i.test(id)) return id;
  return `t3-id-${id.replace(/[^a-z\d]/gi, (char) => `_${char.charCodeAt(0).toString(16)}_`)}`;
}

/** The safe ID that a `#…` reference names. */
export function referenceId(href: string) {
  const fragment = href.trim().slice(1);
  try {
    return safeId(decodeURIComponent(fragment));
  } catch {
    return safeId(fragment);
  }
}
