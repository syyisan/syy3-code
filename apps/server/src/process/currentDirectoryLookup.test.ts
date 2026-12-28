import { afterEach, beforeEach, expect, it, vi } from "@effect/vitest";

const NAME = "NoDefaultCurrentDirectoryInExePath";

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllEnvs());

it("the Claude Agent SDK's import does not reach commands the user wrote", async () => {
  vi.stubEnv(NAME, undefined);
  const lookup = await import("./currentDirectoryLookup.ts");
  const { loadClaudeAgentSdk } = await import("../provider/providerSdkImports.ts");
  const { shouldExcludeTerminalEnvKey } = await import("../terminal/Manager.ts");
  expect(shouldExcludeTerminalEnvKey(NAME)).toBe(false);

  await loadClaudeAgentSdk();

  expect(process.env[NAME]).toBe("1");
  expect(shouldExcludeTerminalEnvKey(NAME)).toBe(true);
  expect(shouldExcludeTerminalEnvKey(NAME.toUpperCase())).toBe(true);
  expect(lookup.unsetImportedCurrentDirectoryLookup({ [NAME]: "1", PATH: "x" })).toEqual({
    [NAME]: undefined,
  });
});

it("a value the user set stays, whatever an import does", async () => {
  vi.stubEnv(NAME, "mine");
  const lookup = await import("./currentDirectoryLookup.ts");
  await lookup.notingCurrentDirectoryLookup(async () => {
    process.env[NAME] = "1";
  });
  expect(lookup.isImportedCurrentDirectoryLookup(NAME)).toBe(false);
  expect(lookup.unsetImportedCurrentDirectoryLookup({ [NAME]: "mine" })).toEqual({});
});
