/** `HEAD`, or a full ref name with nothing after it that would make Git look an object up. */
const FULL_REF = /^(?:HEAD|refs\/(?:heads|remotes|tags)\/[^\s~^:?*[\\@{}]+)$/;
const UPSTREAM = /^[^\s~^:?*[\\@{}-][^\s~^:?*[\\@{}]*@\{upstream\}$/;
// A missing ref of this form is read as `git describe` output, which looks objects up.
const DESCRIBED = /-g[0-9a-f]+(?:@|$)/i;
const isRefName = (name: string) =>
  (FULL_REF.test(name) || UPSTREAM.test(name)) && !name.includes("..") && !DESCRIBED.test(name);

const REV_PARSE_LAYOUT = new Set([
  "--absolute-git-dir",
  "--git-common-dir",
  "--path-format=absolute",
  "--show-prefix",
  "--show-toplevel",
]);
const REV_PARSE_REF = new Set(["--quiet", "--symbolic-full-name", "--verify"]);

const isLayoutRead = (args: ReadonlyArray<string>) => {
  for (let index = 0; index < args.length; index++) {
    // Its value is a file name, whatever it looks like.
    if (args[index] === "--git-path" && index + 1 < args.length) index++;
    else if (!REV_PARSE_LAYOUT.has(args[index]!)) return false;
  }
  return args.length > 0;
};

const isRefRead = (args: ReadonlyArray<string>) => {
  const names = args.filter((arg) => !REV_PARSE_REF.has(arg));
  return names.length > 0 && names.every(isRefName);
};

const CONFIG_OUTPUT = new Set(["--includes", "--null", "--show-scope", "-z"]);

const isConfigRead = (args: ReadonlyArray<string>) => {
  const [action, ...operands] = args.filter((arg) => !CONFIG_OUTPUT.has(arg));
  if (action === "--list") return operands.length === 0;
  return (
    (action === "--get" || action === "--get-regexp") &&
    operands.length === 1 &&
    !operands[0]!.startsWith("-")
  );
};

const isRemoteRead = (args: ReadonlyArray<string>) => {
  if (args.length === 0) return true;
  const [action, ...rest] = args;
  const operands = rest[0] === "--push" ? rest.slice(1) : rest;
  return action === "get-url" && operands.length === 2 && operands[0] === "--";
};

/**
 * Whether Git starts no other program for this command, so no hook either. Only checked forms are
 * here (see the test). Reading only is not enough: an index read can start `core.fsmonitor` or a
 * filter, and an object lookup (`show-ref`) a fetch in a partial clone, with its hooks.
 */
export function startsNoHooks(args: ReadonlyArray<string>): boolean {
  const [command, ...rest] = args[0] === "--git-dir" ? args.slice(2) : args;
  switch (command) {
    case "config":
      return isConfigRead(rest);
    case "remote":
      return isRemoteRead(rest);
    case "rev-parse":
      return isLayoutRead(rest) || isRefRead(rest);
    case "symbolic-ref":
      return rest.join(" ") === "--quiet HEAD";
    case "version":
      return rest.length === 0;
    default:
      return false;
  }
}
