import type * as Path from "effect/Path";

/** Windows keeps the `//host/share` a path starts with as its root; POSIX folds it into `/`. */
export const withShareNames = (path: Path.Path): Path.Path => {
  const keep = (named: string | undefined, result: string) =>
    named?.startsWith("//") ? `/${result}` : result;
  return {
    ...path,
    parse: (target) => {
      const parsed = path.parse(target);
      return { ...parsed, root: /^\/\/[^/]+\/[^/]+/.exec(target)?.[0] ?? parsed.root };
    },
    join: (...segments) => keep(segments[0], path.join(...segments)),
    resolve: (...segments) =>
      keep(
        segments.findLast((segment) => path.isAbsolute(segment)),
        path.resolve(...segments),
      ),
  };
};
