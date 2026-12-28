import type { SettingSource } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";

import { settingsPathLeadsToForeignShare } from "../workspace/foreignShareLinks.ts";

type ClaudeProjectSettingsFile = "settings.json" | "settings.local.json";

/** Whether this settings file of `folder` is a link onto another share, which must not be opened. */
export const claudeProjectSettingsWithheld = (folder: string, name: ClaudeProjectSettingsFile) =>
  settingsPathLeadsToForeignShare(folder, ".claude", name);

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
