import type { UnsupportedSettingsCopy } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const COPY_NAME = /^settings\.unsupported-.+\.json$/;

const CopyJson = fromJsonStringPretty(Schema.Record(Schema.String, Schema.Unknown));
const encodeCopy = Schema.encodeEffect(CopyJson);
const decodeCopy = Schema.decodeUnknownOption(CopyJson);

const isContainer = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const REMOVED = Symbol("removed");

function replacedAt(value: unknown, path: ReadonlyArray<string>, next: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return next;
  if (!isContainer(value)) return value;
  const entries = Object.entries(value).flatMap(([name, child]) => {
    const replaced = name === key ? replacedAt(child, rest, next) : child;
    return replaced === REMOVED ? [] : [[name, replaced] as const];
  });
  return Array.isArray(value) ? entries.map(([, child]) => child) : Object.fromEntries(entries);
}

/**
 * The parts of `stored` this server ignores, nested as they were stored; a list's entries are keyed
 * by their index, so its other entries, which can hold secrets, stay out. `read` returns what the
 * server makes of a file, or undefined when it rejects it. A value `kept` does not show is ignored
 * only when no other value in its place would change that: older shapes and nulls are read, too.
 */
export function droppedSettings(
  stored: unknown,
  kept: unknown,
  read: (file: unknown) => string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const before = read(stored);
  const isRead = (path: ReadonlyArray<string>) =>
    [REMOVED, true, false].some((probe) => read(replacedAt(stored, path, probe)) !== before);
  const droppedIn = (
    container: Record<string, unknown>,
    keptContainer: unknown,
    path: ReadonlyArray<string>,
  ): Readonly<Record<string, unknown>> | undefined => {
    const dropped = Object.entries(container).flatMap(([key, value]) => {
      const at = [...path, key];
      const keptValue =
        isContainer(keptContainer) && Object.hasOwn(keptContainer, key)
          ? keptContainer[key]
          : undefined;
      if (value === keptValue) return [];
      if (!(isContainer(value) && isContainer(keptValue)) && !isRead(at)) {
        return [[key, value] as const];
      }
      const lost = isContainer(value) ? droppedIn(value, keptValue, at) : undefined;
      return lost === undefined ? [] : [[key, lost] as const];
    });
    return dropped.length === 0 ? undefined : Object.fromEntries(dropped);
  };
  return isContainer(stored) ? droppedIn(stored, kept, []) : undefined;
}

/**
 * Copies `dropped` beside settings.json, unless an earlier copy already holds the same. The copy
 * can hold credentials: it is owner-only, and it stays in the data folder even when settings.json
 * links to a file elsewhere, such as a dotfiles repository.
 */
export const copyUnsupportedSettings = Effect.fn("unsupportedSettings.copy")(function* (
  settingsPath: string,
  dropped: Readonly<Record<string, unknown>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(settingsPath);
  // Parsed JSON always encodes, and a schema error would quote the value.
  const contents = `${yield* encodeCopy(dropped).pipe(Effect.orDie)}\n`;
  const names = new Set(yield* fs.readDirectory(directory));
  for (const name of names) {
    if (!COPY_NAME.test(name)) continue;
    const existing = yield* fs.readFileString(path.join(directory, name)).pipe(Effect.option);
    if (Option.isSome(existing) && existing.value === contents) return;
  }
  const time = DateTime.formatIso(yield* DateTime.now).replaceAll(/[^0-9TZ]/g, "-");
  let name = `settings.unsupported-${time}.json`;
  for (let next = 2; names.has(name); next += 1) name = `settings.unsupported-${time}-${next}.json`;
  const copy = path.join(directory, name);
  yield* writeFileStringAtomically({ filePath: copy, contents });
  // Names only: the values can be secrets.
  yield* Effect.logWarning("copied settings this version does not support", {
    path: copy,
    settings: Object.keys(dropped),
  });
});

/** The copies still on disk, each with the names of the settings in it and never a value. */
export const listUnsupportedSettings = Effect.fn("unsupportedSettings.list")(function* (
  settingsPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(settingsPath);
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  return yield* Effect.forEach(names.filter((name) => COPY_NAME.test(name)).toSorted(), (name) => {
    const copy = path.join(directory, name);
    return fs.readFileString(copy).pipe(
      Effect.option,
      Effect.map((text): UnsupportedSettingsCopy => ({
        path: copy,
        settings: Object.keys(
          text.pipe(
            Option.flatMap(decodeCopy),
            Option.getOrElse(() => ({})),
          ),
        ),
      })),
    );
  });
});
