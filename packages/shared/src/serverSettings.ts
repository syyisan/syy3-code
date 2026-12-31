import type { ModelPreferences } from "@t3tools/contracts/settings";
import {
  codexMcpToolApprovalKey,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  globalIdleCompaction,
  type IdleCompactionMode,
  type InheritedSourceControlWritingStyle,
  isLocalProviderInstance,
  isProviderAvailable,
  isProviderCheckoutInvestigationCapable,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  textGeneratorForSelection,
  isProviderTextGenerationCapable,
  type McpServerConfig,
  type McpServerConfigWrite,
  type McpServerName,
  type McpServerProjectOverride,
  type McpServerProjectOverrideWrite,
  type ModelSelection,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  ProjectSettingsOverrides,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
  type SourceControlWritingStyleSettings,
  type TextGenerationFallback,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Predicate from "effect/Predicate";
import { deepMerge } from "./Struct.ts";
import { createModelSelection, readCustomModelEntries } from "./model.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

export function isModelSelectionProviderEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  return resolveTextGenerationSelectionEnabled(settings, null, selection.instanceId);
}

const TEXT_GENERATION_FALLBACK_DRIVERS = [
  "pi",
  "opencode",
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "muse",
  "antigravity",
].map((driver) => ProviderDriverKind.make(driver));

/** Configured instances come after every default instance, so they only win when no default qualifies. */
export function fallbackTextGenerationModelSelection(
  providerInstances: ServerSettings["providerInstances"],
  isEnabled: (instanceId: ProviderInstanceId, driver: ProviderDriverKind, model: string) => boolean,
  options?: {
    readonly includeConfiguredInstances?: boolean;
    readonly defaultModelSelection?: ModelSelection | null;
    readonly policy?: TextGenerationFallback;
    readonly inferenceServers?: ServerSettings["inferenceServers"];
  },
): ModelSelection | null {
  const policy = options?.policy ?? "any";
  if (policy === "none") return null;
  const isLocal = (instanceId: ProviderInstanceId) =>
    isLocalProviderInstance(providerInstances[instanceId], options?.inferenceServers);
  const threadDefault = options?.defaultModelSelection;
  // The thread default's custom model wins on its instance; the driver default still serves when that model is unusable.
  const selectionsFor = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    const instance = providerInstances[instanceId];
    if (instance && instance.driver !== driver) return [];
    const config = instance?.config as { customModels?: unknown } | undefined;
    const driverDefault = { instanceId, model: defaultTextGenerationModel(driver) };
    return threadDefault?.instanceId === instanceId &&
      readCustomModelEntries(config?.customModels).some(
        (entry) => entry.slug === threadDefault.model,
      )
      ? [threadDefault, driverDefault]
      : [driverDefault];
  };
  const allCandidates = [
    ...TEXT_GENERATION_FALLBACK_DRIVERS.map(
      (driver) => [defaultInstanceIdForDriver(driver), driver] as const,
    ),
    ...(options?.includeConfiguredInstances === false
      ? []
      : Object.entries(providerInstances).flatMap(([instanceId, instance]) =>
          TEXT_GENERATION_FALLBACK_DRIVERS.includes(instance.driver)
            ? [[ProviderInstanceId.make(instanceId), instance.driver] as const]
            : [],
        )),
  ];
  const localCandidates = allCandidates.filter(([instanceId]) => isLocal(instanceId));
  const candidates =
    policy === "local"
      ? localCandidates
      : [...localCandidates, ...allCandidates.filter(([instanceId]) => !isLocal(instanceId))];
  for (const [instanceId, driver] of candidates) {
    for (const selection of selectionsFor(instanceId, driver)) {
      if (isEnabled(instanceId, driver, selection.model)) return selection;
    }
  }
  return null;
}

// "default" asks the harness for its own choice, which may not be the local model.
const isConcreteLocalModel = (model: ServerProvider["models"][number]) =>
  model.isLegacy !== true && model.slug !== "default";

/** The first usable local-marked instance, with a model id the endpoint actually serves. */
export function localTextGenerationModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  isUsable: (provider: ServerProvider) => boolean,
): ModelSelection | null {
  for (const provider of providers) {
    if (provider.inference !== "local" || !isUsable(provider)) continue;
    const models = provider.models.filter(isConcreteLocalModel);
    const model = models.find((candidate) => candidate.isDefault === true) ?? models[0];
    if (model) return { instanceId: provider.instanceId, model: model.slug };
  }
  return null;
}

// Each driver names its reasoning control; ACP agents mark theirs with the reasoning role.
const REASONING_OPTION_IDS = new Set(["thinking", "effort", "reasoningEffort"]);

/** Background writing needs little reasoning: asks for "low" where the selected model offers it. */
export function withLowReasoningOption(
  selection: ModelSelection,
  provider: ServerProvider | undefined,
): ModelSelection {
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);
  const descriptor = model?.capabilities?.optionDescriptors?.find(
    (candidate) =>
      candidate.type === "select" &&
      (candidate.role === "reasoning" || REASONING_OPTION_IDS.has(candidate.id)) &&
      candidate.options.some((option) => option.id === "low"),
  );
  if (descriptor === undefined) return selection;
  return {
    ...selection,
    options: [
      ...(selection.options ?? []).filter((option) => option.id !== descriptor.id),
      { id: descriptor.id, value: "low" },
    ],
  };
}

const sameSelection = (left: ModelSelection | null | undefined, right: ModelSelection) =>
  left?.instanceId === right.instanceId && left.model === right.model;

/** True only for the shipped default that no setting, at machine or project scope, chose. */
export function isImplicitTextGenerationSelection(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  if (settings.textGenerationModelSelectionExplicit) return false;
  if (!sameSelection(selection, DEFAULT_SERVER_SETTINGS.textGenerationModelSelection)) return false;
  const chosen = [
    settings.sourceControlWriterModelSelection,
    settings.reviewGuideModelSelection,
    settings.speechPostProcessingModelSelection,
    settings.contentTranslationModelSelection,
    ...Object.values(settings.projectSettingsOverrides).flatMap((overrides) => [
      overrides?.textGenerationModelSelection,
      overrides?.sourceControlWriterModelSelection,
      overrides?.reviewGuideModelSelection,
    ]),
  ];
  return !chosen.some((candidate) => sameSelection(candidate, selection));
}

export function defaultTextGenerationModel(driver: ProviderDriverKind): string {
  return (
    DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_TEXT_GENERATION_MODEL
  );
}

/** A text generator, or a provider whose snapshot can generate text; no snapshots trusts settings. */
function isTextGenerationTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  if (providers === undefined || textGeneratorForSelection(settings, instanceId) !== undefined) {
    return true;
  }
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return (
    provider?.enabled === true &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider)
  );
}

export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.sourceControlWriterModelSelection;
  return selection &&
    resolveTextGenerationSelectionEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

function isReviewGuideTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  const provider = providers?.find((candidate) => candidate.instanceId === instanceId);
  return (
    isTextGenerationTargetUsable(settings, providers, instanceId) &&
    (provider === undefined || isProviderCheckoutInvestigationCapable(provider))
  );
}

export function resolveReviewGuideModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.reviewGuideModelSelection;
  // Text generators and non-investigating agents cannot investigate a checkout read-only.
  return selection &&
    textGeneratorForSelection(settings, selection.instanceId) === undefined &&
    resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId) &&
    isReviewGuideTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : resolveSourceControlWriterModelSelection(settings, providers, projectId);
}

/** Environment-wide text tasks that follow the text generation model unless their own usable model is set. */
function resolveOwnTextModelSelection(
  selection: ModelSelection | null,
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
): ModelSelection {
  return selection &&
    isModelSelectionProviderEnabled(settings, selection) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

export const resolveSpeechPostProcessingModelSelection = (
  settings: ServerSettings,
  providers?: ReadonlyArray<ServerProvider>,
): ModelSelection =>
  resolveOwnTextModelSelection(settings.speechPostProcessingModelSelection, settings, providers);

export const resolveContentTranslationModelSelection = (
  settings: ServerSettings,
  providers?: ReadonlyArray<ServerProvider>,
): ModelSelection =>
  resolveOwnTextModelSelection(settings.contentTranslationModelSelection, settings, providers);

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

function mergeSettingsEntries<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
): Record<string, Value> {
  const next = new Map(Object.entries(current));
  for (const [id, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(id);
    } else {
      next.set(id, config);
    }
  }
  return Object.fromEntries(next);
}

// Secret persistence keys tokens by trimmed, lowercased host, so merge on the same key.
const byHost = (tokens: unknown): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(Predicate.isObject(tokens) ? tokens : {}).map(([host, token]) => [
      host.trim().toLowerCase(),
      token,
    ]),
  );

const ACCOUNT_RULE_KEYS = ["owners", "repositories"] as const;

/**
 * The hosts a patch leaves behind. Clients that predate the logins chosen per owner and repository
 * read the settings without them and send every host back that way, or leave a host out once
 * nothing they know is set. Dropping a choice would read its repositories as another account, so
 * it goes only when a client names it: an empty map clears.
 */
const hostsKeepingAccountRules = (saved: unknown, patched: unknown) => {
  const savedHosts = byHost(saved);
  const hosts = byHost(patched);
  for (const [host, choice] of Object.entries(savedHosts)) {
    if (!Predicate.isObject(choice)) continue;
    const sent = Object.hasOwn(hosts, host) ? hosts[host] : { enabled: true };
    if (!Predicate.isObject(sent)) continue;
    const kept = ACCOUNT_RULE_KEYS.filter(
      (key) =>
        !Object.hasOwn(sent, key) &&
        Predicate.isObject(choice[key]) &&
        Object.keys(choice[key]).length > 0,
    );
    if (kept.length > 0) {
      hosts[host] = { ...sent, ...Object.fromEntries(kept.map((key) => [key, choice[key]])) };
    }
  }
  return Object.fromEntries(
    Object.entries(hosts).flatMap(([host, choice]) => {
      if (!Predicate.isObject(choice)) return [[host, choice]];
      const cleared = ACCOUNT_RULE_KEYS.filter(
        (key) => Predicate.isObject(choice[key]) && Object.keys(choice[key]).length === 0,
      );
      if (cleared.length === 0) return [[host, choice]];
      const rest = Object.fromEntries(
        Object.entries(choice).filter(([key]) => !cleared.some((name) => name === key)),
      );
      return Object.keys(rest).length === 1 && rest.enabled === true ? [] : [[host, rest]];
    }),
  );
};

function applySourceControlAccountEdit(
  sourceControlHosts: ServerSettings["sourceControlHosts"],
  { kind, host, change }: NonNullable<ServerSettingsPatch["setSourceControlAccount"]>,
): ServerSettings["sourceControlHosts"] {
  const key = host.trim().toLowerCase();
  const fields = Object.hasOwn(sourceControlHosts, kind) ? sourceControlHosts[kind] : undefined;
  const hosts = byHost(fields?.hosts);
  const saved = Object.hasOwn(hosts, key) ? hosts[key] : undefined;
  const next: Record<string, unknown> = {
    enabled: true,
    ...(Predicate.isObject(saved) ? saved : {}),
  };
  if (change.enabled !== undefined) next.enabled = change.enabled;
  if (change.account === null) delete next.account;
  else if (change.account !== undefined) next.account = change.account;
  if (change.rule !== undefined) {
    const { map, key: name, account } = change.rule;
    const prior = next[map];
    const { [name.trim().toLowerCase()]: _, ...rest } = Predicate.isObject(prior) ? prior : {};
    if (account !== null) next[map] = { ...rest, [name.trim().toLowerCase()]: account };
    else if (Object.keys(rest).length > 0) next[map] = rest;
    else delete next[map];
  }
  delete hosts[key];
  return {
    ...sourceControlHosts,
    [kind]: {
      ...fields,
      hosts:
        Object.keys(next).length === 1 && next.enabled === true ? hosts : { ...hosts, [key]: next },
    },
  };
}

/** A project's overrides as a client sends them. */
type ProjectSettingsOverridesWrite = NonNullable<
  NonNullable<ServerSettingsPatch["projectSettingsOverrides"]>[ProjectId]
>;

const knownProjectOverrideKeys = new Set(Object.keys(ProjectSettingsOverrides.fields));

function pickOverrideKeys(entry: ProjectSettingsOverrides | undefined, known: boolean) {
  return Object.fromEntries(
    Object.entries<unknown>(entry ?? {}).filter(
      ([key]) => knownProjectOverrideKeys.has(key) === known,
    ),
  );
}

/**
 * Older clients drop the keys they don't know from the whole entry they send back, so for these
 * an omitted key keeps the stored value. `{}` clears one; see `clearProjectSettingsOverrides`.
 */
const KEPT_WHEN_OMITTED = [
  "providerInstances",
  "mcpServers",
  "disabledSkills",
  "sourceControlWritingStyleInherited",
] as const;

function keptWhenOmitted(
  stored: ProjectSettingsOverrides | undefined,
  entry: ProjectSettingsOverridesWrite,
) {
  return Object.fromEntries(
    KEPT_WHEN_OMITTED.flatMap((key) =>
      // A value that could not be decoded arrives as undefined, which clears nothing either.
      entry[key] !== undefined || stored?.[key] === undefined ? [] : [[key, stored[key]]],
    ),
  );
}

/**
 * A saved MCP server as it is stored. A client that doesn't know `oauth` leaves it out of what it
 * sends back, so it stays while the URL does; `null` clears it. A startup choice left out stays too.
 */
function withStoredChoices(
  stored: McpServerProjectOverride | undefined,
  next: McpServerConfigWrite,
): McpServerConfig;
function withStoredChoices(
  stored: McpServerProjectOverride | undefined,
  next: McpServerProjectOverrideWrite,
): McpServerProjectOverride;
function withStoredChoices(
  stored: McpServerProjectOverride | undefined,
  next: McpServerProjectOverrideWrite,
): McpServerProjectOverride {
  const { transport, ...entry } = next;
  if (transport === undefined) return entry;
  if (transport.type !== "http") {
    const eager = entry.eager ?? stored?.eager;
    return { ...entry, transport, ...(eager === undefined ? {} : { eager }) };
  }
  const { oauth: sent, ...http } = transport;
  const before = stored?.transport;
  const oauth =
    sent === undefined && before?.type === "http" && before.url === http.url ? before.oauth : sent;
  return { ...entry, transport: oauth ? { ...http, oauth } : http };
}

/** An empty set of switches changes nothing, so it is not stored as an override. */
function withoutEmptyTools(entry: ProjectSettingsOverrides): ProjectSettingsOverrides {
  const { mcpServers, disabledSkills, ...rest } = entry;
  return {
    ...rest,
    ...(Object.keys(mcpServers ?? {}).length === 0 ? {} : { mcpServers }),
    ...(Object.keys(disabledSkills ?? {}).length === 0 ? {} : { disabledSkills }),
  };
}

function withKeptChoices(
  stored: ProjectSettingsOverrides | undefined,
  entry: ProjectSettingsOverridesWrite,
): ProjectSettingsOverrides {
  const { mcpServers, ...rest } = entry;
  if (mcpServers === undefined) return rest;
  const before: Readonly<Record<string, McpServerProjectOverride>> = stored?.mcpServers ?? {};
  return {
    ...rest,
    mcpServers: Object.fromEntries(
      Object.entries(mcpServers).map(([name, server]) => [
        name,
        withStoredChoices(before[name], server),
      ]),
    ),
  };
}

function mergeProjectSettingsOverridesPatch(
  current: Readonly<Record<string, ProjectSettingsOverrides>>,
  patch: Readonly<Record<string, ProjectSettingsOverridesWrite | null>>,
): Record<string, ProjectSettingsOverrides> {
  const next = new Map(Object.entries(current));
  for (const [projectId, entry] of Object.entries(patch)) {
    if (entry === null) {
      next.delete(projectId);
      continue;
    }
    next.set(projectId, {
      // Preserve downgraded storage, but reject new unknown writes so clients can detect unsupported settings.
      ...pickOverrideKeys(current[projectId], false),
      ...pickOverrideKeys(withoutEmptyTools(withKeptChoices(current[projectId], entry)), true),
      ...keptWhenOmitted(current[projectId], entry),
    });
  }
  return Object.fromEntries(next);
}

/**
 * Copies the environment's writing style into the fields each project inherits. Overrides stay
 * whole, so every reader, older versions included, finds the current value there.
 */
export function syncInheritedWritingStyles(settings: ServerSettings): ServerSettings {
  const environment = settings.sourceControlWritingStyle;
  let changed = false;
  const entries = Object.entries(settings.projectSettingsOverrides).flatMap(
    ([projectId, entry]) => {
      const { sourceControlWritingStyleInherited: inherited, ...rest } = entry;
      if (inherited === undefined) return [[projectId, entry] as const];
      const style = rest.sourceControlWritingStyle;
      const fields = pickInheritedWritingStyle(
        environment,
        (field) => style !== undefined && inherited[field] === style[field],
      );
      const next: ProjectSettingsOverrides = {
        ...rest,
        ...(style && { sourceControlWritingStyle: { ...style, ...fields } }),
        ...(Object.keys(fields).length > 0 && { sourceControlWritingStyleInherited: fields }),
      };
      if (Equal.equals(next, entry)) return [[projectId, entry] as const];
      changed = true;
      return Object.keys(next).length === 0 ? [] : [[projectId, next] as const];
    },
  );
  return changed
    ? { ...settings, projectSettingsOverrides: Object.fromEntries(entries) }
    : settings;
}

export function pickInheritedWritingStyle(
  environment: SourceControlWritingStyleSettings,
  inherits: (field: keyof SourceControlWritingStyleSettings) => boolean,
): InheritedSourceControlWritingStyle {
  return {
    ...(inherits("mode") && { mode: environment.mode }),
    ...(inherits("customInstructions") && { customInstructions: environment.customInstructions }),
    ...(inherits("followChangeRequestTemplates") && {
      followChangeRequestTemplates: environment.followChangeRequestTemplates,
    }),
  };
}

export function deriveLegacyProjectOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<
  ServerSettings,
  "projectAgentBrowserAccessOverrides" | "projectAutoPullOverrides" | "projectScriptOverrides"
> {
  const projectAgentBrowserAccessOverrides: Record<string, boolean> = {};
  const projectAutoPullOverrides: Record<string, boolean> = {};
  const projectScriptOverrides: Record<string, ServerSettings["defaultProjectScripts"] | null> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.enableAgentBrowserAccess !== undefined) {
      projectAgentBrowserAccessOverrides[projectId] = entry.enableAgentBrowserAccess;
    }
    if (entry.defaultAutoPull !== undefined) {
      projectAutoPullOverrides[projectId] = entry.defaultAutoPull;
    }
    if (entry.defaultProjectScripts !== undefined) {
      projectScriptOverrides[projectId] = entry.defaultProjectScripts;
    }
  }
  return { projectAgentBrowserAccessOverrides, projectAutoPullOverrides, projectScriptOverrides };
}

function translateLegacyProjectOverridePatch(
  current: Pick<ServerSettings, "projectSettingsOverrides">,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
    ...rest
  } = patch;
  if (
    projectAgentBrowserAccessOverrides === undefined &&
    projectAutoPullOverrides === undefined &&
    projectScriptOverrides === undefined
  ) {
    return patch;
  }
  const currentEntries: Readonly<Record<string, ProjectSettingsOverrides>> =
    current.projectSettingsOverrides;
  const entries = new Map<string, ProjectSettingsOverridesWrite | null>(
    Object.entries(rest.projectSettingsOverrides ?? {}),
  );
  // Canonical entries outrank legacy maps, including deliberately omitted keys.
  const canonicalProjectIds = new Set(Object.keys(rest.projectSettingsOverrides ?? {}));
  const applyKey = <K extends ProjectScopedServerSettingKey>(
    map: Readonly<Record<string, ProjectSettingsOverrides[K] | null>> | undefined,
    key: K,
  ) => {
    if (map === undefined) return;
    for (const [projectId, value] of Object.entries(map)) {
      if (canonicalProjectIds.has(projectId)) continue;
      const entry: ProjectSettingsOverridesWrite = {
        ...(entries.get(projectId) ?? currentEntries[projectId]),
      };
      if (value === null || value === undefined) {
        delete entry[key];
      } else {
        entry[key] = value;
      }
      entries.set(projectId, Object.keys(entry).length === 0 ? null : entry);
    }
  };
  applyKey(projectAgentBrowserAccessOverrides, "enableAgentBrowserAccess");
  applyKey(projectAutoPullOverrides, "defaultAutoPull");
  applyKey(projectScriptOverrides, "defaultProjectScripts");
  return {
    ...rest,
    projectSettingsOverrides: Object.fromEntries(entries),
  } as ServerSettingsPatch;
}

/** `settings` with one server in a project's overrides set, or removed with `null`; the rest is kept. */
function setProjectMcpServer(
  settings: ServerSettings,
  projectId: ProjectId,
  name: McpServerName,
  server: McpServerProjectOverrideWrite | null,
): ServerSettings {
  const { [projectId]: entry, ...projects }: Readonly<Record<string, ProjectSettingsOverrides>> =
    settings.projectSettingsOverrides;
  if (server === null && !Object.hasOwn(entry?.mcpServers ?? {}, name)) return settings;
  const { [name]: replaced, ...others } = entry?.mcpServers ?? {};
  const next = withoutEmptyTools({
    ...entry,
    mcpServers:
      server === null ? others : { ...others, [name]: withStoredChoices(replaced, server) },
  });
  return {
    ...settings,
    projectSettingsOverrides:
      Object.keys(next).length === 0 ? projects : { ...projects, [projectId]: next },
  };
}

/**
 * A client from before `idleCompaction` patches the old boolean switch. Turning
 * it off keeps "Never" rather than reverting to the default.
 */
function patchedIdleCompaction(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): IdleCompactionMode {
  if (patch.idleCompaction !== undefined) return patch.idleCompaction;
  const legacy = patch.compactIdleThreads;
  if (legacy === undefined) return globalIdleCompaction(current);
  if (typeof legacy === "string") return legacy;
  if (legacy) return "beforeCacheExpires";
  return globalIdleCompaction(current) === "off" ? "off" : "onReturn";
}

function setMembership(names: readonly string[], name: string, include: boolean) {
  if (!include) return names.filter((entry) => entry !== name);
  return names.includes(name) ? names : [...names, name];
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  rawPatch: ServerSettingsPatch,
): ServerSettings {
  const patch = translateLegacyProjectOverridePatch(current, rawPatch);
  const selectionPatch = patch.textGenerationModelSelection;
  const {
    migrateModelPreferences,
    setModelFavorites,
    setModelsHidden,
    setProviderModelOrder,
    providerModelPreferences,
    automaticGitFetchInterval,
    providerHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    worktreeCleanup: worktreeCleanupPatch,
    // Merged per entry below; its `null` removals must not reach deepMerge.
    usageLimitSources: usageLimitSourcesPatch,
    inferenceServers: inferenceServersPatch,
    textGenerators: textGeneratorsPatch,
    secretProviders: secretProvidersPatch,
    sourceControlHosts: sourceControlHostsPatch,
    setSourceControlAccount,
    usagePriceOverrides: usagePriceOverridesPatch,
    usageModelAliases: usageModelAliasesPatch,
    mcpServers: mcpServersPatch,
    removeProjectMcpServer,
    setProjectMcpServer: projectMcpServer,
    rememberCodexMcpToolApproval,
    revokeCodexMcpToolApprovals,
    setAgentMcpServerOff,
    setMcpServerEager,
    // Entry replacement: deepMerge would keep keys the client meant to clear.
    projectSettingsOverrides: projectSettingsOverridesPatch,
    projectAgentBrowserAccessOverrides: _legacyBrowserAccess,
    projectAutoPullOverrides: _legacyAutoPull,
    projectScriptOverrides: _legacyScripts,
    ...patchForMerge
  } = patch;
  let codexMcpToolApprovals = current.codexMcpToolApprovals;
  if (rememberCodexMcpToolApproval !== undefined) {
    const key = codexMcpToolApprovalKey(rememberCodexMcpToolApproval);
    if (!codexMcpToolApprovals.some((approval) => codexMcpToolApprovalKey(approval) === key)) {
      codexMcpToolApprovals = [...codexMcpToolApprovals, rememberCodexMcpToolApproval];
    }
  }
  if (revokeCodexMcpToolApprovals !== undefined) {
    const revoked = new Set(revokeCodexMcpToolApprovals.map(codexMcpToolApprovalKey));
    codexMcpToolApprovals = codexMcpToolApprovals.filter(
      (approval) => !revoked.has(codexMcpToolApprovalKey(approval)),
    );
  }
  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);
  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? {
          schemaVersion: 1 as const,
          profile:
            automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
              ? ("custom" as const)
              : backgroundActivityProfile,
          ...(automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
            ? { baseProfile: backgroundActivityProfile }
            : {}),
          overrides: {
            ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
            ...(providerHealthRefreshInterval !== undefined
              ? { providerHealthRefreshInterval }
              : {}),
          },
        }
      : automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides: {
              ...(currentBackgroundActivity.profile === "custom"
                ? currentBackgroundActivity.overrides
                : {}),
              ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
              ...(providerHealthRefreshInterval !== undefined
                ? { providerHealthRefreshInterval }
                : {}),
            },
          }
        : undefined;
  const initialFavorites =
    patch.favorites ?? current.favorites ?? migrateModelPreferences?.favorites ?? null;
  const favorites =
    setModelFavorites?.reduce(
      (current, change) => {
        const exists = current.some(
          (favorite) => favorite.provider === change.provider && favorite.model === change.model,
        );
        if (change.favorite) {
          if (!exists) current.push({ provider: change.provider, model: change.model });
          return current;
        }
        return current.filter(
          (favorite) => favorite.provider !== change.provider || favorite.model !== change.model,
        );
      },
      [...(initialFavorites ?? [])],
    ) ?? initialFavorites;
  const initialModelPreferences =
    providerModelPreferences ??
    current.providerModelPreferences ??
    migrateModelPreferences?.providerModelPreferences ??
    null;
  let nextModelPreferences = initialModelPreferences;
  if (setModelsHidden?.length) {
    const updated = { ...initialModelPreferences };
    for (const change of setModelsHidden) {
      const preferences = (Object.hasOwn(updated, change.provider)
        ? updated[change.provider]
        : undefined) ?? {
        hiddenModels: [],
        modelOrder: [],
      };
      const hiddenModels = preferences.hiddenModels.filter((model) => model !== change.model);
      if (change.hidden) hiddenModels.push(change.model);
      updated[change.provider] = { ...preferences, hiddenModels };
    }
    nextModelPreferences = updated;
  }
  if (setProviderModelOrder) {
    const preferences = nextModelPreferences?.[setProviderModelOrder.provider] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    nextModelPreferences = {
      ...nextModelPreferences,
      [setProviderModelOrder.provider]: {
        ...preferences,
        modelOrder: [...setProviderModelOrder.modelOrder],
      },
    };
  }
  const next = deepMerge(current, patchForMerge);
  const nextWithReplacementsBase = {
    ...next,
    disabledAgentMcpServers: setAgentMcpServerOff
      ? setMembership(
          next.disabledAgentMcpServers,
          setAgentMcpServerOff.name,
          setAgentMcpServerOff.off,
        )
      : next.disabledAgentMcpServers,
    eagerMcpServers: setMcpServerEager
      ? setMembership(next.eagerMcpServers, setMcpServerEager.name, setMcpServerEager.eager)
      : next.eagerMcpServers,
    favorites,
    providerModelPreferences: nextModelPreferences,
    ...(worktreeCleanupPatch === undefined
      ? {}
      : {
          worktreeCleanup:
            worktreeCleanupPatch?.mode === "custom"
              ? {
                  mode: "custom" as const,
                  rules: {
                    worktreeKeepWhen: next.storageCleanup.worktreeKeepWhen,
                    worktreeAfterDays: next.storageCleanup.worktreeAfterDays,
                    worktreeSettledAfterDays: next.storageCleanup.worktreeSettledAfterDays,
                    worktreeOnMerge: next.storageCleanup.worktreeOnMerge,
                    worktreeOnDelete: next.storageCleanup.worktreeOnDelete,
                    worktreeUnchanged: next.storageCleanup.worktreeUnchanged,
                    ...(current.worktreeCleanup?.mode === "custom"
                      ? current.worktreeCleanup.rules
                      : {}),
                    ...worktreeCleanupPatch.rules,
                  },
                }
              : worktreeCleanupPatch,
        }),
    ...(backgroundActivity !== undefined
      ? {
          backgroundActivity: {
            ...deepMerge(currentBackgroundActivity, backgroundActivity),
            ...(backgroundActivity.overrides !== undefined
              ? { overrides: backgroundActivity.overrides }
              : {}),
          },
        }
      : { backgroundActivity: currentBackgroundActivity }),
    ...(backgroundActivity === undefined && backgroundActivityPatch !== undefined
      ? { backgroundActivity: backgroundActivityPatch }
      : {}),
    ...(patch.providerInstances !== undefined
      ? { providerInstances: patch.providerInstances }
      : {}),
    ...(patch.worktreesDirectory !== undefined &&
    patch.worktreesDirectory !== current.worktreesDirectory
      ? {
          previousWorktreesDirectories: [
            ...current.previousWorktreesDirectories.filter(
              (directory) => directory !== patch.worktreesDirectory,
            ),
            ...(current.worktreesDirectory !== "" &&
            !current.previousWorktreesDirectories.includes(current.worktreesDirectory)
              ? [current.worktreesDirectory]
              : []),
          ],
        }
      : {}),
    // Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin.
    ...(sourceControlHostsPatch !== undefined
      ? {
          sourceControlHosts: {
            ...current.sourceControlHosts,
            ...Object.fromEntries(
              Object.entries(sourceControlHostsPatch).map(([kind, fields]) => {
                const saved = current.sourceControlHosts[kind];
                return [
                  kind,
                  {
                    ...saved,
                    ...fields,
                    ...(Predicate.isObject(fields.hosts)
                      ? { hosts: hostsKeepingAccountRules(saved?.hosts, fields.hosts) }
                      : {}),
                    // Older clients send the whole token map; a host missing from it keeps its saved
                    // token. An empty map still clears them all.
                    ...(Predicate.isObject(fields.tokens) && Object.keys(fields.tokens).length > 0
                      ? {
                          tokens: {
                            ...byHost(saved?.tokens),
                            ...byHost(fields.tokens),
                          },
                        }
                      : {}),
                  },
                ];
              }),
            ),
          },
        }
      : {}),
    ...(projectSettingsOverridesPatch !== undefined
      ? {
          projectSettingsOverrides: Object.fromEntries(
            Object.entries(
              mergeProjectSettingsOverridesPatch(
                current.projectSettingsOverrides,
                projectSettingsOverridesPatch,
              ),
            ).filter(([, entry]) => Object.keys(entry).length > 0),
          ),
        }
      : {}),
    ...(patch.defaultModelSelection !== undefined
      ? { defaultModelSelection: patch.defaultModelSelection }
      : {}),
    ...(patch.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: patch.fallbackModelSelection }
      : {}),
    ...(patch.speechPostProcessingModelSelection !== undefined
      ? { speechPostProcessingModelSelection: patch.speechPostProcessingModelSelection }
      : {}),
    ...(patch.contentTranslationModelSelection !== undefined
      ? { contentTranslationModelSelection: patch.contentTranslationModelSelection }
      : {}),
    ...(patch.defaultProjectScripts !== undefined
      ? { defaultProjectScripts: patch.defaultProjectScripts }
      : {}),
    ...(usageLimitSourcesPatch !== undefined
      ? {
          usageLimitSources: mergeSettingsEntries(
            current.usageLimitSources,
            usageLimitSourcesPatch,
          ),
        }
      : {}),
    ...(inferenceServersPatch !== undefined
      ? { inferenceServers: mergeSettingsEntries(current.inferenceServers, inferenceServersPatch) }
      : {}),
    ...(textGeneratorsPatch !== undefined
      ? {
          textGenerators: mergeSettingsEntries(
            current.textGenerators,
            Object.fromEntries(
              Object.entries(textGeneratorsPatch).flatMap(([id, entry]) =>
                entry === null || !("update" in entry)
                  ? [[id, entry]]
                  : Object.hasOwn(current.textGenerators, id)
                    ? [[id, entry.update]]
                    : [],
              ),
            ),
          ),
        }
      : {}),
    ...(secretProvidersPatch !== undefined
      ? { secretProviders: mergeSettingsEntries(current.secretProviders, secretProvidersPatch) }
      : {}),
    ...(usagePriceOverridesPatch !== undefined
      ? {
          usagePriceOverrides: mergeSettingsEntries(
            current.usagePriceOverrides,
            usagePriceOverridesPatch,
          ),
        }
      : {}),
    ...(usageModelAliasesPatch !== undefined
      ? {
          usageModelAliases: mergeSettingsEntries(
            current.usageModelAliases,
            usageModelAliasesPatch,
          ),
        }
      : {}),
    // Each server is replaced whole: deepMerge would mix a stdio and an http
    // transport, or keep a variable the client removed.
    ...(mcpServersPatch !== undefined
      ? {
          mcpServers: mergeSettingsEntries(
            current.mcpServers,
            Object.fromEntries(
              Object.entries(mcpServersPatch).map(([name, server]) => [
                name,
                server && withStoredChoices(current.mcpServers[name], server),
              ]),
            ),
          ),
        }
      : {}),
    ...(patch.disabledSkills !== undefined ? { disabledSkills: patch.disabledSkills } : {}),
    ...(patch.sourceControlWriterModelSelection !== undefined
      ? { sourceControlWriterModelSelection: patch.sourceControlWriterModelSelection }
      : {}),
    ...(patch.reviewGuideModelSelection !== undefined
      ? { reviewGuideModelSelection: patch.reviewGuideModelSelection }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
  };
  if (setSourceControlAccount !== undefined) {
    nextWithReplacementsBase.sourceControlHosts = applySourceControlAccountEdit(
      nextWithReplacementsBase.sourceControlHosts,
      setSourceControlAccount,
    );
  }
  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );
  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );
  const updated = {
    ...withIdleCompaction(
      syncInheritedWritingStyles(nextWithReplacementsBase),
      patchedIdleCompaction(current, patch),
    ),
    codexMcpToolApprovals,
    ...deriveLegacyProjectOverrides(nextWithReplacementsBase),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolvedBackgroundActivity.providerHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
  };
  const projectServer =
    projectMcpServer ?? (removeProjectMcpServer && { ...removeProjectMcpServer, server: null });
  const nextWithReplacements = projectServer
    ? setProjectMcpServer(
        updated,
        projectServer.projectId,
        projectServer.name,
        projectServer.server,
      )
    : updated;
  if (!selectionPatch) {
    return nextWithReplacements;
  }
  const explicit = patch.textGenerationModelSelectionExplicit ?? true;

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;
  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: createModelSelection(instanceId, model, options),
    textGenerationModelSelectionExplicit: explicit,
  };
}

export function resolveModelPreferences(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences> = {},
): ModelPreferences {
  return {
    favorites: settings.favorites ?? legacy.favorites ?? [],
    providerModelPreferences:
      settings.providerModelPreferences ?? legacy.providerModelPreferences ?? {},
  };
}

type ModelFavorite = ModelPreferences["favorites"][number];
type FavoriteCatalog = ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>;

// A provider's model list is replaced, never changed, so each list is indexed once.
const slugsByModelName = new WeakMap<ServerProvider["models"], Map<string, string>>();

/**
 * The catalog slug of the row a saved favorite sits on. Older mobile builds saved a favorite
 * under an alias of its model, such as Antigravity's default. An exact slug wins over an alias,
 * and a model the instance does not list keeps its saved name.
 */
export function resolveModelFavoriteSlug(
  providers: FavoriteCatalog,
  favorite: ModelFavorite,
): string {
  const models = providers.find((provider) => provider.instanceId === favorite.provider)?.models;
  if (!models) return favorite.model;
  let slugs = slugsByModelName.get(models);
  if (!slugs) {
    slugs = new Map();
    for (const model of models) {
      for (const alias of model.aliases ?? []) {
        if (!slugs.has(alias)) slugs.set(alias, model.slug);
      }
    }
    for (const model of models) slugs.set(model.slug, model.slug);
    slugsByModelName.set(models, slugs);
  }
  return slugs.get(favorite.model) ?? favorite.model;
}

/**
 * The `setModelFavorites` changes that star or unstar the catalog row `row.model`. A star saves
 * the slug. An unstar also names each saved alias of the row, because the server removes by exact
 * model.
 */
export function modelFavoriteChanges(
  providers: FavoriteCatalog,
  favorites: ReadonlyArray<ModelFavorite>,
  row: ModelFavorite,
  favorite: boolean,
): NonNullable<ServerSettingsPatch["setModelFavorites"]> {
  const saved = favorite
    ? []
    : favorites
        .filter(
          (candidate) =>
            candidate.provider === row.provider &&
            resolveModelFavoriteSlug(providers, candidate) === row.model,
        )
        .map((candidate) => candidate.model);
  return [...new Set([row.model, ...saved])].map((model) => ({
    provider: row.provider,
    model,
    favorite,
  }));
}

/** Empty legacy values do not claim ownership before another client can migrate its saved list. */
export function modelPreferencesMigrationPatch(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences>,
): ServerSettingsPatch | null {
  const favorites =
    settings.favorites === null && (legacy.favorites?.length ?? 0) > 0
      ? legacy.favorites
      : undefined;
  const providerModelPreferences =
    settings.providerModelPreferences === null &&
    Object.keys(legacy.providerModelPreferences ?? {}).length > 0
      ? legacy.providerModelPreferences
      : undefined;
  return favorites === undefined && providerModelPreferences === undefined
    ? null
    : {
        migrateModelPreferences: {
          ...(favorites === undefined ? {} : { favorites }),
          ...(providerModelPreferences === undefined ? {} : { providerModelPreferences }),
        },
      };
}
