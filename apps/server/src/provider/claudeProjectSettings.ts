import type { SettingSource } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings } from "@t3tools/contracts";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";

import { claudeLaunchArgParseOptions } from "./Drivers/ClaudeSkills.ts";
import { settingsPathLeadsToForeignShare } from "../workspace/foreignShareLinks.ts";

type ClaudeProjectSettingsFile = "settings.json" | "settings.local.json";

/** Whether this settings file of `folder` is a link onto another share, which must not be opened. */
export const claudeProjectSettingsWithheld = (folder: string, name: ClaudeProjectSettingsFile) =>
  settingsPathLeadsToForeignShare(folder, ".claude", name);

/**
 * The sources Claude runs with when the project's settings are withheld. A `--setting-sources`
 * launch argument can leave the user's out too, but never brings the project's back.
 */
export const claudeWithheldSettingSources = (
  settings: Pick<ClaudeSettings, "launchArgs"> | undefined,
): Array<SettingSource> => {
  const requested = parseCliArgs(settings?.launchArgs ?? "", claudeLaunchArgParseOptions).flags[
    "setting-sources"
  ];
  return typeof requested === "string" &&
    !requested.split(",").some((name) => name.trim() === "user")
    ? []
    : ["user"];
};

/**
 * The sources a thread's settings resolve from. The SDK's own user source is never a custom home,
 * so `readsHome` says whether that home's file counts.
 */
export const claudeThreadSettingSources = (input: {
  readonly settings: Pick<ClaudeSettings, "launchArgs">;
  readonly customHome: boolean;
  readonly withholdProjectConfig: boolean;
}): { readonly settingSources: Array<SettingSource>; readonly readsHome: boolean } => {
  const requested: Array<SettingSource> = input.withholdProjectConfig
    ? claudeWithheldSettingSources(input.settings)
    : ["user", "project", "local"];
  return {
    settingSources: requested.filter((source) => source !== "user" || !input.customHome),
    readsHome: input.customHome && requested.includes("user"),
  };
};

/**
 * The sources to hand the SDK's `resolveSettings`, which follows links itself. `withheld` says a
 * project file was left out, so a restriction it holds is unknown.
 */
export const claudeSettingSourcesFor = Effect.fn("claudeSettingSourcesFor")(function* (
  requested: ReadonlyArray<SettingSource>,
  cwd: string | null,
) {
  // Without a cwd the SDK reads the project files of the server's own.
  const folder = cwd ?? process.cwd();
  const settingSources: Array<SettingSource> = [];
  for (const source of requested) {
    const withheld =
      source !== "user" &&
      (yield* claudeProjectSettingsWithheld(
        folder,
        source === "project" ? "settings.json" : "settings.local.json",
      ));
    if (!withheld) settingSources.push(source);
  }
  return { settingSources, withheld: settingSources.length < requested.length };
});
