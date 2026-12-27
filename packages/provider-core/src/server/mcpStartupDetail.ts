const MAX_DETAIL_LENGTH = 300;
const HIDDEN = "…";

/**
 * What an agent said about a server that didn't start, fit to show: on one line, cut short, and
 * without `secrets`. An address keeps only its host, since a key can sit anywhere after it.
 */
export function mcpStartupDetail(
  message: string,
  secrets: ReadonlyArray<string> = [],
): string | undefined {
  // A value inside a longer one goes after it. Shorter ones, such as "1", would only garble.
  const values = [...new Set(secrets.flatMap((value) => [value, encodeURIComponent(value)]))]
    .filter((value) => value.length >= 4)
    .toSorted((left, right) => right.length - left.length);
  let text = message;
  for (const value of values) text = text.replaceAll(value, HIDDEN);
  text = text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@"'<>]*@)?([^\s/?#"'<>()]*)[^\s"'<>()]*/gi, "$1$2")
    .replace(/\b(bearer|basic)\s+[^\s"',;]+/gi, `$1 ${HIDDEN}`)
    .replace(
      /\b([\w-]*(?:token|secret|password|api[_-]?key|authorization))(["']?\s*[=:]\s*["']?)(?!bearer\b|basic\b)[^\s"',;&]+/gi,
      `$1$2${HIDDEN}`,
    )
    // Control characters could redraw a terminal or reorder the line.
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim();
  if (text === "") return undefined;
  const characters = [...text];
  return characters.length <= MAX_DETAIL_LENGTH
    ? text
    : `${characters.slice(0, MAX_DETAIL_LENGTH - 1).join("")}…`;
}
