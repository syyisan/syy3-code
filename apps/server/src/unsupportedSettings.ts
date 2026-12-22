import type { UnsupportedSettingsCopy } from "@t3tools/contracts";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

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
 * The parts of `stored` this server ignores, nested as stored; a list's entries are keyed by index,
 * so the others, which can hold secrets, stay out. A value missing from `kept` is ignored only when
 * no other value in its place changes what `read` returns (undefined for a rejected file).
 */
export function droppedSettings(
  stored: unknown,
  kept: unknown,
  {
    read,
    isReplaced,
  }: {
    readonly read: (file: unknown) => string | undefined;
    /** Whether another key of the container stands for this one's value, given what is kept of it. */
    readonly isReplaced: (
      container: Record<string, unknown>,
      key: string,
      keptContainer: unknown,
    ) => boolean;
  },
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
      if (value === keptValue || isReplaced(container, key, keptContainer)) return [];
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

// Loading the settings and saving them can copy at the same time; the second then finds the first's.
// Listing waits, too: part of a copy names no settings, and nothing lists it again later.
const copying = Semaphore.makeUnsafe(1);

/** Where this process last found or put each content, so that it is not read or written again. */
const copies = new Map<string, string>();

const COPY_READ_RETRY = { times: 2, schedule: Schedule.spaced("50 millis") };

/** Creates a file nobody has yet. False when the name is taken. */
const createCopy = Effect.fnUntraced(function* (file: string, contents: string) {
  const fs = yield* FileSystem.FileSystem;
  let created = false;
  return yield* Effect.gen(function* () {
    const handle = yield* fs.open(file, { flag: "wx", mode: 0o600 });
    created = true;
    yield* handle.writeAll(new TextEncoder().encode(contents));
    yield* handle.sync;
    return true;
  }).pipe(
    Effect.scoped,
    // Part of a copy is of no use, and is removed once closed, as Windows requires.
    Effect.onExit((exit) =>
      created && Exit.isFailure(exit) ? fs.remove(file).pipe(Effect.ignore) : Effect.void,
    ),
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.succeed(false),
    ),
  );
});

/**
 * Copies `dropped` beside settings.json, unless an earlier copy already holds the same. The copy
 * can hold credentials: it is owner-only, and it stays in the data folder even when settings.json
 * links to a file elsewhere, such as a dotfiles repository. An earlier copy that cannot be read
 * counts as missing, so it never keeps the settings from being saved.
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
  const known = `${directory}\n${contents}`;
  const earlier = copies.get(known);
  // The user may delete a copy, and the same settings can come back after that.
  if (earlier !== undefined && (yield* fs.exists(earlier).pipe(Effect.orElseSucceed(() => true)))) {
    return;
  }
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  const found = yield* Effect.forEach(
    names.filter((name) => COPY_NAME.test(name)).map((name) => path.join(directory, name)),
    (file) =>
      fs.readFileString(file).pipe(
        Effect.retry({ ...COPY_READ_RETRY, while: ({ reason }) => reason._tag !== "NotFound" }),
        Effect.map((text) => (text === contents ? file : undefined)),
        Effect.orElseSucceed(() => undefined),
      ),
    { concurrency: 8 },
  );
  const same = found.find((file) => file !== undefined);
  if (same !== undefined) {
    copies.set(known, same);
    return;
  }
  const time = DateTime.formatIso(yield* DateTime.now).replaceAll(/[^0-9TZ]/g, "-");
  let copy = path.join(directory, `settings.unsupported-${time}.json`);
  for (let next = 2; !(yield* createCopy(copy, contents)); next += 1) {
    copy = path.join(directory, `settings.unsupported-${time}-${next}.json`);
  }
  copies.set(known, copy);
  // Names only: the values can be secrets.
  yield* Effect.logWarning("copied settings this version does not support", {
    path: copy,
    settings: Object.keys(dropped),
  });
}, copying.withPermits(1));

/**
 * The copies still on disk, each with the names of the settings in it and never a value. One that
 * cannot be read, or holds no settings, has nothing to tell.
 */
export const listUnsupportedSettings = Effect.fn("unsupportedSettings.list")(function* (
  settingsPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(settingsPath);
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  const listed = yield* Effect.forEach(
    names.filter((name) => COPY_NAME.test(name)).toSorted(),
    (name) => {
      const copy = path.join(directory, name);
      return fs.readFileString(copy).pipe(
        Effect.option,
        Effect.map((text): UnsupportedSettingsCopy => ({
          path: copy,
          settings: Object.keys(Option.getOrElse(Option.flatMap(text, decodeCopy), () => ({}))),
        })),
      );
    },
  );
  return listed.filter(({ settings }) => settings.length > 0);
}, copying.withPermits(1));
