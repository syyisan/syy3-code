/**
 * Keys written into an MCP server's command, arguments or URL. Settings keep those readable and
 * send them to clients, so a server read from an agent's config carries `${NAME}` references in
 * their place. What counts is a guess from names and shapes: it errs towards leaving text behind.
 */

/** What syy3code itself fills in; see `mcpEnvironmentReferences.ts`. */
export const REFERENCE = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}$/;
// Only a reference alone, or after an auth scheme: a default (`${TOKEN:-sk-…}`) or other text
// beside it can hold the key itself.
const PLAIN_REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/i;
const isPlainReference = (value: string) => PLAIN_REFERENCE.test(value.trim());

/** Text longer than this is left behind whole rather than searched. */
const MAX_SEARCHED_CHARS = 8_192;

const KEY_WORDS = new Set([
  "auth",
  "authorization",
  "bearer",
  "cookie",
  "credential",
  "credentials",
  "key",
  "pass",
  "passphrase",
  "passwd",
  "password",
  "pat",
  "pwd",
  "secret",
  "sig",
  "signature",
  "token",
]);
const KEY_ENDING = /(?:key|password|passwd|secret|token)$/;

/** Whether a flag, variable, header or query parameter names a key: `--api-key`, `exaApiKey`. */
function namesKey(name: string): boolean {
  const last = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "")
    .at(-1);
  // By its last word, so `--token-file` and `--access-key-id` name something beside the key.
  return last !== undefined && (KEY_WORDS.has(last) || KEY_ENDING.test(last));
}

const KNOWN_KEY =
  /^(?:(?:sk|pk|rk|npm|hf|ntn|secret|figd|whsec|shpat|r8|tvly|fc|pplx|gsk|xai|lin_api|dop_v1)[-_](?=[^\d]*\d)|gh[pousr]_|github_pat_|glpat-|xox[a-z]-|xapp-|AKIA|ASIA|AIza|ya29\.|eyJ)[A-Za-z0-9_.+=~-]{8,}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const LONG_RUN = /[A-Za-z0-9]{16,}/g;

/** Whether one word looks like a key: a known prefix, a UUID, or a long mix of letters and digits. */
function looksLikeKey(word: string): boolean {
  if (KNOWN_KEY.test(word) || UUID.test(word)) return true;
  return (word.match(LONG_RUN) ?? []).some(
    (run) => /[A-Za-z]/.test(run) && (run.match(/\d/g)?.length ?? 0) >= 2,
  );
}

/** How often neighbours in `text` differ in kind (upper case, lower case, digit): often in a key. */
function kindChanges(text: string): number {
  const kinds = [...text].map((char) =>
    /[A-Z]/.test(char) ? "upper" : /[a-z]/.test(char) ? "lower" : /\d/.test(char) ? "digit" : null,
  );
  return kinds.filter((kind, index) => {
    const previous = kinds[index - 1];
    return kind !== null && previous !== null && previous !== undefined && kind !== previous;
  }).length;
}

/** Text that isn't a file path or a name for all its letters, so it may hold `+` and `/`. */
const looksLikeBase64 = (text: string) =>
  /^[A-Za-z0-9+/]{14,}={1,2}$/.test(text) ||
  (/^[A-Za-z0-9+/_-]{16,}$/.test(text) && /\d/.test(text) && kindChanges(text) >= text.length / 3);

/** What an address names by an ID, so the UUID after it is no key: `/workspaces/<uuid>`. */
const NAMED_BY_ID =
  /^(?:accounts?|apps?|databases?|environments?|orgs?|organi[sz]ations?|projects?|servers?|sites?|spaces?|teams?|tenants?|workspaces?)$/i;

const variablePart = (text: string) =>
  text
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);

/** A query parameter's name as the server reads it: `api%5Fkey` is `api_key`. */
function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** Replaces keys in one server's text, collecting the variables that stand in for them. */
export function keyReplacer(serverName: string) {
  const variables: Array<string> = [];
  const prefix = variablePart(serverName).replace(/^[^A-Z]+/, "") || "MCP";

  const stand = (label: string) => {
    const base = `${prefix}_${variablePart(label) || "KEY"}`;
    let name = base;
    for (let suffix = 2; variables.includes(name); suffix += 1) name = `${base}_${suffix}`;
    variables.push(name);
    return `\${${name}}`;
  };
  const replaceValue = (value: string, label: string) =>
    value.trim() === "" || isPlainReference(value) || /^(?:true|false)$/i.test(value)
      ? value
      : stand(label);

  const words = (text: string) =>
    text
      .split(/(\$\{[^}]*\})/)
      .map((part, index) => {
        if (index % 2 === 1) {
          const [name = "", fallback = ""] = part.slice(2, -1).split(/:-(.*)/s);
          return fallback !== "" && (namesKey(name) || looksLikeKey(fallback)) ? stand(name) : part;
        }
        return part
          .replace(/(?<![\w@.:/+-])[A-Za-z0-9+/_-]{14,}={0,2}(?![\w/+])/g, (word) =>
            looksLikeBase64(word) ? stand("key") : word,
          )
          .replace(/(sha256:)?([A-Za-z0-9_.+=~-]+)/g, (word, digest?: string) =>
            digest === undefined && looksLikeKey(word) ? stand("key") : word,
          );
      })
      .join("");

  // A key in a path can be too short to tell from a word elsewhere.
  const path = (text: string) =>
    text
      .split("/")
      .map((segment, index, segments) => {
        const before = segments[index - 1] ?? "";
        if (UUID.test(segment) && NAMED_BY_ID.test(before)) return segment;
        const isKey =
          (namesKey(before) && /^(?=.*\d)[\w.~-]{6,}$/.test(segment)) ||
          (segment.match(/[A-Za-z0-9]{8,}/g) ?? []).some(
            (run) => (run.match(/\d/g)?.length ?? 0) >= 2 && kindChanges(run) >= 3,
          );
        return isKey ? stand("key") : words(segment);
      })
      .join("/");

  const url = (text: string): string => {
    const [, scheme = "", userinfo, rest = ""] =
      /^([a-z][a-z0-9+.-]*:\/\/)(?:([^/?#]*)@)?(.*)$/is.exec(text) ?? [];
    if (scheme === "") return words(text);
    const [user = "", password] = (userinfo ?? "").split(/:(.*)/s);
    const credentials =
      userinfo === undefined
        ? ""
        : password === undefined
          ? `${replaceValue(user, "key")}@`
          : `${words(user)}:${replaceValue(password, "password")}@`;
    const [, host = "", pathname = "", query = ""] = /^([^/?#]*)([^?#]*)(.*)$/s.exec(rest) ?? [];
    return (
      scheme +
      credentials +
      host +
      path(pathname) +
      query
        .split(/([?#&;])/)
        .map((part) => {
          const [name = "", value] = part.split(/=(.*)/s);
          return value === undefined
            ? words(part)
            : `${name}=${namesKey(decoded(name)) ? replaceValue(value, name) : words(value)}`;
        })
        .join("")
    );
  };

  /** Free text: a command, or an argument whose flag says nothing about it. */
  const inline = (text: string): string => {
    if (text.length > MAX_SEARCHED_CHARS) return stand("argument");
    return text
      .split(/([a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+)/i)
      .map((part, index) => {
        if (index % 2 === 1) return url(part);
        const named = part
          // `NAME=value`, `Name: value`, `"name": "value"`
          .replace(
            /(?<![\w.-])([\w.-]+)(["']?\s*[:=]\s*)((?:Bearer|Basic|Token)\s+)?("[^"]*"|'[^']*'|[^\s"',;&]+)/gi,
            (match, name: string, separator: string, scheme = "", value: string) =>
              namesKey(name) ? name + separator + scheme + quoted(value, name) : match,
          )
          // `--name value` inside one argument, as `sh -c` takes
          .replace(
            /(?<![\w-])(--?[\w-]+)(\s+)(?!-)("[^"]*"|'[^']*'|\S+)/g,
            (match, name: string, space: string, value: string) =>
              namesKey(name) ? name + space + quoted(value, name) : match,
          );
        return words(named);
      })
      .join("");
  };
  const quoted = (value: string, label: string) => {
    const quote = /^(["']).*\1$/s.exec(value)?.[1] ?? "";
    const text = quote === "" ? value : value.slice(1, -1);
    return quote + replaceValue(text, label) + quote;
  };

  const args = (list: ReadonlyArray<string>) =>
    list.map((arg, index) => {
      if (arg.length > MAX_SEARCHED_CHARS) return stand("argument");
      const flag = /^--?[\w-]+$/.exec(list[index - 1] ?? "")?.[0];
      if (flag !== undefined && !arg.startsWith("-")) {
        if (/^(?:-H|--headers?)$/.test(flag)) {
          const [, name = "", separator = "", value = ""] = /^([^:]+)(:\s*)(.+)$/s.exec(arg) ?? [];
          if (name !== "") return name + separator + replaceValue(value, name);
        }
        if (namesKey(flag)) return replaceValue(arg, flag);
      }
      // The whole rest of the argument is the value, spaces included.
      const [, name = "", separator = "", value = ""] =
        /^([\w.-]+)(\s*[:=]\s*)(.+)$/s.exec(arg) ?? [];
      return namesKey(name) ? name + separator + replaceValue(value, name) : inline(arg);
    });

  return { variables, inline, url, args };
}

/**
 * The `${…}` text in `values` that only one of the agent and syy3code fills in. A default is cut,
 * since it can hold a key.
 */
export function referencesReadDifferently(
  values: ReadonlyArray<string>,
  agentFills: (reference: string) => boolean,
): ReadonlyArray<string> {
  const found = new Set<string>();
  for (const value of values) {
    for (const [reference] of value.matchAll(/\$\{[^{}]*\}/g)) {
      if (agentFills(reference) === REFERENCE.test(reference)) continue;
      const shown = reference.replace(/:-.*\}$/s, ":-…}");
      found.add(/^\$\{[\w:/. …-]{1,64}\}$/.test(shown) && !looksLikeKey(shown) ? shown : "${…}");
    }
  }
  return [...found];
}

export { isPlainReference };
