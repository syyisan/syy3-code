export const WITHHELD = "[withheld]";
const WEBHOOK_URL_TOKEN =
  /(\/(?:v1\\*\/hooks\\*\/[0-9a-f]{16}|api\\*\/hooks)\\*\/[^/\s"'\\]+\\*\/)(?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+/g;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Tool output can contain JSON-escaped slashes and percent-encoded token bytes.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);

// New URLs use 32 random bytes encoded as unpadded base64url.
export const hasWebhookTokenShape = (text: string) =>
  /(?:[A-Za-z0-9_-]|%[\da-fA-F]{2}){43}/.test(text);

const SPLIT_WINDOW = 1_024;

/** Whether the end of one text and the start of the other join into a webhook URL's token. */
export const joinsWebhookUrlToken = (left: string, right: string) => {
  const tail = left.slice(-SPLIT_WINDOW);
  return [...(tail + right.slice(0, SPLIT_WINDOW)).matchAll(WEBHOOK_URL_TOKEN)].some(
    (match) => match.index < tail.length && match.index + match[0].length > tail.length,
  );
};
