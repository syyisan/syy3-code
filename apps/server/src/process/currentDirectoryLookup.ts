const VARIABLE = "NoDefaultCurrentDirectoryInExePath";

let setByImport = false;

/**
 * Runs an import that may set `NoDefaultCurrentDirectoryInExePath` for this whole process, as the
 * Claude Agent SDK does for its own launches. With it, `cmd.exe` no longer finds a script in the
 * current directory by its bare name, so commands the user wrote must not inherit it from there.
 */
export const notingCurrentDirectoryLookup = async <A>(load: () => Promise<A>): Promise<A> => {
  const before = process.env[VARIABLE];
  try {
    return await load();
  } finally {
    if (before === undefined && process.env[VARIABLE] !== undefined) setByImport = true;
  }
};

/** Whether `name` is that variable and an import set it. One the user set stays theirs. */
export const isImportedCurrentDirectoryLookup = (name: string) =>
  setByImport && name.toUpperCase() === VARIABLE.toUpperCase();

/** Spread over `env`, unsets the variable where an import set it. */
export const unsetImportedCurrentDirectoryLookup = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.keys(env)
      .filter(isImportedCurrentDirectoryLookup)
      .map((name) => [name, undefined]),
  );
