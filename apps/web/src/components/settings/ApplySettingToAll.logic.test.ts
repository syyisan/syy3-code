import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applySettingPatch,
  canApplySettingToAll,
  planApplySettingToAll,
} from "./ApplySettingToAll.logic";
import {
  planScopedSettingsPatch,
  narrowSettingsScope,
  resolveScopedSettingsTargets,
} from "./scopedSettings";
import { resolveSettingsScope } from "./settingsScope";

function environment(
  id: string,
  settings: Partial<ServerSettings> | null,
  lockedSettings: readonly string[] = [],
) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: { phase: settings === null ? ("offline" as const) : ("connected" as const) },
    serverConfig:
      settings === null
        ? null
        : {
            settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
            managedPolicy: { organization: "Example Corp", lockedSettings } as never,
          },
  };
}

function plan(
  environments: readonly ReturnType<typeof environment>[],
  keys: readonly (keyof ServerSettings)[],
  options: { denied?: string; field?: string } = {},
) {
  const scope = resolveSettingsScope({}, [], environments);
  const targets = resolveScopedSettingsTargets(
    scope,
    environments.filter((entry) => entry.serverConfig !== null),
  );
  const source = targets[0]!;
  const result = planApplySettingToAll({
    source,
    environments,
    targets,
    keys,
    field: options.field,
    canWrite: (id) => id !== options.denied,
    lacking: [],
  });
  const patch = applySettingPatch(source, keys, options.field);
  const writes = planScopedSettingsPatch(
    narrowSettingsScope(scope, result.writes),
    environments,
    patch,
  ).serverWrites;
  return {
    differs: result.differs,
    skipped: result.skipped.map(({ label, reason }) => [label, reason]),
    writes: writes.map((write): [string, ServerSettingsPatch] => [write.label, write.patch]),
  };
}

describe("applying one setting to every selected environment", () => {
  it("writes only where the value differs and says why each other environment is left alone", () => {
    expect(
      plan(
        [
          environment("source", { branchNamePrefix: "team/" }),
          environment("same", { branchNamePrefix: "team/" }),
          environment("other", { branchNamePrefix: "old/" }),
          environment("locked", {}, ["branchNamePrefix"]),
          environment("read-only", {}),
          environment("offline", null),
        ],
        ["branchNamePrefix"],
        { denied: "read-only" },
      ),
    ).toEqual({
      differs: true,
      writes: [["other", { branchNamePrefix: "team/" }]],
      skipped: [
        ["locked", "managed"],
        ["read-only", "permission"],
        ["offline", "offline"],
      ],
    });
  });

  it("has nothing to do while the connected environments agree", () => {
    const { differs } = plan(
      [environment("a", {}), environment("b", {}), environment("offline", null)],
      ["branchNamePrefix"],
    );
    expect(differs).toBe(false);
  });

  it("skips a server from before compaction modes only for the mode it cannot store", () => {
    const { idleCompaction: _mode, ...older } = DEFAULT_SERVER_SETTINGS;
    const old = {
      ...environment("old", {}),
      serverConfig: { settings: { ...older, compactIdleThreads: false }, managedPolicy: undefined },
    } as never;
    const keys = ["idleCompaction", "compactIdleThreads"] as const;
    expect(plan([environment("new", { idleCompaction: "off" }), old], keys)).toMatchObject({
      writes: [],
      skipped: [["old", "version"]],
    });
    expect(
      plan([environment("new", { idleCompaction: "beforeCacheExpires" }), old], keys),
    ).toMatchObject({ writes: [["old", { compactIdleThreads: true }]], skipped: [] });
  });

  it("sends only the fields the row edits", () => {
    const style = DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle;
    const { writes } = plan(
      [
        environment("a", {
          sourceControlWritingStyle: { ...style, followChangeRequestTemplates: false },
        }),
        environment("b", {
          sourceControlWritingStyle: { ...style, mode: "custom", customInstructions: "Mine" },
        }),
      ],
      ["sourceControlWritingStyle"],
      { field: "followChangeRequestTemplates" },
    );
    expect(writes).toEqual([
      ["b", { sourceControlWritingStyle: { followChangeRequestTemplates: false } }],
    ]);
  });

  it("never offers paths, commands, secrets, machine limits or access settings", () => {
    const keys: (keyof ServerSettings)[] = [
      "worktreesDirectory",
      "addProjectBaseDirectory",
      "defaultProjectScripts",
      "autoUpdateProviders",
      "webhookNotifications",
      "providerInstances",
      "secretProviders",
      "mcpServers",
      "keepAwakeWhileAgentsWork",
      "fastWorktreeCheckout",
      "enableDeviceSupport",
      "worktreeCleanup",
      "guestSharingEnabled",
      "linkedEnvironmentsEnabled",
    ];
    expect(keys.filter((key) => canApplySettingToAll([key]))).toEqual([]);
    expect(canApplySettingToAll(["branchNamePrefix", "worktreesDirectory"])).toBe(false);
    expect(canApplySettingToAll([])).toBe(false);
  });
});
