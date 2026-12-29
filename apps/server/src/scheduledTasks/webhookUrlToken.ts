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

export function hasSplitWebhookUrlToken(input: string, output: string, description: string) {
  const orders = [
    [input, output, description],
    [input, description, output],
    [output, input, description],
    [output, description, input],
    [description, input, output],
    [description, output, input],
  ] as const;
  return orders.some(([first, second, third]) => {
    const joined = first + second + third;
    const boundaries = [first.length, first.length + second.length];
    for (const match of joined.matchAll(WEBHOOK_URL_TOKEN)) {
      const end = match.index + match[0].length;
      const tokenStart = match.index + match[1]!.length;
      if (
        hasWebhookTokenShape(joined.slice(tokenStart, end)) &&
        boundaries.some(
          (boundary) =>
            match.index < boundary &&
            boundary < end &&
            !hasWebhookTokenShape(joined.slice(tokenStart, boundary)),
        )
      ) {
        return true;
      }
    }
    return false;
  });
}
