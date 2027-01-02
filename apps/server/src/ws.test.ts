import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { RecentEvents } from "./orchestration-v2/RecentEvents.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type ManagedPolicySummary,
  type WorkflowRun,
  type WorkflowStep,
  AuthSessionId,
  authScopeResponse,
  CommandId,
  RuntimeRequestId,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_V2_WS_METHODS,
  EnvironmentId,
  InferenceServerId,
  type InferenceServerSnapshot,
  EventId,
  GitManagerError,
  VcsProcessSpawnError,
  MessageId,
  mcpClientScopes,
  ProjectId,
  type ProjectSettingsOverrides,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  RunId,
  ScheduledTaskError,
  SourceControlRepositoryError,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
  type AuthAccessStreamEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
  type OrchestrationProjectShell,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerProvider,
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  WebhookNotificationError,
  WsServerUpdateSettingsRpc,
} from "@t3tools/contracts";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@t3tools/shared/socketFrameParts";
import * as Deferred from "effect/Deferred";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Headers, HttpRouter, HttpServer } from "effect/http";
import * as Context from "effect/Context";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as Ws from "./ws.ts";
import { RpcGroup, RpcMessage, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { vi } from "vite-plus/test";

import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as HostResources from "./resourceMonitor/HostResources.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import { CanRememberProjectApproval } from "./orchestration-v2/CommandPolicy.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ContentTranslationService from "./translation/ContentTranslationService.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceMonitor from "./resourceMonitor/ResourceMonitor.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as InferenceDiscovery from "./inference/InferenceDiscovery.ts";
import * as LocalEngineManager from "./inference/LocalEngineManager.ts";
import * as InferenceImageChecks from "./inference/InferenceImageChecks.ts";
import * as InferenceStops from "./inference/InferenceStops.ts";
import * as InferenceServerRegistry from "./inference/InferenceServerRegistry.ts";
import * as InferenceRequests from "./persistence/InferenceRequests.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as WebhookNotifications from "./notifications/WebhookNotifications.ts";
import * as ServerConfigModule from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

import * as EventStore from "./orchestration-v2/EventStore.ts";
import { encodeThreadHistoryCursor } from "./orchestration-v2/threadHistoryPaging.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import {
  layerWsRpc,
  resolveOpenDiscoveryForConfig,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
  withLateConfigDiscovery,
} from "./ws.ts";

const snapshotConfig = (fields: Partial<ServerConfig>) =>
  ({
    availableEditors: [],
    settings: {},
    environment: { label: "Test" },
    ...fields,
  }) as unknown as ServerConfig;

const settingsUpdated = (settings: object): ServerConfigStreamEvent => ({
  version: 1,
  type: "settingsUpdated",
  payload: { settings: settings as ServerConfig["settings"] },
});

it.effect("resends late editors without rolling back updates already sent", () =>
  Effect.gen(function* () {
    const settingsSent = yield* Deferred.make<void>();
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({
        settings: { enableProviderUpdateChecks: true } as never,
        remoteOpenStatus: { resolved: true, unavailableReasons: [] },
      }),
      Stream.make(settingsUpdated({ enableProviderUpdateChecks: false })),
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () =>
          Deferred.await(settingsSent).pipe(Effect.as("file-explorer" as const)),
      },
      {
        resolve: () => Effect.succeed({ targets: [], unavailableReasons: [] }),
        changes: Stream.empty,
      },
      { resolve: () => Effect.succeed([]) },
      Effect.succeedNone,
      Effect.succeed("Test"),
    ).pipe(
      Stream.tap((event) =>
        event.type === "settingsUpdated" ? Deferred.succeed(settingsSent, undefined) : Effect.void,
      ),
      Stream.runCollect,
    );

    const [first, second] = Array.from(events);
    assert.equal(events.length, 2);
    assert.equal(first?.type, "settingsUpdated");
    assert.equal(second?.type, "snapshot");
    if (second?.type === "snapshot") {
      assert.deepEqual(second.config.availableEditors, ["file-manager"]);
      assert.equal(second.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(second.config.settings, { enableProviderUpdateChecks: false } as never);
    }
  }),
);

it.effect("resends a reveal kind and remote targets that outlast the snapshot timeout", () =>
  Effect.gen(function* () {
    const targets = [{ kind: "mdns" as const, host: "test.local" }];
    const noRoute = { targets: [], unavailableReasons: ["sshd-not-listening" as const] };
    const finishDiscovery = yield* Deferred.make<typeof targets>();
    const collecting = yield* withLateConfigDiscovery(
      snapshotConfig({ availableEditors: ["file-manager"] }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
      },
      {
        resolve: () =>
          Deferred.await(finishDiscovery).pipe(
            Effect.map((targets) => ({ targets, unavailableReasons: [] })),
          ),
        // A later probe that finds the route gone must reach the open stream too.
        changes: Stream.make(noRoute),
      },
      { resolve: () => Effect.succeed([]) },
      Effect.succeedNone,
      Effect.succeed("Test"),
    ).pipe(Stream.runCollect, Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.succeed(finishDiscovery, targets);
    const events = yield* Fiber.join(collecting);

    const [late, remote, gone] = Array.from(events);
    assert.equal(events.length, 3);
    assert.equal(late?.type, "snapshot");
    if (late?.type === "snapshot") {
      assert.equal(late.config.shellRevealInFileManagerKind, "file-explorer");
    }
    assert.equal(remote?.type, "snapshot");
    if (remote?.type === "snapshot") {
      assert.deepEqual(remote.config.remoteOpenTargets, targets);
      assert.deepEqual(remote.config.remoteOpenStatus, { resolved: true, unavailableReasons: [] });
      assert.equal(remote.config.shellRevealInFileManagerKind, "file-explorer");
    }
    assert.equal(gone?.type, "snapshot");
    if (gone?.type === "snapshot") {
      assert.deepEqual(gone.config.remoteOpenTargets, []);
      assert.deepEqual(gone.config.remoteOpenStatus, {
        resolved: true,
        unavailableReasons: ["sshd-not-listening"],
      });
    }
  }),
);

it.effect("sends the scratch folder once a Git check that missed the snapshot recovers", () =>
  Effect.gen(function* () {
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({ remoteOpenStatus: { resolved: true, unavailableReasons: [] } }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      },
      {
        resolve: () => Effect.succeed({ targets: [], unavailableReasons: [] }),
        changes: Stream.empty,
      },
      { resolve: () => Effect.succeed([]) },
      Effect.succeedSome("/scratch"),
      Effect.succeed("Test"),
    ).pipe(Stream.runCollect);

    const [recovered] = Array.from(events);
    assert.equal(events.length, 1);
    assert.equal(recovered?.type, "snapshot");
    if (recovered?.type === "snapshot") {
      assert.equal(recovered.config.scratchWorkspaceRoot, "/scratch");
    }
  }),
);

it.effect("a rename resends the snapshot with the new name, once", () =>
  Effect.gen(function* () {
    const labels = ["machine", "Big Box", "Big Box"];
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({
        environment: { label: "machine" } as ServerConfig["environment"],
        remoteOpenStatus: { resolved: true, unavailableReasons: [] },
      }),
      Stream.fromIterable(labels.map((environmentName) => settingsUpdated({ environmentName }))),
      {
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      },
      {
        resolve: () => Effect.succeed({ targets: [], unavailableReasons: [] }),
        changes: Stream.empty,
      },
      { resolve: () => Effect.succeed([]) },
      Effect.succeedNone,
      Effect.sync(() => labels.shift() ?? "machine"),
    ).pipe(Stream.runCollect);

    assert.deepEqual(
      Array.from(events).map((event) =>
        event.type === "snapshot" ? event.config.environment.label : event.type,
      ),
      ["settingsUpdated", "Big Box", "settingsUpdated"],
    );
  }),
);

it.effect("runs editor, remote open target and direct endpoint discovery side by side", () =>
  Effect.gen(function* () {
    // Each discovery finishes only once the other two have started, so a
    // config that ran them one after another would never resolve.
    const editorsStarted = yield* Deferred.make<void>();
    const targetsStarted = yield* Deferred.make<void>();
    const endpointsStarted = yield* Deferred.make<void>();
    const startThenAwait = <A>(started: Deferred.Deferred<void>, value: A) =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(
          Effect.forEach([editorsStarted, targetsStarted, endpointsStarted], Deferred.await),
        ),
        Effect.as(value),
      );

    const discovery = yield* resolveOpenDiscoveryForConfig({
      editors: startThenAwait(editorsStarted, ["file-manager" as const]),
      fileManagerRevealKind: Effect.succeed("finder" as const),
      remoteOpenTargets: startThenAwait(targetsStarted, {
        targets: [],
        unavailableReasons: ["sshd-not-listening" as const],
      }),
      directEndpoints: startThenAwait(endpointsStarted, []),
    });

    assert.deepEqual(discovery, {
      availableEditors: ["file-manager"],
      shellRevealInFileManager: true,
      shellRevealInFileManagerKind: "finder",
      remoteOpenTargets: [],
      remoteOpenStatus: { resolved: true, unavailableReasons: ["sshd-not-listening"] },
      directEndpoints: [],
    });
  }),
);

it.effect("reports a timed-out remote open probe as unresolved, not as no route", () =>
  Effect.gen(function* () {
    const discovery = yield* resolveOpenDiscoveryForConfig({
      editors: Effect.succeed([]),
      fileManagerRevealKind: Effect.undefined,
      remoteOpenTargets: Effect.never,
      directEndpoints: Effect.succeed([]),
    }).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("6 seconds");

    assert.deepEqual((yield* Fiber.join(discovery)).remoteOpenStatus, {
      resolved: false,
      unavailableReasons: [],
    });
  }),
);

const ReplayTestLayer = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

// These fixtures insert directly, bypassing the sink that normally publishes committed rows.
const seedReplay = (
  store: OrchestrationEventStore.OrchestrationEventStore["Service"],
  afterSequence: number,
  throughSequence: number,
) =>
  store.readApplicationEvents({ afterSequence, throughSequence, skipUnknownEventTypes: true }).pipe(
    Stream.runCollect,
    Effect.map((events) => {
      store.recent.publish(events);
      store.recent.head = throughSequence;
    }),
  );

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-05T00:00:00.000Z";
    const threadId = ThreadId.make("thread:replay");
    const projectId = ProjectId.make("project:replay");
    const project = {
      id: projectId,
      title: "Replay",
      workspaceRoot: "/tmp/replay",
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    } satisfies OrchestrationProjectShell;
    const insert = (version: number, unknown = false) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`replay:${version}`}, ${scope === "thread" ? "thread" : "project"},
          ${scope === "thread" ? threadId : projectId}, ${version},
          ${unknown ? "future.event" : scope === "thread" ? "provider-session.detached" : "project.meta-updated"},
          ${now}, 'server', ${JSON.stringify(
            scope === "thread"
              ? { providerSessionId: "session:replay", detachedAt: now }
              : { projectId, updatedAt: now },
          )}, '{}', 2
        ) RETURNING sequence
      `;
    const [before] = yield* insert(0);
    yield* insert(1, true);
    const [after] = yield* insert(2);
    const [highWater] = yield* insert(3, true);
    yield* seedReplay(store, 0, highWater!.sequence);
    if (scope === "thread") store.recent.heads.set(threadId, highWater!.sequence);
    const updates = yield* PubSub.unbounded();
    let liveSequence = 0;
    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          Effect.gen(function* () {
            if (item.kind !== "synchronized") return;
            const [live] = yield* insert(4);
            liveSequence = live!.sequence;
            const events = yield* store
              .readApplicationEvents({
                afterSequence: highWater!.sequence,
                throughSequence: liveSequence,
              })
              .pipe(Stream.runCollect);
            yield* store.publishCommitted(events);
          }),
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({
          kind: item.kind as string,
          sequence: item.sequence,
          throughSequence: "throughSequence" in item ? item.throughSequence : undefined,
        })),
        Stream.runCollect,
      );
    const subscription = Effect.gen(function* () {
      return scope === "thread"
        ? yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume))
        : yield* subscribeOrchestrationV2Shell({
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume));
    });
    const items = yield* subscription.pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        streamStoredEventsFrom: (
          input: Parameters<
            ThreadManagement.ThreadManagementService["Service"]["streamStoredEventsFrom"]
          >[0],
        ) => {
          assert.equal(input?.afterSequence, highWater!.sequence);
          return store
            .streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 })
            .pipe(Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event));
        },
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(updates),
      } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after!.sequence, liveSequence],
    );
    assert.equal(
      items.find((item) => item.kind === "synchronized")?.throughSequence,
      scope === "shell" ? highWater!.sequence : undefined,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (version: number, text: string, streaming: boolean) => sql<{
      sequence: number;
    }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`streaming-replay:${version}`}, 'thread', ${threadId}, ${version}, 'message.updated',
        ${now}, 'server', ${JSON.stringify({
          createdBy: "agent",
          creationSource: "web",
          id: "message:streaming-replay",
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: now,
          updatedAt: now,
        })}, '{}', 2
      ) RETURNING sequence
    `;
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const [latest] = yield* insert(2, "Hello", true);
    const [completed] = yield* insert(3, "Hello!", false);
    yield* seedReplay(store, 0, completed!.sequence);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            insert(4, "Next", false).pipe(
              Effect.map(() =>
                store.readAgentEvents({ threadId, afterSequence: completed!.sequence }),
              ),
            ),
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [
        [latest!.sequence, "Hello"],
        [completed!.sequence, "Hello!"],
        ["synchronized"],
        [completed!.sequence + 1, "Next"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`shell-group:${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version},
        ${aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated"},
        ${now}, 'server', ${JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        )}, '{}', 2
      ) RETURNING sequence
    `.pipe(Effect.map(([row]) => row!.sequence));
    const shell = (id: string, archivedAt: string | null = null) =>
      ({ id: ThreadId.make(id), archivedAt }) as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: ProjectId.make("project:group"),
    } as unknown as OrchestrationProjectShell;

    const after = yield* insert("project", "project:before", 0);
    yield* insert("thread", "thread:active", 0);
    const archived = yield* insert("thread", "thread:archived", 0);
    const projectUpdated = yield* insert("project", project.id, 0);
    const active = yield* insert("thread", "thread:active", 1);
    const missing = yield* insert("thread", "thread:missing", 0);
    yield* seedReplay(store, 0, missing);

    const shellReads: Array<ReadonlyArray<string> | undefined> = [];
    let batchFails = false;
    const collect = (afterSequence: number) =>
      subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        ),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          getShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.suspend(() => {
              const ids = options?.threadIds ?? [];
              shellReads.push(ids);
              return batchFails && ids.length > 1
                ? Effect.fail("batch failed")
                : Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: Number.MAX_SAFE_INTEGER,
                    threads: ids.includes("thread:active") ? [shell("thread:active")] : [],
                    archivedThreads: ids.includes("thread:archived")
                      ? [shell("thread:archived", now)]
                      : [],
                  });
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedSome(project),
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const collectSummary = (afterSequence: number) =>
      collect(afterSequence).pipe(
        Effect.map((items) =>
          items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
            item.kind === "thread.updated"
              ? [[item.kind, item.sequence, item.thread.id]]
              : item.kind === "thread.removed"
                ? [[item.kind, item.sequence, item.threadId]]
                : item.kind === "project.updated"
                  ? [[item.kind, item.sequence, item.project.id]]
                  : [],
          ),
        ),
      );
    const expectedGroup = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);

    shellReads.length = 0;
    assert.deepEqual(yield* collectSummary(active), [
      ["thread.removed", missing, "thread:missing"],
    ]);
    assert.deepEqual(shellReads, [["thread:missing"]]);

    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [
      ["thread:archived", "thread:active", "thread:missing"],
      ["thread:archived"],
      ["thread:active"],
      ["thread:missing"],
    ]);

    // Past the event replay's cap, the published-event log replays one row per changed key.
    let longGapHead = 0;
    for (let version = 2; version < 1_200; version++) {
      longGapHead = yield* insert("thread", "thread:active", version);
    }
    yield* store.publishCommitted(
      yield* store
        .readApplicationEvents({ afterSequence: 0, throughSequence: longGapHead })
        .pipe(Stream.runCollect),
    );
    shellReads.length = 0;
    batchFails = false;
    const longGapItems = Array.from(yield* collect(after));
    assert.deepEqual(
      longGapItems.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
        item.kind === "thread.updated"
          ? [[item.kind, item.sequence, item.thread.id]]
          : item.kind === "thread.removed"
            ? [[item.kind, item.sequence, item.threadId]]
            : item.kind === "project.updated"
              ? [[item.kind, item.sequence, item.project.id]]
              : [],
      ),
      [
        ["thread.removed", archived, "thread:archived"],
        ["project.updated", projectUpdated, project.id],
        ["thread.removed", missing, "thread:missing"],
        ["thread.updated", longGapHead, "thread:active"],
      ],
    );
    assert.deepEqual(longGapItems.at(-1), {
      kind: "synchronized",
      throughSequence: longGapHead,
      eventLogId: store.eventLogId,
    });
    assert.deepEqual(shellReads, [["thread:archived", "thread:missing", "thread:active"]]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell resume keeps a repeated unpin receipt from a later replay batch", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const threadId = ThreadId.make("thread:unpin-replay");
    const payload = `{"id":"${threadId}","projectId":"project:unpin-replay","title":"Unpin",
      "createdBy":"user","creationSource":"web","providerInstanceId":"codex","branch":null,
      "modelSelection":{"instanceId":"codex","model":"default"},"worktreePath":null,
      "runtimeMode":"full-access","interactionMode":"default","activeProviderThreadId":null,
      "lineage":{"parentThreadId":null,"relationshipToParent":null,"rootThreadId":"${threadId}"},
      "forkedFrom":null,"createdAt":"${now}","updatedAt":"${now}","archivedAt":null,
      "deletedAt":null,"settledOverride":null,"settledAt":null,"lastVisitedAt":null}`;
    const sequences = yield* Effect.forEach(
      Array.from({ length: 514 }, (_, version) => version),
      (version) =>
        sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`unpin-replay:${version}`}, 'thread', ${threadId}, ${version}, 'thread.unpinned',
          ${now}, 'user', ${payload}, '{}', 2
        ) RETURNING sequence
      `.pipe(Effect.map(([row]) => row!.sequence)),
    );
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    yield* seedReplay(store, 0, sequences.at(-1)!);
    const shell = { id: threadId, archivedAt: null } as unknown as OrchestrationV2ThreadShell;
    const items = yield* subscribeOrchestrationV2Shell({
      afterSequence: sequences[0]!,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap((stream) =>
        stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
        ),
      ),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [shell],
            archivedThreads: [],
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: () => Effect.succeedNone,
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
      } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    assert.deepEqual(
      items.flatMap((item) => (item.kind === "thread.updated" ? [item.sequence] : [])),
      [sequences[512], sequences[513]],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "shell replay certifies highWater on synchronized so filtered gaps do not force a reload",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-27T00:00:00.000Z";
      const subagentId = ThreadId.make("thread:filtered-subagent");
      const projectId = ProjectId.make("project:filtered-replay");
      const project = {
        id: projectId,
        title: "Filtered",
        workspaceRoot: "/tmp/filtered",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationProjectShell;
      let nextVersion = 0;
      const insertProject = (sequence?: number) =>
        sequence === undefined
          ? sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${`filtered-replay:project:${nextVersion}`}, 'project', ${projectId}, ${nextVersion++},
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `.pipe(Effect.map(([row]) => row!.sequence))
          : sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${sequence}, ${`filtered-replay:project:${nextVersion}`}, 'project', ${projectId}, ${nextVersion++},
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `.pipe(Effect.map(([row]) => row!.sequence));
      const insertFilteredSubagentMessages = (count: number) =>
        sql.withTransaction(
          Effect.gen(function* () {
            let last = 0;
            for (let index = 0; index < count; index++) {
              const version = nextVersion++;
              const [row] = yield* sql<{ sequence: number }>`
                INSERT INTO orchestration_events (
                  event_id, aggregate_kind, stream_id, stream_version, event_type,
                  occurred_at, actor_kind, payload_json, metadata_json, application_event_version
                ) VALUES (
                  ${`filtered-replay:subagent:${version}`}, 'thread', ${subagentId}, ${version},
                  'message.updated', ${now}, 'server', ${JSON.stringify({
                    createdBy: "agent",
                    creationSource: "web",
                    id: `message:filtered:${version}`,
                    threadId: subagentId,
                    runId: null,
                    nodeId: null,
                    role: "assistant",
                    text: "delta",
                    attachments: [],
                    streaming: true,
                    createdAt: now,
                    updatedAt: now,
                  })}, '{}', 2
                ) RETURNING sequence
              `;
              last = row!.sequence;
            }
            return last;
          }),
        );

      const baseline = yield* insertProject(10_000);
      assert.equal(baseline, 10_000);
      const afterFiltered = yield* insertFilteredSubagentMessages(900);
      assert.equal(afterFiltered, 10_900);
      yield* seedReplay(store, baseline, afterFiltered);

      const runShell = (
        input: Parameters<typeof subscribeOrchestrationV2Shell>[0],
        eventStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
          ...store,
          streamProjectedApplicationEvents: () => Stream.empty,
        },
      ) =>
        subscribeOrchestrationV2Shell(input).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, eventStore),
          Effect.provideService(ThreadManagement.ThreadManagementService, {
            listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
            listActiveShellIndex: () => Effect.succeed([]),
            readShellSnapshot: () =>
              Effect.succeed(
                Effect.succeed({
                  schemaVersion: 2,
                  snapshotSequence: afterFiltered,
                  threads: [],
                  archivedThreads: [],
                }),
              ),
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          Effect.provideService(ProjectStore.ProjectStoreV2, {
            listShells: () => Effect.succeed([]),
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Effect.provideService(ProjectService.ProjectService, {
            getShell: () => Effect.succeedSome(project),
          } as unknown as ProjectService.ProjectService["Service"]),
          Effect.provideServiceEffect(
            ProjectEnrichment.ProjectEnrichmentService,
            PubSub.unbounded().pipe(
              Effect.tap(PubSub.shutdown),
              Effect.map(
                (changes) =>
                  ({
                    subscribeChanges: PubSub.subscribe(changes),
                  }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
              ),
            ),
          ),
        );

      // 1. 900 filtered subagent events emit only a verified synchronized marker at 10,900.
      const firstResume = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(firstResume, [
        { kind: "synchronized", throughSequence: 10_900, eventLogId: store.eventLogId },
      ]);

      // Idle resume at highWater omits throughSequence.
      const idleResume = Array.from(
        yield* runShell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(idleResume, [{ kind: "synchronized", eventLogId: store.eventLogId }]);

      // Full snapshot omits throughSequence on synchronized (snapshot already carries snapshotSequence).
      const fullSnapshot = Array.from(
        yield* runShell({
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        fullSnapshot.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind })),
        [{ kind: "snapshot" }, { kind: "synchronized", eventLogId: store.eventLogId }],
      );

      // Old client omitting requestCompletionMarker receives no synchronized marker.
      const legacyClient = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
        }),
      );
      assert.deepEqual(legacyClient, []);

      // 2. 101 more events push the gap from baseline to 1,001 (> 1,000), including one visible delta.
      const visible = yield* insertProject();
      const afterSecondGap = yield* insertFilteredSubagentMessages(100);
      assert.equal(afterSecondGap, 11_001);
      yield* seedReplay(store, afterFiltered, afterSecondGap);

      // Resuming from the certified 10,900 delivers the visible delta strictly before synchronized(11,001).
      const secondResume = Array.from(
        yield* runShell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        secondResume.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: 11_001, eventLogId: store.eventLogId },
        ],
      );

      // Without the advanced cursor, baseline (10,000) would now be refused with snapshot-required.
      const staleResume = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(staleResume, [{ kind: "snapshot-required" }]);

      // 3. A mid-replay projection failure fails the stream and never emits synchronized.
      const runFailingReplay = (afterSequence: number) =>
        Effect.gen(function* () {
          const emittedBeforeFailure: Array<unknown> = [];
          const exit = yield* subscribeOrchestrationV2Shell({
            afterSequence,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }).pipe(
            Effect.flatMap((stream) =>
              stream.pipe(
                Stream.tap((item) =>
                  Effect.sync(() => {
                    emittedBeforeFailure.push(item);
                  }),
                ),
                Stream.runDrain,
              ),
            ),
            Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
              ...store,
              streamProjectedApplicationEvents: () => Stream.empty,
            }),
            Effect.provideService(ThreadManagement.ThreadManagementService, {
              listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
            } as unknown as ThreadManagement.ThreadManagementService["Service"]),
            Effect.provideService(ProjectStore.ProjectStoreV2, {
              listShells: () => Effect.succeed([]),
            } as unknown as ProjectStore.ProjectStoreV2["Service"]),
            Effect.provideService(ProjectService.ProjectService, {
              getShell: () => Effect.fail("project read failed"),
            } as unknown as ProjectService.ProjectService["Service"]),
            Effect.provideServiceEffect(
              ProjectEnrichment.ProjectEnrichmentService,
              PubSub.unbounded().pipe(
                Effect.map(
                  (changes) =>
                    ({
                      subscribeChanges: PubSub.subscribe(changes),
                    }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
                ),
              ),
            ),
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.deepEqual(emittedBeforeFailure, []);
        });
      yield* runFailingReplay(afterFiltered);

      // 4. Changed-key replay (> 1,000 events in ShellChangeLog) certifies throughSequence on
      //    both visible+filtered and all-filtered/empty replays, and never on failed or evicted resumes.
      const publishRange = (fromExclusive: number, throughInclusive: number) =>
        store
          .readApplicationEvents({
            afterSequence: fromExclusive,
            throughSequence: throughInclusive,
          })
          .pipe(Stream.runCollect, Effect.flatMap(store.publishCommitted));
      yield* publishRange(baseline - 1, afterSecondGap);

      const changesWithVisible = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        changesWithVisible.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: afterSecondGap, eventLogId: store.eventLogId },
        ],
      );

      // Changed-key replay mid-projection failure never emits synchronized.
      yield* runFailingReplay(baseline);

      // Purely filtered > 1,000-event changed-key replay emits only synchronized(throughSequence).
      const afterLongFiltered = yield* insertFilteredSubagentMessages(1_050);
      yield* publishRange(afterSecondGap, afterLongFiltered);
      const changesAllFiltered = Array.from(
        yield* runShell({
          afterSequence: afterSecondGap,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(changesAllFiltered, [
        { kind: "synchronized", throughSequence: afterLongFiltered, eventLogId: store.eventLogId },
      ]);

      // The same 900-message gap fits in the ring but exceeds the 8 MiB replay budget.
      const oversizeAfter = afterLongFiltered - 900;
      const recent = new RecentEvents(oversizeAfter);
      const text = "x".repeat(10 * 1024);
      recent.publish(
        store.recent
          .all(oversizeAfter, afterLongFiltered)!
          .map((entry) =>
            "event" in entry && entry.event.type === "message.updated"
              ? { ...entry, event: { ...entry.event, payload: { ...entry.event.payload, text } } }
              : entry,
          ),
      );
      assert.lengthOf(recent.all(oversizeAfter, afterLongFiltered)!, 900);
      const oversizeStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
        ...store,
        streamProjectedApplicationEvents: () => Stream.empty,
        recent,
      };
      const oversizeCovered = Array.from(
        yield* runShell(
          {
            afterSequence: oversizeAfter,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
          oversizeStore,
        ),
      );
      assert.deepEqual(oversizeCovered, [
        { kind: "synchronized", throughSequence: afterLongFiltered, eventLogId: store.eventLogId },
      ]);
      const oversizeRefused = yield* runShell(
        { afterSequence: oversizeAfter, httpSnapshotFallback: true, requestCompletionMarker: true },
        { ...oversizeStore, shellChangesAfter: () => Effect.undefined },
      );
      assert.deepEqual(Array.from(oversizeRefused), [{ kind: "snapshot-required" }]);

      // Evicting the cursor from ShellChangeLog (> 50 distinct keys) forces snapshot-required or an
      // authoritative snapshot without throughSequence.
      const evictedHead = yield* sql.withTransaction(
        Effect.gen(function* () {
          let last = afterLongFiltered;
          for (let index = 0; index < 51; index++) {
            const evictProjectId = ProjectId.make(`project:evict:${index}`);
            const version = nextVersion++;
            const [row] = yield* sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${`filtered-replay:evict:${version}`}, 'project', ${evictProjectId}, 0,
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId: evictProjectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `;
            last = row!.sequence;
          }
          return last;
        }),
      );
      yield* publishRange(afterLongFiltered, evictedHead);
      const evictedRefused = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(evictedRefused, [{ kind: "snapshot-required" }]);
      const evictedSnapshot = Array.from(
        yield* runShell({
          afterSequence: baseline,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        evictedSnapshot.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind })),
        [{ kind: "snapshot" }, { kind: "synchronized", eventLogId: store.eventLogId }],
      );
      // The client has already seen the last event, but its save was refused.
      const cursor = yield* store.latestApplicationSequence;
      const live = yield* runShell(
        { afterSequence: cursor, httpSnapshotFallback: true, requestCompletionMarker: true },
        {
          ...store,
          streamProjectedApplicationEvents: () =>
            Stream.suspend(() => {
              store.recent.invalidate(subagentId);
              return Stream.never;
            }),
        },
      );
      assert.equal(live.at(-1)?.kind, "snapshot-required");
      assert.deepEqual(
        Array.from(
          yield* runShell({
            afterSequence: cursor,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }),
        ),
        [{ kind: "snapshot-required" }],
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const at = DateTime.makeUnsafe("2026-10-31T00:00:00.000Z");
    const owner = { threadId, runId: null, nodeId: null, createdAt: at, updatedAt: at };
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    const live: ReadonlyArray<OrchestrationV2StoredEvent> = freeze([
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:message"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: messageId,
            role: "assistant",
            text: "Done",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
          },
        },
      },
      {
        sequence: 2,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:reply"),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: TurnItemId.make("item:shared-live:reply"),
            type: "assistant_message",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            status: "completed",
            messageId,
            text: "Done",
            streaming: false,
            startedAt: at,
            completedAt: at,
          },
        },
      },
    ] as ReadonlyArray<OrchestrationV2StoredEvent>);
    const stringify = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(JSON, "stringify")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    // The EventSink hands every subscriber the same projected objects.
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(live),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);

    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    const reply = deduped![1];
    assert.deepInclude(reply?.kind === "event" ? reply.event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    // The live buffer sizes each shared item once, not once per subscriber.
    assert.lengthOf(
      stringify.mock.calls.filter(([value]) => value?.kind === "event"),
      live.length,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("a thread subscription that reads a corrupt database reports the recovery advice", () =>
  Effect.gen(function* () {
    const cause = Object.assign(new Error("database disk image is malformed"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 11,
    });
    const error = yield* subscribeOrchestrationV2Thread({
      threadId: ThreadId.make("thread-corrupt"),
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: (threadId) =>
            Effect.fail(
              new Orchestrator.OrchestratorProjectionError({
                threadId,
                cause: new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause) }),
              }),
            ),
        }),
      ),
      Effect.flip,
    );
    assert.include(error.message, "SQLITE_CORRUPT");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell enrichment loads only projects at refreshed workspace roots", () =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.make;
    const changes = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
    const at = "2026-10-27T00:00:00.000Z";
    const workspaceRoot = "/tmp/enrichment-refresh";
    const ids = Array.from({ length: 64 }, (_, index) =>
      ProjectId.make(`project:enrichment:${index}`),
    );
    for (const [index, projectId] of ids.entries()) {
      yield* projects.apply({
        sequence: index + 1,
        eventId: EventId.make(`event:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: projectId,
          workspaceRoot: index < 2 ? workspaceRoot : `${workspaceRoot}/${index}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
    }

    const rowsRead: Array<number> = [];
    const unresolved = {
      repositoryIdentity: null,
      faviconPath: null,
      repositoryIdentityResolved: false,
    };
    const stream = yield* subscribeOrchestrationV2Shell({
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        listActiveSubagentThreadIds: () => Effect.succeed([]),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        ...projects,
        listShells: (options) =>
          projects
            .listShells(options)
            .pipe(Effect.tap((rows) => Effect.sync(() => rowsRead.push(rows.length)))),
      }),
      Effect.provideService(
        ProjectService.ProjectService,
        {} as ProjectService.ProjectService["Service"],
      ),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(changes),
        getAvailable: () => Effect.succeed(unresolved),
      } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    const [refresh] = yield* stream.pipe(
      Stream.tap((item) =>
        item.kind === "synchronized"
          ? PubSub.publish(changes, {
              workspaceRoot,
              repositoryIdentityResolved: true,
              enrichment: { ...unresolved, repositoryIdentityResolved: true },
            }).pipe(Effect.andThen(TestClock.adjust("25 millis")))
          : Effect.void,
      ),
      Stream.filter((item) => item.kind === "snapshot"),
      Stream.take(1),
      Stream.runCollect,
    );
    assert.isDefined(refresh);
    assert.deepEqual(
      refresh.snapshot.projects.map((project) => project.id),
      ids.slice(0, 2),
    );
    assert.deepEqual(refresh.resolvedRepositoryIdentityRoots, [workspaceRoot]);
    assert.deepEqual(rowsRead, [64, 2], "startup and refresh project rows read");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell snapshots omit idle children and older settled threads only on request", () =>
  Effect.gen(function* () {
    const shell = (
      id: string,
      parent: string | null,
      activityRunStatus: "running" | null,
      settledDaysAgo: number | null = null,
    ) =>
      ({
        id: ThreadId.make(id),
        projectId: "project",
        archivedAt: null,
        status: activityRunStatus ?? "completed",
        activityRunStatus,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        settledOverride: settledDaysAgo === null ? null : "settled",
        settledAt:
          settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * 86_400_000),
        lineage: {
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          relationshipToParent: parent === null ? null : "subagent",
          rootThreadId: ThreadId.make(parent ?? id),
        },
      }) as unknown as OrchestrationV2ThreadShell;
    const threads = [
      shell("parent", null, null),
      shell("idle", "parent", null),
      shell("live", "parent", "running"),
      ...Array.from({ length: 25 }, (_, index) => shell(`recent-${index}`, null, null, 1)),
      shell("old", null, null, 30),
      shell("remote-parent", null, null, 40),
      shell("remote-child-parent", "parent", null),
    ];
    const firstSnapshot = (input: {
      readonly omitIdleSubagents?: boolean;
      readonly omitOlderSettled?: boolean;
    }) =>
      subscribeOrchestrationV2Shell(input).pipe(
        Effect.flatMap((stream) => stream.pipe(Stream.take(1), Stream.runCollect)),
        Effect.map(([item]) => (item?.kind === "snapshot" ? item.snapshot : null)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveShellIndex: () =>
            Effect.succeed(
              threads.map((thread) => ({
                ...thread,
                pinnedAt: null,
                snoozedUntil: null,
                mayBeLive: thread.activityRunStatus !== null,
                hasRemoteTasks: thread.id.startsWith("remote-"),
              })),
            ),
          readShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.succeed(
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: threads.filter(
                  (thread) => options?.threadIds?.includes(thread.id) ?? true,
                ),
                archivedThreads: [],
              }),
            ),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedNone,
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const recent = threads.slice(3, 28).map((thread) => thread.id);
    const full = yield* firstSnapshot({});
    assert.deepEqual(
      full?.threads.map((thread) => thread.id),
      threads.map((thread) => thread.id),
    );
    assert.isUndefined(full?.olderSettled);
    const withoutChildren = yield* firstSnapshot({ omitIdleSubagents: true });
    assert.deepEqual(
      withoutChildren?.threads.map((thread) => thread.id),
      ["parent", "live", ...recent, "old", "remote-parent", "remote-child-parent"],
    );
    // A linked environment's clients nest its task under its parent, so that parent stays: an
    // older settled thread or an idle subagent.
    const withoutOld = yield* firstSnapshot({ omitIdleSubagents: true, omitOlderSettled: true });
    assert.deepEqual(
      withoutOld?.threads.map((thread) => thread.id),
      ["parent", "live", ...recent, "remote-parent", "remote-child-parent"],
    );
    assert.deepEqual(withoutOld?.olderSettled?.counts, [
      { projectId: ProjectId.make("project"), count: 2 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  McpProviderSessions.layer,
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-route-test")),
  }),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WebhookNotifications.WebhookNotifications)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: "/unused",
    supported: true,
  }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({ removeRpcClient: () => Effect.void }),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(CheckpointStore.CheckpointStore)({
    prepareProjectCheckpoint: () => Effect.void,
  }),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.succeed(
    InferenceDiscovery.InferenceDiscovery,
    InferenceDiscovery.InferenceDiscovery.of({ discover: () => Effect.die("unused") }),
  ),
  Layer.mock(LocalEngineManager.LocalEngineManager)({}),
  Layer.succeed(
    InferenceImageChecks.InferenceImageChecks,
    InferenceImageChecks.InferenceImageChecks.of({ check: () => Effect.die("unused") }),
  ),
  Layer.succeed(
    InferenceRequests.InferenceRequestLog,
    InferenceRequests.InferenceRequestLog.of({
      record: () => Effect.void,
      summarize: () => Effect.die("unused"),
      latestForThread: () => Effect.succeed(null),
    }),
  ),
  Layer.succeed(
    InferenceServerRegistry.InferenceServerRegistry,
    InferenceServerRegistry.InferenceServerRegistry.of({
      current: Effect.succeed([]),
      streamChanges: Stream.empty,
      refresh: () => Effect.succeed([]),
      publishGatewayQueue: () => Effect.void,
    }),
  ),
  Layer.succeed(
    InferenceStops.InferenceStops,
    InferenceStops.InferenceStops.of({
      record: () => Effect.void,
      latest: () => Effect.succeed(null),
      refusesRetry: () => Effect.succeed(false),
    }),
  ),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(AgentMcpServers.AgentMcpServers)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
    recent: new RecentEvents(0),
    eventLogId: "test-log",
    holdsCursor: () => true,
  }),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(ContentTranslationService.ContentTranslationService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceMonitor.ResourceMonitor)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Workflows.layerDisabled,
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(ThreadWorktreeRestore)({ refusal: () => Effect.undefined }),
  Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  FeatureFlags.layerTest(),
);

const layerConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "", framed: false },
  { subject: "desktop-bootstrap", extensions: "", framed: true },
  { subject: "one-time-token", extensions: "permessage-deflate", framed: false },
  { subject: "cloud-connect", extensions: "permessage-deflate", framed: false },
])(
  "negotiates compression for $subject sessions (framed=$framed)",
  ({ subject, extensions, framed }) =>
    Effect.gen(function* () {
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ServerBrowser.ServerBrowser)({
          profileReporter: Effect.succeed(() => Effect.void),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("compression-test"),
              subject,
              method: "bearer-access-token",
              scopes: [],
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "compression-test",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () => Effect.void,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-policy-test")),
        }),
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.fail(
              new VcsProcessSpawnError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                cause: "No VCS commands in the compression fixture",
              }),
            ),
        }),
        ProviderInstallationGate.layer,
        FetchHttpClient.layer,
      );
      const context = yield* Layer.build(
        HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
              websocket: { perMessageDeflate: true },
            }),
          ),
          Layer.provide(services),
          Layer.provide(layerConfigSources),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}${framed ? `&${SOCKET_FRAME_PARTS_QUERY_PARAM}=1` : ""}`,
              {
                origin: "t3code://app",
              },
            ),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
          }),
      );
      assert.equal(socket.extensions, extensions);
    }).pipe(Effect.scoped),
);

it.effect.each([
  "pending",
  "cached",
  "omit-keybindings",
  "expired-editors",
  "direct-pending",
  "direct-cached",
  "direct-settled",
  "direct-reversed-completion",
  "direct-failed",
  "direct-interrupted",
] as const)(
  "%s endpoint discovery preserves initial config and updates through discovery and ACK",
  (discovery) =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const settings = yield* ServerSettings.ServerSettingsService;
      const keybindingsSubscribed = yield* Deferred.make<void>();
      const settingsSubscribed = yield* Deferred.make<void>();
      const keybindingsChanges = keybindings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
      );
      const settingsChanges = settings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
      );
      const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
      const discoveryStarted = yield* Deferred.make<void>();
      const finishDiscovery = yield* Deferred.make<void>();
      const remoteDiscoveryStarted = yield* Deferred.make<void>();
      const finishRemoteDiscovery = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const omitKeybindings = discovery === "omit-keybindings";
      const direct = discovery.startsWith("direct-");
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const fresherBound = [
        ...bound,
        { kind: "lan" as const, httpBaseUrl: "http://192.168.1.20:3773/" },
      ];
      const tailnet = { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" };
      const endpoints = [...bound, tailnet];
      const mergedEndpoints = [...fresherBound, tailnet];
      const directStarted = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const directStopped = yield* Deferred.make<void>();
      const availableStarted = yield* Deferred.make<void>();
      const finishAvailable = yield* Deferred.make<void>();
      let resolveAvailableCalls = 0;
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          // An expired cache answers stale at once; only the settled read sees its refresh.
          resolveAvailableEditors: () =>
            Deferred.succeed(discoveryStarted, undefined).pipe(
              Effect.andThen(
                discovery === "expired-editors" ? Effect.void : Deferred.await(finishDiscovery),
              ),
              Effect.as(discovery === "expired-editors" ? [] : (["file-manager"] as const)),
            ),
          resolveSettledAvailableEditors: () =>
            Deferred.await(finishDiscovery).pipe(Effect.as(["file-manager"] as const)),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(InferenceRequests.InferenceRequestLog)({}),
        Layer.mock(InferenceStops.InferenceStops)({}),
        Layer.mock(InferenceImageChecks.InferenceImageChecks)({}),
        Layer.mock(InferenceDiscovery.InferenceDiscovery)({}),
        Layer.mock(LocalEngineManager.LocalEngineManager)({}),
        Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          subscribeChanges: Effect.succeed(Stream.never),
          resolve: () =>
            Deferred.succeed(remoteDiscoveryStarted, undefined).pipe(
              Effect.andThen(
                discovery === "cached" || direct
                  ? Effect.void
                  : Deferred.await(finishRemoteDiscovery),
              ),
              Effect.as({ targets, unavailableReasons: [] }),
            ),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () =>
            Effect.suspend(() => {
              resolveAvailableCalls += 1;
              return discovery === "direct-reversed-completion"
                ? Deferred.succeed(availableStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishAvailable)),
                    Effect.as(bound),
                  )
                : Effect.succeed(discovery === "direct-cached" ? endpoints : bound);
            }),
          resolve: () =>
            direct
              ? Deferred.succeed(directStarted, undefined).pipe(
                  Effect.andThen(
                    discovery === "direct-cached" || discovery === "direct-settled"
                      ? Effect.void
                      : discovery === "direct-reversed-completion"
                        ? Deferred.await(availableStarted)
                        : Deferred.await(finishDirect),
                  ),
                  Effect.andThen(
                    discovery === "direct-failed"
                      ? Effect.die("probe failed")
                      : Effect.succeed(
                          discovery === "direct-reversed-completion" ? mergedEndpoints : endpoints,
                        ),
                  ),
                  Effect.tap(() =>
                    discovery === "direct-reversed-completion"
                      ? Deferred.succeed(finishAvailable, undefined)
                      : Effect.void,
                  ),
                  Effect.onExit(() => Deferred.succeed(directStopped, undefined)),
                )
              : Effect.succeed(bound),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("config-test"),
            label: "Config test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false, fileAttachments: { maxUploadBytes: 50 } },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "config-test-session",
            }),
        }),
        // Signal subscription on either accessor so the test also fails, rather
        // than hangs, against a handler that subscribes after the snapshot.
        Layer.succeed(Keybindings.Keybindings, {
          ...keybindings,
          streamChanges: Stream.unwrap(keybindingsChanges),
          subscribeChanges: keybindingsChanges,
        }),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          ...settings,
          streamChanges: Stream.unwrap(settingsChanges),
          subscribeChanges: settingsChanges,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("config-test"),
              subject: "config-test",
              method: "browser-session-cookie",
              scopes: [],
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
            direct ? { maxUploadBytes: 2_000, tailscalePeer: true } : undefined,
          ).pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: omitKeybindings ? { omitKeybindings: true } : {},
        headers: Headers.empty,
      });
      yield* Deferred.await(discoveryStarted);
      assert.isTrue(yield* Deferred.isDone(remoteDiscoveryStarted));

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.isTrue(snapshot.config.threadReadsOverSocket);
      assert.deepEqual(snapshot.config.availableEditors, []);
      // Only the socket's own route raises the limit the environment advertises.
      assert.deepEqual(
        snapshot.config.environment.capabilities.fileAttachments,
        direct ? { maxUploadBytes: 2_000, tailscalePeer: true } : { maxUploadBytes: 50 },
      );
      assert.deepEqual(
        snapshot.config.remoteOpenTargets,
        discovery === "cached" || direct ? targets : [],
      );
      // A deferred probe is "not known yet", which clients must not show as "no SSH route".
      assert.equal(snapshot.config.remoteOpenStatus?.resolved, discovery === "cached" || direct);
      assert.deepEqual(
        snapshot.config.directEndpoints,
        discovery === "direct-reversed-completion"
          ? mergedEndpoints
          : discovery === "direct-cached" || discovery === "direct-settled"
            ? endpoints
            : bound,
      );
      if (discovery === "direct-settled") {
        assert.equal(resolveAvailableCalls, 0);
      }
      assert.isFalse(snapshot.config.settings.defaultAutoPull);
      assert.deepEqual(snapshot.config.keybindings, omitKeybindings ? [] : initialKeybindings);
      // Upstream clients require this key; the fork's own contracts dropped it, so the payload
      // is pinned here: always present, always inert.
      const { logsDirectoryPath, ...observabilityFlags } = snapshot.config.observability;
      assert.equal(typeof logsDirectoryPath, "string");
      assert.deepEqual(observabilityFlags, {
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      });
      const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
      const duringAck = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+y",
        command: "terminal.toggle",
      });
      yield* acknowledge;
      if (!omitKeybindings) yield* Deferred.await(keybindingsSubscribed);
      yield* Deferred.await(settingsSubscribed);

      // Later updates expose a dropped buffered event as a value mismatch, not a timeout.
      const latestSettings = yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const latestKeybindings = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+z",
        command: "terminal.split",
      });
      const expectedSettings = [duringDiscovery, latestSettings].map((value) =>
        ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
      );
      const expectedKeybindings = omitKeybindings
        ? []
        : [duringAck.keybindings, latestKeybindings.keybindings];
      // The two sources can interleave, but each must retain its own publication order.
      const expectedUpdateCount = expectedSettings.length + expectedKeybindings.length;
      for (let i = 0; i < expectedUpdateCount; i++) {
        const event = yield* Queue.take(responses);
        if (event.type === "settingsUpdated") {
          assert.deepEqual(event.payload.settings, expectedSettings.shift());
        } else {
          assert.equal(event.type, "keybindingsUpdated");
          if (event.type !== "keybindingsUpdated")
            return yield* Effect.die("Unexpected config event");
          assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
          assert.deepEqual(event.payload.issues, []);
        }
        yield* acknowledge;
      }
      assert.isEmpty(expectedSettings);
      assert.isEmpty(expectedKeybindings);
      if (discovery === "pending") {
        yield* Deferred.await(remoteDiscoveryStarted);
        yield* Deferred.succeed(finishRemoteDiscovery, undefined);
        const resolved = yield* Queue.take(responses);
        assert.equal(resolved.type, "snapshot");
        if (resolved.type !== "snapshot") return yield* Effect.die("Missing remote targets");
        assert.deepEqual(resolved.config.remoteOpenTargets, targets);
        assert.deepEqual(
          resolved.config.settings,
          ServerSettings.redactServerSettingsForClient(latestSettings, { secretReferences: true }),
        );
        assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
        yield* acknowledge;
      }
      if (direct) {
        yield* Deferred.await(directStarted);
        if (discovery === "direct-pending") {
          yield* Deferred.succeed(finishDirect, undefined);
          const resolved = yield* Queue.take(responses);
          assert.equal(resolved.type, "snapshot");
          if (resolved.type !== "snapshot") return yield* Effect.die("Missing direct endpoints");
          assert.deepEqual(resolved.config.directEndpoints, endpoints);
          assert.deepEqual(
            resolved.config.settings,
            ServerSettings.redactServerSettingsForClient(latestSettings, {
              secretReferences: true,
            }),
          );
          assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
          yield* acknowledge;
        } else if (discovery === "direct-failed") {
          yield* Deferred.succeed(finishDirect, undefined);
          yield* Deferred.await(directStopped);
          yield* settings.updateSettings({ defaultAutoPull: false });
          const event = yield* Queue.take(responses);
          assert.equal(event.type, "settingsUpdated");
          yield* acknowledge;
        }
      }
      yield* Deferred.succeed(finishDiscovery, undefined);
      const resolvedEditors = yield* Queue.take(responses);
      assert.equal(resolvedEditors.type, "snapshot");
      if (resolvedEditors.type !== "snapshot") return yield* Effect.die("Missing editors");
      assert.deepEqual(resolvedEditors.config.availableEditors, ["file-manager"]);
      assert.equal(resolvedEditors.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(
        resolvedEditors.config.keybindings,
        omitKeybindings ? [] : latestKeybindings.keybindings,
      );
      yield* acknowledge;
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
      if (direct) yield* Deferred.await(directStopped);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect("access changes made while the snapshot loads reach the client after it", () =>
  Effect.gen(function* () {
    const pairingChanges = yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
    const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
    const subscribed = yield* Queue.unbounded<void>();
    const subscribe = <A>(changes: PubSub.PubSub<A>) =>
      Stream.unwrap(
        PubSub.subscribe(changes).pipe(
          Effect.tap(() => Queue.offer(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      );
    const revokedElsewhere = AuthSessionId.make("revoked-elsewhere");
    const responses = yield* Queue.unbounded<AuthAccessStreamEvent>();
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as AuthAccessStreamEvent),
              {
                discard: true,
              },
            )
          : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("current"),
            subject: "current",
            method: "browser-session-cookie",
            scopes: [],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.merge(RpcAuthorization.layer([AuthAccessReadScope])),
          Layer.provide(
            Layer.mergeAll(
              layerUnusedConfigRpcServices,
              Layer.mock(ExternalLauncher.ExternalLauncher)({}),
              Layer.mock(ProviderRegistry.ProviderRegistry)({}),
              Layer.mock(UsageLimitSources.UsageLimitSources)({}),
              Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
              Layer.mock(DirectEndpoints.DirectEndpoints)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/unused",
              }),
              Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-policy-test")),
              }),
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                listPairingLinks: () => Effect.succeed([]),
                listConnectDevices: () => Effect.succeed([]),
                // Another client revokes a session after the snapshot read it.
                listClientSessions: () =>
                  PubSub.publish(sessionChanges, {
                    type: "clientRemoved",
                    sessionId: revokedElsewhere,
                  }).pipe(Effect.as([])),
              }),
              Layer.mock(PairingGrantStore.PairingGrantStore)({
                streamChanges: subscribe(pairingChanges),
              }),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "auth-access-test",
                legacyCookieName: undefined,
                streamChanges: subscribe(sessionChanges),
              }),
            ),
          ),
        ),
      ),
    );
    const requestId = RpcMessage.RequestId("auth-access");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeAuthAccess,
      payload: {},
      headers: Headers.empty,
    });
    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    yield* server.write(0, { _tag: "Ack", requestId });
    yield* Queue.take(subscribed);
    yield* Queue.take(subscribed);

    // A later change arrives either way, so a dropped revocation fails as a mismatch.
    yield* PubSub.publish(pairingChanges, { type: "pairingLinkRemoved", id: "later" });
    const next = yield* Queue.take(responses);
    assert.deepEqual(next, {
      version: 1,
      revision: 2,
      type: "clientRemoved",
      payload: { sessionId: revokedElsewhere },
    });
    yield* server.write(0, { _tag: "Ack", requestId });
    assert.equal((yield* Queue.take(responses)).type, "pairingLinkRemoved");
    yield* server.write(0, { _tag: "Ack", requestId });

    // Device trust has no incremental event, so a change re-sends the whole snapshot.
    yield* PubSub.publish(pairingChanges, { type: "connectDevicesChanged" });
    assert.deepEqual(yield* Queue.take(responses), {
      version: 1,
      revision: 4,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
    });
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const snapshotFor = (cwd: string, checkedAt: string) => ({
      cwd,
      checkedAt,
      slashCommands: [{ name: `${cwd.slice(1)}-command` }],
      skills: [],
    });
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models: [],
      slashCommands: [{ name: "machine-command", description: "A machine command" }],
      skills: [
        {
          name: "machine-skill",
          description: "Machine skill",
          path: "/skills/machine-skill",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        snapshotFor("/a", "2026-10-25T00:00:00.000Z"),
        snapshotFor("/b", "2026-10-25T00:00:00.000Z"),
      ],
    };
    let scansCwd = true;
    let registryProviders: ReadonlyArray<ServerProvider> = [provider];
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const inferenceChanges = yield* Queue.unbounded<ReadonlyArray<InferenceServerSnapshot>>();
    const pulled = yield* Queue.unbounded<void>();
    const responses = yield* Queue.unbounded<unknown>();
    // Loading the settings is what makes the copies, so the first config must be read after it.
    const layerCopyingSettings = Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfigModule.ServerConfig;
        const settings = yield* ServerSettings.ServerSettingsService;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.dirname(settingsPath);
        return {
          ...settings,
          getSettings: fs
            .readDirectory(directory)
            .pipe(
              Effect.andThen(
                fs.writeFileString(
                  path.join(directory, "settings.unsupported-test.json"),
                  '{ "environmentName": "private-value" }',
                ),
              ),
              Effect.orDie,
              Effect.andThen(settings.getSettings),
            ),
        };
      }),
    ).pipe(Layer.provide(layerUnusedConfigRpcServices));
    const preparedCheckpoints = yield* Queue.unbounded<string>();
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const configRpcServices = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.succeed(McpProviderSessions.McpProviderSessions, mcpSessions),
      layerCopyingSettings,
      Layer.mock(CheckpointStore.CheckpointStore)({
        prepareProjectCheckpoint: (cwd) => Queue.offer(preparedCheckpoints, cwd),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveSettledAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
        resolveSettledFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.sync(() => registryProviders),
        streamChanges: Stream.fromQueue(providerChanges).pipe(
          Stream.tap(() => Queue.offer(pulled, undefined)),
        ),
        refresh: () => Effect.sync(() => registryProviders),
        refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
      }),
      Layer.mock(ProjectService.ProjectService)({
        workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.sync(() => [
          (scansCwd
            ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
            : { instanceId }) as never,
        ]),
        getInstance: () =>
          Effect.sync(
            () =>
              (scansCwd
                ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
                : { instanceId }) as never,
          ),
      }),
      Layer.mock(UsageLimitSources.UsageLimitSources)({
        current: Effect.succeed([]),
        streamChanges: Stream.make([]),
        refresh: Effect.void,
      }),
      Layer.mock(InferenceRequests.InferenceRequestLog)({}),
      Layer.mock(InferenceStops.InferenceStops)({}),
      Layer.mock(InferenceImageChecks.InferenceImageChecks)({}),
      Layer.mock(InferenceDiscovery.InferenceDiscovery)({}),
      Layer.mock(LocalEngineManager.LocalEngineManager)({}),
      Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
        current: Effect.succeed([]),
        streamChanges: Stream.concat(Stream.make([]), Stream.fromQueue(inferenceChanges)),
      }),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
        subscribeChanges: Effect.succeed(Stream.never),
        resolve: () => Effect.succeed({ targets: [], unavailableReasons: [] }),
      }),
      Layer.mock(DirectEndpoints.DirectEndpoints)({
        resolve: () => Effect.succeed([]),
        resolveAvailable: () => Effect.succeed([]),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-test"),
          label: "Config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
    );
    const makeServer = Effect.fnUntraced(function* (scopes: ReadonlyArray<AuthEnvironmentScope>) {
      return yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (value) => Queue.offer(responses, value), {
                  discard: true,
                })
              : response._tag === "Exit" && response.exit._tag === "Success"
                ? Queue.offer(responses, response.exit.value)
                : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("config-test"),
              subject: "config-test",
              method: "browser-session-cookie",
              scopes,
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(configRpcServices)),
        ),
      );
    });
    const server = yield* makeServer([AuthOrchestrationReadScope, AuthSettingsWriteScope]);
    const configRequest = RpcMessage.RequestId("config");
    yield* server.write(0, {
      _tag: "Request",
      id: configRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true },
      headers: Headers.empty,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.deepEqual(
      snapshot.config.unsupportedSettings?.map(({ settings }) => settings),
      [["environmentName"]],
    );
    assert.notInclude(JSON.stringify(snapshot), "private-value");
    assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
    // The cwd snapshot the client fetches carries the catalog, so only command names are sent.
    assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
    assert.deepEqual(snapshot.config.providers[0]?.skills, [
      { name: "machine-skill", path: "/skills/machine-skill", enabled: true },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    // A rescan that only touches a snapshot sends nothing; the next real change does.
    yield* Queue.offer(providerChanges, [
      { ...provider, workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")] },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    // Late /usage-limits discovery still reaches the client, so it refetches its cwd snapshot.
    yield* Queue.offer(providerChanges, [
      {
        ...provider,
        status: "warning",
        slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const update = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (update.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.equal(update.payload.providers[0]?.status, "warning");
    assert.isUndefined(update.payload.providers[0]?.workspaceSnapshots);
    assert.deepEqual(update.payload.providers[0]?.slashCommands, [
      { name: "machine-command" },
      { name: USAGE_LIMITS_COMMAND.name },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    // A replacement that cannot scan a cwd sends its full machine catalog.
    scansCwd = false;
    yield* Queue.offer(providerChanges, [{ ...provider, status: "warning" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const replaced = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (replaced.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.deepEqual(replaced.payload.providers[0]?.slashCommands, provider.slashCommands);
    assert.deepEqual(replaced.payload.providers[0]?.skills, provider.skills);
    assert.deepEqual(replaced.payload.inferenceServers, []);

    // A probed inference server rides the same event, with the providers it pairs with.
    const rtx: InferenceServerSnapshot = {
      id: InferenceServerId.make("rtx"),
      displayName: "rtx",
      baseUrl: "http://rtx.test:8888/v1",
      enabled: true,
      status: "ready",
      checkedAt: "2026-10-25T00:00:00.000Z",
      models: [{ id: "GLM-5.3-Flash", servedContextWindow: 813056 }],
    };
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    yield* Queue.offer(inferenceChanges, [rtx]);
    yield* TestClock.adjust("1 second");
    const probed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (probed.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.deepEqual(probed.payload.inferenceServers, [rtx]);
    assert.equal(probed.payload.providers[0]?.status, "warning");

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: "/b", workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(
      refreshed.providers.map((entry) => [entry.workspaceSnapshots, entry.slashCommands]),
      [[[snapshotFor("/b", "2026-10-25T00:00:00.000Z")], []]],
    );
    // A failed scan still gives a client without the machine catalog its commands.
    scansCwd = true;
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-failed-scan"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/c",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
      },
      headers: Headers.empty,
    });
    const fallback = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(fallback.providers[0]?.workspaceSnapshots, [
      {
        cwd: "/c",
        checkedAt: provider.checkedAt,
        slashCommands: provider.slashCommands,
        slashCommandsPending: true,
        skills: provider.skills,
      },
    ]);
    yield* server.write(0, { _tag: "Interrupt", requestId: configRequest, interruptors: [] });

    // A client that takes digests and deltas, against a catalog of over 200 KB.
    const heavy: ServerProvider = {
      ...provider,
      slashCommands: [
        ...Array.from({ length: 250 }, (_, index) => ({
          name: `command-${index}`,
          description: "d".repeat(400),
        })),
        { name: "compact", description: "Compact the conversation" },
      ],
      skills: Array.from({ length: 200 }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(500),
        path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
        enabled: true,
      })),
    };
    registryProviders = [heavy];
    const lightRequest = RpcMessage.RequestId("light-config");
    yield* server.write(0, {
      _tag: "Request",
      id: lightRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
      },
      headers: Headers.empty,
    });
    const light = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (light.type !== "snapshot") return yield* Effect.die("Missing light snapshot");
    const digest = light.config.providers[0]?.catalogDigest;
    assert.isString(digest);
    assert.deepEqual(
      [light.config.providers[0]?.slashCommands, light.config.providers[0]?.skills],
      [[{ name: "compact" }], []],
    );
    // Budget for the first config a phone decodes: the catalog stays out of it.
    assert.isBelow(JSON.stringify(light.config.providers).length, 1024);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A probe that only restamps checkedAt sends nothing: the next push is the 00:10 one below.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:01:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");

    // A health check sends the provider without the lists the client already holds.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const delta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (delta.type !== "providerStatusDeltas") return yield* Effect.die("Expected provider deltas");
    assert.deepEqual(
      delta.payload.providers.map((entry) => [
        entry.checkedAt,
        entry.catalogDigest,
        entry.models,
        entry.slashCommands,
        entry.skills,
      ]),
      [["2026-10-25T00:10:00.000Z", digest, undefined, undefined, undefined]],
    );
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A backward checkedAt change is emitted immediately instead of being suppressed.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:09:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const backward = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (backward.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.equal(backward.payload.providers[0]?.checkedAt, "2026-10-25T00:09:00.000Z");
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A changed description changes the digest, so the client loads the lists again.
    yield* Queue.offer(providerChanges, [
      {
        ...heavy,
        checkedAt: "2026-10-25T00:20:00.000Z",
        skills: heavy.skills.map((skill, index) =>
          index === 0 ? { ...skill, description: "changed" } : skill,
        ),
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const redescribed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (redescribed.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.notEqual(redescribed.payload.providers[0]?.catalogDigest, digest);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A caller that only waits for a machine refresh gets no provider list back.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-omitted"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { workspaceSnapshotsOnDemand: true, omitProviders: true },
      headers: Headers.empty,
    });
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });

    // The cwd snapshot brings the lists the digest stands for, under the same digest.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-machine-catalog"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/b",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        omitProviders: true,
        machineCatalog: true,
      },
      headers: Headers.empty,
    });
    const loaded = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.equal(loaded.providers[0]?.catalogDigest, digest);
    assert.deepEqual(loaded.providers[0]?.slashCommands[0], { name: "command-0" });
    assert.deepEqual(loaded.providers[0]?.skills[0], {
      name: "skill-0",
      path: "/home/user/.claude/skills/skill-0/SKILL.md",
      enabled: true,
    });
    assert.lengthOf(loaded.providers[0]?.workspaceSnapshots ?? [], 1);
    yield* server.write(0, { _tag: "Interrupt", requestId: lightRequest, interruptors: [] });

    // The copies name a host path and its owner's settings: only who may change those hears of them.
    const readOnlyServer = yield* makeServer([AuthOrchestrationReadScope]);
    yield* readOnlyServer.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("read-only-config"),
      tag: WS_METHODS.subscribeServerConfig,
      payload: { workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true },
      headers: Headers.empty,
    });
    const readOnly = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (readOnly.type !== "snapshot") return yield* Effect.die("Missing read-only snapshot");
    assert.notProperty(readOnly.config, "unsupportedSettings");

    // Opening the composer prepares its folder's checkpoint; a manual rescan, or a session that
    // cannot start a turn, does not.
    const operatingServer = yield* makeServer([
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
    ]);
    for (const [rpc, id, fresh] of [
      [readOnlyServer, "read-only", false],
      [operatingServer, "rescan", true],
      [operatingServer, "composer", false],
    ] as const) {
      yield* rpc.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId(`prepare-${id}`),
        tag: WS_METHODS.serverRefreshProviders,
        payload: { instanceId, cwd: `/${id}`, workspaceSnapshotsOnDemand: true, fresh },
        headers: Headers.empty,
      });
      yield* Queue.take(responses);
    }
    assert.equal(yield* Queue.take(preparedCheckpoints), "/composer");
    assert.deepEqual(yield* Queue.clear(preparedCheckpoints), []);

    // Each stream below shares its queue with these, which would take its events.
    yield* readOnlyServer.write(0, {
      _tag: "Interrupt",
      requestId: RpcMessage.RequestId("read-only-config"),
      interruptors: [],
    });
    // Failed MCP servers name what the agents are set up with: only who manages providers sees them.
    const failure = { name: "docs", canDisable: true };
    const thread = ThreadId.make("thread-with-a-failed-server");
    yield* mcpSessions.reportStartup(thread, instanceId, "docs", failure);
    for (const [scope, listed] of [
      [AuthSettingsWriteScope, undefined],
      [AuthProvidersManageScope, ["docs"]],
    ] as const) {
      const rpc = yield* makeServer([AuthOrchestrationReadScope, scope]);
      const requestId = RpcMessage.RequestId(`mcp-failures-${scope}`);
      yield* rpc.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: { workspaceSnapshotsOnDemand: true, providerStatusDeltas: true },
        headers: Headers.empty,
      });
      const first = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
      if (first.type !== "snapshot") return yield* Effect.die("Missing snapshot");
      assert.deepEqual(
        first.config.providers[0]?.mcpStartupFailures?.map(({ name }) => name),
        listed && [...listed],
      );
      if (listed !== undefined) {
        yield* rpc.write(0, { _tag: "Ack", requestId });
        yield* mcpSessions.reportStartup(thread, instanceId, "docs", null);
        yield* Queue.offer(providerChanges, registryProviders);
        yield* Queue.take(pulled);
        yield* TestClock.adjust("1 second");
        const recovered = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
        if (recovered.type !== "providerStatusDeltas") return yield* Effect.die("Missing recovery");
        assert.notProperty(recovered.payload.providers[0], "mcpStartupFailures");
      }
      yield* rpc.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpProviderSessions.layer,
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a missing thread worktree gets its project's skills in the cwd snapshot", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfigModule.ServerConfig;
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const projectId = ProjectId.make("project:skills");
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-missing-worktree-project-",
    });
    const skillPath = path.join(workspaceRoot, ".claude", "skills", "finalize", "SKILL.md");
    yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
    yield* fileSystem.writeFileString(skillPath, "---\nname: finalize\n---\n");
    // Removed with `git worktree remove`; only the next turn start recreates it.
    const worktreePath = path.join(serverConfig.worktreesDir, "proj", "t3-6f94fb95");
    const thread = {
      id: ThreadId.make("thread:worktree"),
      projectId,
      archivedAt: null,
      worktreePath,
      branch: "t3/reply-ok",
    } as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: projectId,
      title: "proj",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
    } satisfies OrchestrationProjectShell;
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-07T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    // Like Claude's probe: project skills come from the scanned cwd, and a missing cwd is final.
    const scan = (cwd: string) =>
      fileSystem.exists(path.join(cwd, ".claude", "skills", "finalize", "SKILL.md")).pipe(
        Effect.orDie,
        Effect.map((found) => ({
          cwd,
          checkedAt: "2026-11-07T00:00:00.000Z",
          slashCommands: [],
          slashCommandsPending: false,
          skills: found
            ? [{ name: "finalize", path: path.join(cwd, ".claude/skills/finalize"), enabled: true }]
            : [],
        })),
      );
    const responses = yield* Queue.unbounded<unknown>();
    const sourcesStarted = yield* Deferred.make<void>();
    const providersStarted = yield* Deferred.make<void>();
    const releaseLimits = yield* Deferred.make<void>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
        refreshUsageLimits: () =>
          Deferred.succeed(providersStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLimits)),
          ),
        refreshWorkspaceSnapshot: (input) =>
          Effect.map(scan(input.scanCwd ?? input.cwd), (snapshot) => [
            { ...provider, workspaceSnapshots: [{ ...snapshot, cwd: input.cwd }] },
          ]),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.succeed([]),
        getInstance: () => Effect.succeed({ instanceId, snapshotForCwd: scan } as never),
      }),
      Layer.effect(ProjectService.ProjectService, ProjectService.make).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              readShellSnapshot: (options) =>
                Effect.succeed(
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 0,
                    threads: [thread].filter(
                      (candidate) =>
                        options?.worktreePath === undefined ||
                        candidate.worktreePath === options.worktreePath,
                    ),
                    archivedThreads: [],
                  } as never),
                ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome(project as never),
              findActiveByWorkspaceRoot: () => Effect.succeedNone,
            }),
            Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
            Layer.mock(WorkspacePaths.WorkspacePaths)({}),
            Layer.mock(EventSink.EventSinkV2)({}),
            IdAllocator.layer,
            Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({}),
            Layer.mock(ThreadCommandExecutor.ThreadCommandExecutor)({}),
          ),
        ),
      ),
      Layer.mock(UsageLimitSources.UsageLimitSources)({
        current: Effect.succeed([]),
        refresh: Deferred.succeed(sourcesStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseLimits)),
        ),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-policy-test")),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" && response.exit._tag === "Success"
            ? Queue.offer(responses, response.exit.value)
            : response._tag === "Exit"
              ? Queue.offer(responses, response.exit)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("worktree-skills-test"),
            subject: "worktree-skills-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services)),
      ),
    );

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: worktreePath, workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    const snapshot = refreshed.providers[0]?.workspaceSnapshots?.find(
      (candidate) => candidate.cwd === worktreePath,
    );
    assert.deepEqual(
      snapshot?.skills?.map((skill) => skill.name),
      ["finalize"],
      "the thread's removed worktree should list the project's skills",
    );

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("limits-only"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { limitsOnly: true },
      headers: Headers.empty,
    });
    yield* Deferred.await(sourcesStarted);
    yield* Deferred.await(providersStarted);
    yield* Deferred.succeed(releaseLimits, undefined);
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect(
  "worktree requests run a project's layout commands only for a session that may run commands",
  () =>
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const requested = Effect.fnUntraced(function* (scopes: ReadonlyArray<AuthEnvironmentScope>) {
        const seen: TaskFolders.ProjectCommandsNow[] = [];
        const exits = yield* Queue.unbounded<string>();
        const services = Layer.mergeAll(
          layerUnusedConfigRpcServices,
          Layer.mock(TaskFolders.TaskFolders)({
            createForProjectFolder: (_input, options) =>
              Effect.sync(() => seen.push(options.projectCommands)).pipe(
                Effect.as({ worktree: { path: "/repo-worktrees/feature", refName: "feature" } }),
              ),
            removeWorktree: (input) => Effect.sync(() => seen.push(input.projectCommands)),
          }),
          Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
            refreshStatus: () => Effect.die("unused"),
          }),
          Layer.mock(ExternalLauncher.ExternalLauncher)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
          Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
          Layer.mock(DirectEndpoints.DirectEndpoints)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
          Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
          Layer.mock(ServerEnvironment.ServerEnvironment)({}),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        );
        const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("worktree-test"),
                subject: "worktree-test",
                method: "browser-session-cookie",
                scopes: [...scopes],
              },
              browser,
              () => Effect.void,
              { secretReferences: true },
            ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
          ),
        );
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("create"),
          tag: WS_METHODS.vcsCreateWorktree,
          payload: { cwd: "/repo", refName: "main", newRefName: "feature", path: null },
          headers: Headers.empty,
        });
        assert.equal(yield* Queue.take(exits), "Success");
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("remove"),
          tag: WS_METHODS.vcsRemoveWorktree,
          payload: { cwd: "/repo", path: "/repo-worktrees/feature" },
          headers: Headers.empty,
        });
        assert.equal(yield* Queue.take(exits), "Success");
        return seen;
      }, Effect.scoped);

      assert.deepEqual(yield* requested([AuthSourceControlWriteScope]), [
        "request-not-permitted",
        "request-not-permitted",
      ]);
      assert.deepEqual(
        yield* requested([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
        ["permitted", "permitted"],
      );
      assert.deepEqual(yield* requested([AuthSourceControlWriteScope, AuthTerminalOperateScope]), [
        "permitted",
        "permitted",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "a project's layout command is approved only from a session that may use the terminal",
  () =>
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const projectId = ProjectId.make("project:layout");
      const approval = { kind: "create", command: "make worktree" } as const;
      const requested = Effect.fnUntraced(function* (scopes: ReadonlyArray<AuthEnvironmentScope>) {
        const recorded: unknown[] = [];
        const exits = yield* Queue.unbounded<string>();
        const services = Layer.mergeAll(
          layerUnusedConfigRpcServices,
          Layer.mock(TaskFolders.TaskFolders)({
            layoutCommands: () => Effect.succeed({ commands: [{ ...approval, approved: true }] }),
          }),
          Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({
            set: (input) => Effect.sync(() => void recorded.push(input)),
          }),
          Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
          Layer.mock(ExternalLauncher.ExternalLauncher)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
          Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
          Layer.mock(DirectEndpoints.DirectEndpoints)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
          Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
          Layer.mock(ServerEnvironment.ServerEnvironment)({}),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        );
        const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("layout-test"),
                subject: "layout-test",
                method: "browser-session-cookie",
                scopes: [...scopes],
              },
              browser,
              () => Effect.void,
              { secretReferences: true },
            ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
          ),
        );
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("approve"),
          tag: WS_METHODS.workspaceApproveLayoutCommands,
          payload: { projectId, approvals: [approval] },
          headers: Headers.empty,
        });
        return { exit: yield* Queue.take(exits), recorded };
      }, Effect.scoped);

      // Everything the broadest agent session holds, and every other scope short of the terminal.
      assert.deepEqual(yield* requested(mcpClientScopes("full-access")), {
        exit: "Failure",
        recorded: [],
      });
      assert.deepEqual(
        yield* requested(
          AuthEnvironmentScope.literals.filter((scope) => scope !== AuthTerminalOperateScope),
        ),
        { exit: "Failure", recorded: [] },
      );
      assert.deepEqual(yield* requested([AuthTerminalOperateScope]), {
        exit: "Success",
        recorded: [{ projectId, ...approval }],
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect("a gate script is set or changed only from a session that may use the terminal", () =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser.ServerBrowser;
    const stored = "test -f ready";
    const saved: Array<unknown> = [];
    const requested = Effect.fnUntraced(function* (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
      gateScript: string | null,
    ) {
      const exits = yield* Queue.unbounded<unknown>();
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(TaskFolders.TaskFolders)({}),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({
          upsert: (input, guard) =>
            saved.push([input.createdBy, input.createdFrom]) === 0 ||
            guard === undefined ||
            guard({ gateScript: stored } as never)
              ? Effect.succeed({ task: { gateScript: input.gateScript } } as never)
              : Effect.fail(new ScheduledTaskError({ message: "refused" })),
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      );
      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit"
            ? Queue.offer(
                exits,
                response.exit._tag === "Success" ? "saved" : Cause.squash(response.exit.cause),
              )
            : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("gate-test"),
              subject: "gate-test",
              method: "browser-session-cookie",
              scopes: [...scopes],
            },
            browser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("save"),
        tag: WS_METHODS.scheduledTasksUpsert,
        payload: {
          id: "task:gated",
          title: "Nightly",
          prompt: "Review",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project:gated",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          gateScript,
          // Claims an agent's thread, which only the server may say.
          createdBy: "agent",
          createdFrom: { threadId: "thread:forged" },
        },
        headers: Headers.empty,
      });
      return yield* Queue.take(exits);
    }, Effect.scoped);

    const operate = [AuthOrchestrationOperateScope];
    assert.include(yield* requested(operate, "rm -rf build"), {
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthTerminalOperateScope,
    });
    assert.equal(yield* requested(operate, stored), "saved");
    assert.equal(yield* requested(operate, null), "saved");
    assert.equal(yield* requested([...operate, AuthTerminalOperateScope], "rm -rf build"), "saved");
    assert.deepEqual(
      saved,
      Array.from({ length: 4 }, () => ["user", undefined]),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a thread's tools list scans its folder unless a limited link started it", () =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser.ServerBrowser;
    const instanceId = ProviderInstanceId.make("claude");
    const scannedFor = Effect.fnUntraced(function* (
      linkOrigin: OrchestrationV2LinkOrigin | undefined,
    ) {
      const scanned: Array<string> = [];
      const exits = yield* Queue.unbounded<string>();
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                projectId: ProjectId.make("project:tools"),
                worktreePath: "/work/tree",
                modelSelection: { instanceId, model: "claude-opus" },
                linkOrigin,
              },
            } as never),
        }),
        Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-11-07T00:00:00.000Z",
              models: [],
              slashCommands: [],
              skills: [],
            },
          ]),
          refreshWorkspaceSnapshot: ({ cwd }) => Effect.sync(() => (scanned.push(cwd), [])),
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      );
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("tools-test"),
              subject: "tools-test",
              method: "browser-session-cookie",
              scopes,
            },
            browser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("tools"),
        tag: WS_METHODS.toolsList,
        payload: { threadId: ThreadId.make("thread:tools") },
        headers: Headers.empty,
      });
      assert.equal(yield* Queue.take(exits), "Success");
      return scanned;
    }, Effect.scoped);

    const link = { sessionId: "laptop", label: "laptop" };
    assert.deepEqual(yield* scannedFor(undefined), ["/work/tree"]);
    assert.deepEqual(yield* scannedFor({ ...link, access: "full-access" }), ["/work/tree"]);
    assert.deepEqual(yield* scannedFor({ ...link, access: "auto" }), []);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a local image opens without its thread; a network one needs the thread's project", () =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser.ServerBrowser;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ws-media-" });
    const image = path.join(directory, "shot.png");
    yield* fileSystem.writeFileString(image, "png");
    const threadId = ThreadId.make("thread:gone");
    const requested = Effect.fnUntraced(function* (platform: NodeJS.Platform, target: string) {
      let lookups = 0;
      const exits = yield* Queue.unbounded<string>();
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.suspend(() => {
              lookups += 1;
              return Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId, cause: "gone" }),
              );
            }),
        }),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      );
      const scopes = [AuthOrchestrationReadScope, AuthFilesystemReadScope];
      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("media-test"),
              subject: "media-test",
              method: "browser-session-cookie",
              scopes,
            },
            browser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
        Effect.provideService(HostProcess.Platform, platform),
      );
      yield* server
        .write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("media"),
          tag: WS_METHODS.assetsCreateUrl,
          payload: { resource: { _tag: "media-file", threadId, path: target } },
          headers: Headers.empty,
        })
        .pipe(Effect.provideService(HostProcess.Platform, platform));
      return { exit: yield* Queue.take(exits), lookups };
    }, Effect.scoped);

    assert.deepEqual(yield* requested("linux", image), { exit: "Success", lookups: 0 });
    // The project's folder may be a link onto a share there, so it is looked up but not required.
    assert.deepEqual(yield* requested("win32", image), { exit: "Success", lookups: 1 });
    for (const platform of ["linux", "win32"] as const) {
      assert.deepEqual(yield* requested(platform, `//server${image}`), {
        exit: "Failure",
        lookups: 1,
      });
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("each socket of one session reports its activity under its own id", () =>
  Effect.gen(function* () {
    const reported: Array<readonly [clientId: string, rpcClientId: number]> = [];
    const removed: Array<number> = [];
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        reportClientActivity: (_sessionId, rpcClientId, input) =>
          Effect.sync(() => void reported.push([input.clientId, rpcClientId])),
        removeRpcClient: (_sessionId, rpcClientId) =>
          Effect.sync(() => void removed.push(rpcClientId)),
      }),
      Layer.mock(GitWorkflowService.GitWorkflowService)({}),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-policy-test")),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const openTab = Effect.fn(function* (clientId: string) {
      const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
      const handlers = yield* Layer.build(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("two-tabs"),
            subject: "two-tabs",
            method: "browser-session-cookie",
            scopes,
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
      );
      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
      }).pipe(Effect.provide(handlers));
      const report = Effect.gen(function* () {
        // Every socket counts its own clients from 0.
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId(`${clientId}-${reported.length}`),
          tag: WS_METHODS.serverReportClientActivity,
          payload: {
            clientId,
            clientKind: "web",
            visible: true,
            focused: true,
            recentlyInteracted: true,
            scopes: [],
            observedAt: yield* DateTime.now,
          },
          headers: Headers.empty,
        });
        assert.isTrue(Exit.isSuccess(yield* Queue.take(exits)));
      });
      yield* report;
      return report;
    });
    const reportFirst = yield* openTab("tab");
    yield* openTab("tab").pipe(Effect.asVoid, Effect.scoped);
    yield* reportFirst;
    const [first, second, firstAgain] = reported.map(([, rpcClientId]) => rpcClientId);
    assert.notEqual(first, second);
    assert.equal(firstAgain, first);
    assert.deepEqual(removed, [second]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a git action that fails partway still refreshes the repository status", () =>
  Effect.gen(function* () {
    const failure = new GitManagerError({ operation: "test", cwd: "/repo", detail: "push failed" });
    const refreshFailure = new GitManagerError({
      operation: "refresh",
      cwd: "/repo",
      detail: "refresh failed",
    });
    const refreshed = yield* Deferred.make<string>();
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        runStackedAction: () => Effect.fail(failure),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: (cwd) =>
          Deferred.succeed(refreshed, cwd).pipe(Effect.andThen(Effect.fail(refreshFailure))),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-policy-test")),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("git-test"),
            subject: "git-test",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      ),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("git"),
      tag: WS_METHODS.gitRunStackedAction,
      payload: { actionId: "action", cwd: "/repo", action: "commit_push" },
      headers: Headers.empty,
    });
    const exit = yield* Queue.take(exits);
    assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, failure);
    assert.equal(yield* Deferred.await(refreshed), "/repo");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a publish whose push fails still refreshes the new remote", () =>
  Effect.gen(function* () {
    const refreshes = yield* Queue.unbounded<string>();
    const exits = yield* Queue.unbounded<string>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        publishRepository: (input) =>
          Effect.fail(
            new SourceControlRepositoryError({
              provider: input.provider,
              operation: "publishRepository",
              detail: 'Created owner/repo and added it as remote "origin", but the push failed.',
            }),
          ),
      }),
      Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
        resolve: (cwd, options) =>
          Queue.offer(refreshes, `identity ${cwd} refresh=${options?.refresh === true}`).pipe(
            Effect.as(null),
          ),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: (cwd) =>
          Queue.offer(refreshes, `status ${cwd}`).pipe(Effect.andThen(Effect.die("unused"))),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(InferenceRequests.InferenceRequestLog)({}),
      Layer.mock(InferenceStops.InferenceStops)({}),
      Layer.mock(InferenceImageChecks.InferenceImageChecks)({}),
      Layer.mock(InferenceDiscovery.InferenceDiscovery)({}),
      Layer.mock(LocalEngineManager.LocalEngineManager)({}),
      Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-policy-test")),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("publish-test"),
            subject: "publish-test",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      ),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("publish"),
      tag: WS_METHODS.sourceControlPublishRepository,
      payload: {
        cwd: "/repo",
        provider: "github",
        repository: "owner/repo",
        visibility: "private",
      },
      headers: Headers.empty,
    });
    assert.equal(yield* Queue.take(exits), "Failure");
    assert.deepEqual(
      [yield* Queue.take(refreshes), yield* Queue.take(refreshes)],
      ["identity /repo refresh=true", "status /repo"],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("stopping a Git stream interrupts the push and refreshes after cleanup", () =>
  Effect.gen(function* () {
    const pushing = yield* Deferred.make<void>();
    const events: string[] = [];
    const push = Deferred.succeed(pushing, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Effect.sync(() => events.push("interrupted"))),
    );
    const fiber = yield* Ws.runGitStackedActionStream(
      { actionId: "action", cwd: "/repo", action: "commit_push" },
      {
        gitWorkflow: { runStackedAction: () => push },
        refreshStatus: (cwd) => Effect.sync(() => void events.push(cwd)),
        beforeCheckout: Effect.void,
        onSuccess: () => Effect.sync(() => void events.push("success")),
      },
    ).pipe(Stream.runDrain, Effect.forkChild);
    yield* Deferred.await(pushing);
    yield* Fiber.interrupt(fiber);
    assert.deepEqual(events, ["interrupted", "/repo"]);
  }),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot,
// or, for a shell client that loads it over HTTP, be told to without the server building one.
it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:pruned");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`pruned:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:pruned", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      const [third] = yield* insert(2);
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      const subscription = Effect.gen(function* () {
        const items: ReadonlyArray<unknown> =
          scope === "thread"
            ? yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence }),
              )
            : yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Shell({
                  afterSequence: first!.sequence,
                  ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
                }),
              );
        return items;
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.die("replay"),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        // This run began after all three rows, so its memory covers none of them.
        Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
          ...store,
          recent: new RecentEvents(third!.sequence),
        }),
        Effect.exit,
      );
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        httpSnapshotFallback ? [{ kind: "snapshot-required" }] : "snapshot",
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("thread resume replays a deleted thread's deletion and nothing recorded before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-13T00:00:00.000Z";
    const threadId = ThreadId.make("thread:deleted-resume");
    const insert = (version: number, type: string, payload: object) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`deleted-resume:${version}`}, 'thread', ${threadId}, ${version}, ${type},
        ${now}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `;
    const detached = { providerSessionId: "session:deleted-resume", detachedAt: now };
    yield* insert(0, "provider-session.detached", detached);
    yield* insert(1, "provider-session.detached", detached);
    yield* insert(2, "thread.deleted", {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "project:deleted-resume",
      title: "Deleted",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "default" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: now,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    });

    yield* seedReplay(yield* OrchestrationEventStore.OrchestrationEventStore, 0, 3);
    const items = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () => Stream.empty,
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect.each(["thread", "shell"] as const)(
  "%s resume takes a snapshot when a restart left no in-memory coverage",
  (scope) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:restart");
      const old = yield* OrchestrationEventStore.OrchestrationEventStore;
      const recent = new RecentEvents(3);
      const store = {
        ...old,
        recent,
        latestApplicationSequence: Effect.succeed(3),
        latestAgentSequence: () => Effect.succeed(3),
      };
      const subscription = Effect.gen(function* () {
        const stream =
          scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 1 })
            : yield* subscribeOrchestrationV2Shell({
                afterSequence: 1,
                requestCompletionMarker: true,
              });
        return stream;
      }).pipe(
        Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, store),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      const exit = yield* subscription;
      assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, "snapshot");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A cursor at the high-water missed nothing, even below the boundary; resuming must not resend
// a snapshot. The shell cases are a client that just loaded the HTTP snapshot of a pruned
// database: it gets the marker, and the project identities only when it does not name them.
it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: [] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  // The client keeps a cached identity over an absent one, so "resolved to none" still goes out.
  {
    scope: "shell",
    knowsIdentities: true,
    isRepository: false,
    kinds: ["snapshot", "synchronized"],
  },
] as const)(
  "$scope resume at its own high-water below the pruned boundary skips the snapshot (knows identities: $knowsIdentities, repository: $isRepository)",
  ({ scope, knowsIdentities, isRepository, kinds }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:idle");
      const [last] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'idle:0', 'thread', ${threadId}, 0, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:idle", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${last!.sequence + 10}, ${now})
      `;
      yield* seedReplay(yield* OrchestrationEventStore.OrchestrationEventStore, 0, last!.sequence);
      const identity = isRepository
        ? ({
            canonicalKey: "github.com/t3/idle",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:t3/idle",
            },
          } as const)
        : null;
      const project = {
        id: ProjectId.make("project:idle"),
        title: "Idle",
        workspaceRoot: "/tmp/idle",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationProjectShell;
      const subscription = Effect.gen(function* () {
        if (scope === "thread") {
          return yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: last!.sequence,
          }).pipe(Effect.as([]));
        }
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const stream = yield* subscribeOrchestrationV2Shell({
          afterSequence: last!.sequence,
          requestCompletionMarker: true,
          ...(knowsIdentities
            ? {
                knownProjectIdentities: projectIdentitiesDigest([
                  { ...project, repositoryIdentity: identity },
                ]),
              }
            : {}),
        }).pipe(
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
            ...events,
            readApplicationEvents: () => Stream.die("A cursor at the head has no events to replay"),
          }),
        );
        return yield* stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.map((item) => item.kind),
          Stream.runCollect,
        );
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          streamStoredEventsFrom: () => Stream.empty,
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([project]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
          getAvailable: () =>
            Effect.succeed({
              repositoryIdentity: identity,
              faviconPath: null,
              repositoryIdentityResolved: true,
            }),
        } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      // A snapshot load dies with "snapshot", so success means the resume replayed nothing.
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Only a log that lost the cursor's run explains an id it never recorded: the same sequence there
// names another event, so even a cursor at the head must be answered with a snapshot.
it.effect.each(["thread", "shell"] as const)(
  "a %s cursor from a run the restored database never recorded gets a snapshot",
  (scope) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { eventLogId } = yield* OrchestrationEventStore.OrchestrationEventStore;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:restored");
      const [last] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'restored:0', 'thread', ${threadId}, 0, 'provider-session.detached',
          ${now}, 'server',
          ${JSON.stringify({ providerSessionId: "session:restored", detachedAt: now })}, '{}', 2
        ) RETURNING sequence
      `;
      const changes = yield* PubSub.unbounded();
      const resume = (cursorLogId: string) => {
        const input = { afterSequence: last!.sequence, eventLogId: cursorLogId };
        return Effect.gen(function* () {
          if (scope === "thread") {
            yield* Effect.asVoid(subscribeOrchestrationV2Thread({ threadId, ...input }));
            return;
          }
          const stream = yield* subscribeOrchestrationV2Shell(input);
          yield* stream.pipe(Stream.take(1), Stream.runDrain);
        }).pipe(
          Effect.provideService(ThreadManagement.ThreadManagementService, {
            ensureLegacyTranscript: () => Effect.void,
            getThreadSnapshot: () => Effect.die("snapshot"),
            listActiveShellIndex: () => Effect.die("snapshot"),
            readShellSnapshot: () => Effect.die("snapshot"),
            listActiveSubagentThreadIds: () => Effect.succeed([]),
            streamStoredEventsFrom: () => Stream.empty,
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          Effect.provideService(ProjectStore.ProjectStoreV2, {
            listShells: () => Effect.succeed([]),
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Effect.provideService(
            ProjectService.ProjectService,
            {} as ProjectService.ProjectService["Service"],
          ),
          Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
            subscribeChanges: PubSub.subscribe(changes),
          } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
          Effect.timeoutOption("1 second"),
          Effect.exit,
          Effect.map((exit) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : "resumed")),
          TestClock.withLive,
        );
      };
      assert.equal(yield* resume("lost-run"), "snapshot");
      assert.equal(yield* resume(eventLogId), "resumed");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acpRegistry_test");
const acpProjectId = ProjectId.make("project:acp");
const acpThreadId = (sessionId: string) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: acpDriver,
    providerInstanceId: acpInstanceId,
    nativeThreadId: sessionId,
  });
const acpSessionTags = [
  WS_METHODS.serverListAcpRegistrySessions,
  WS_METHODS.serverImportAcpRegistrySession,
  WS_METHODS.serverDeleteAcpRegistrySession,
  WS_METHODS.serverPrepareAcpRegistryAgent,
] as const;
const acpSessionRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof acpSessionTags)[number]
    > => !(acpSessionTags as ReadonlyArray<string>).includes(tag),
  ),
);
const acpStores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const seedAcpThread = Effect.fn(function* (
  sessionId: string,
  state: {
    readonly imported: boolean;
    readonly ran: boolean;
    readonly nativeId?: string;
    readonly archived?: boolean;
    readonly updatedAt?: string;
  },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe(state.updatedAt ?? "2026-10-23T00:00:00.000Z");
  const threadId = acpThreadId(sessionId);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: acpProjectId,
    title: sessionId,
    providerInstanceId: acpInstanceId,
    modelSelection: { instanceId: acpInstanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    ...(state.imported ? { historyOrigin: "v1_import" as const } : {}),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: state.archived ? now : null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${threadId}:created`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    },
  ];
  if (state.nativeId !== undefined) {
    events.push({
      id: EventId.make(`${threadId}:provider`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make(`${threadId}:provider`),
        appThreadId: threadId,
        ownerNodeId: null,
        driver: acpDriver,
        providerInstanceId: acpInstanceId,
        providerSessionId: null,
        nativeThreadRef: { driver: acpDriver, nativeId: state.nativeId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
  }
  if (state.ran) {
    events.push({
      id: EventId.make(`${threadId}:run`),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: RunId.make(`${threadId}:run`),
        threadId,
        ordinal: 1,
        providerInstanceId: acpInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`${threadId}:prompt`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
  yield* sink.write({ events });
  return threadId;
});

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live.each(["runs", "messages", "threads", "provider_threads"] as const)(
  "an unreadable row in %s leaves its thread listed and the other threads updating",
  (table) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const start = yield* applicationEvents.latestApplicationSequence;
      const threadIds: Array<ThreadId> = [];
      for (const name of ["first", "damaged", "last"]) {
        const threadId = yield* seedAcpThread(name, {
          imported: false,
          ran: true,
          nativeId: name,
        });
        threadIds.push(threadId);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${threadId}:message`),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: MessageId.make(`${threadId}:prompt`),
                threadId,
                runId: RunId.make(`${threadId}:run`),
                nodeId: null,
                role: "user",
                text: name,
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      }
      const damaged = threadIds[1]!;
      const { threads: before } = yield* projections.getShellSnapshot();
      const target = sql(`orchestration_v2_projection_${table}`);
      yield* sql`
        UPDATE ${target}
        SET payload_json = substr(payload_json, 1, length(payload_json) / 2)
        WHERE thread_id = ${damaged}
      `;
      const readDamaged = sql`SELECT * FROM ${target} WHERE thread_id = ${damaged}`;
      const damagedRows = yield* readDamaged;
      assert.isAbove(damagedRows.length, 0);

      const changes = yield* PubSub.unbounded<never>();
      const subscribe = (input: Parameters<typeof subscribeOrchestrationV2Shell>[0]) =>
        subscribeOrchestrationV2Shell({ ...input, requestCompletionMarker: true }).pipe(
          Effect.flatMap((stream) =>
            stream.pipe(
              Stream.takeUntil((item) => item.kind === "synchronized"),
              Stream.runCollect,
            ),
          ),
          Effect.provideService(ThreadManagement.ThreadManagementService, {
            listActiveSubagentThreadIds: projections.listActiveSubagentThreadIds,
            listActiveShellIndex: projections.listActiveShellIndex,
            readShellSnapshot: projections.readShellSnapshot,
            getShellSnapshot: projections.getShellSnapshot,
            getThreadShell: projections.getThreadShell,
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          Effect.provideService(ProjectStore.ProjectStoreV2, {
            listShells: () => Effect.succeed([]),
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Effect.provideService(ProjectService.ProjectService, {
            getShell: () => Effect.succeedNone,
          } as unknown as ProjectService.ProjectService["Service"]),
          Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
            subscribeChanges: PubSub.subscribe(changes),
          } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        );

      for (const trimmed of [false, true]) {
        const [first] = yield* subscribe({ omitIdleSubagents: trimmed, omitOlderSettled: trimmed });
        assert.strictEqual(first?.kind, "snapshot");
        if (first?.kind !== "snapshot") return;
        const listed = new Map(first.snapshot.threads.map((thread) => [thread.id, thread]));
        assert.sameMembers([...listed.keys()], threadIds);
        for (const thread of before) {
          if (thread.id !== damaged) assert.deepEqual(listed.get(thread.id), thread);
        }
        assert.strictEqual(
          listed.get(damaged)?.title,
          before.find((thread) => thread.id === damaged)?.title,
        );
      }

      const updated = (afterSequence: number) =>
        subscribe({ afterSequence }).pipe(
          Effect.map((items) =>
            items.flatMap((item) =>
              item.kind === "thread.updated"
                ? [item.thread.id]
                : item.kind === "thread.removed"
                  ? [`removed:${item.threadId}`]
                  : [],
            ),
          ),
        );
      // All three threads share one read, then the damaged one is read alone.
      assert.sameMembers([...new Set(yield* updated(start))], threadIds);
      const beforeDetach = yield* applicationEvents.latestApplicationSequence;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'unreadable:detached', 'thread', ${damaged}, 1000, 'provider-session.detached',
          '2026-10-27T00:00:00.000Z', 'server',
          '{"providerSessionId":"session:gone","detachedAt":"2026-10-27T00:00:00.000Z"}', '{}', 2
        )
      `;
      yield* applicationEvents
        .readApplicationEvents({ afterSequence: beforeDetach, throughSequence: beforeDetach + 1 })
        .pipe(Stream.runCollect, Effect.flatMap(applicationEvents.publishCommitted));
      assert.deepEqual(yield* updated(beforeDetach), [damaged]);
      assert.deepEqual(yield* readDamaged, damagedRows);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        EventSink.layer.pipe(
          Layer.provideMerge(acpStores),
          Layer.provideMerge(OrchestrationEventStore.layer),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
);

it.effect("ACP session RPCs list a thread missing its history and repair it on import", () =>
  Effect.gen(function* () {
    const otherProjectId = ProjectId.make("project:acp-other");
    let ownerRoot = "/workspace/acp";
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const pending = yield* seedAcpThread("pending", { imported: false, ran: false });
    const complete = yield* seedAcpThread("complete", { imported: true, ran: false });
    const ran = yield* seedAcpThread("ran", { imported: false, ran: true });
    const archived = yield* seedAcpThread("archived", {
      imported: false,
      ran: false,
      archived: true,
    });
    const owned = yield* seedAcpThread("existing-t3-thread", {
      imported: false,
      ran: true,
      nativeId: "owned-session",
    });
    yield* seedAcpThread("a-stale-owner", {
      imported: false,
      ran: false,
      nativeId: "owned-session",
      updatedAt: "2026-10-22T00:00:00.000Z",
    });
    const crossProject = yield* seedAcpThread("existing-pending-thread", {
      imported: false,
      ran: false,
      nativeId: "cross-project",
    });
    const repaired: Array<{ threadId: ThreadId; workspaceRoot: string }> = [];
    const deleted: Array<string> = [];
    const session = (sessionId: string) => ({
      sessionId,
      cwd: "/workspace/acp",
      additionalDirectories: [],
      title: null,
      updatedAt: null,
      importedThreadId: null,
    });
    const instance = {
      driverKind: acpDriver,
      snapshot: {
        getSnapshot: Effect.succeed({
          nativeSessions: { canList: true, canLoad: true, canDelete: true },
        }),
      },
      acpSessionManagement: {
        listSessions: ({ cwd }: { readonly cwd: string }) =>
          Effect.succeed({
            sessions:
              cwd === "/workspace/acp"
                ? [
                    "new",
                    "pending",
                    "complete",
                    "ran",
                    "archived",
                    "owned-session",
                    "cross-project",
                  ].map(session)
                : [],
            nextCursor: null,
            canLoad: true,
            canResume: true,
            canDelete: true,
          }),
        deleteSession: ({ sessionId }: { readonly sessionId: string }) =>
          Effect.sync(() => {
            deleted.push(sessionId);
          }),
      },
    } as unknown as ProviderInstance;
    const dependencies = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.fresh(layerConfigSources),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("ws-policy-test")),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeedSome({
            id,
            title: "ACP",
            workspaceRoot: id === acpProjectId ? ownerRoot : "/workspace/acp",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.succeed(instance),
      }),
      Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
        withSessionMutation: (effect) => effect,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getShellSnapshot: (options) =>
          projections
            .getShellSnapshot(options)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new Orchestrator.OrchestratorProjectionError({ threadId: pending, cause }),
              ),
            ),
        getThreadShell: (threadId) =>
          projections
            .getThreadShell(threadId)
            .pipe(
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
              ),
            ),
      }),
      // Repairing an existing thread must not launch another one.
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(AgentSessionImporter.AgentSessionImporter)({
        importNativeHistory: ({ threadId, workspaceRoot }) =>
          Effect.sync(() => repaired.push({ threadId, workspaceRoot })).pipe(Effect.as(1)),
      }),
      Layer.succeed(SqlClient.SqlClient, sql),
    );
    const services = AcpRegistrySessions.layer.pipe(Layer.provideMerge(dependencies));
    const client = yield* RpcTest.makeClient(acpSessionRpcs).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("acp-test"),
            subject: "acp-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(
            RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
          ),
        ),
      ),
    );

    const listed = yield* client[WS_METHODS.serverListAcpRegistrySessions]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
    });
    assert.deepEqual(
      listed.sessions.map(({ sessionId, importedThreadId, nativeHistoryPending }) => [
        sessionId,
        importedThreadId,
        nativeHistoryPending,
      ]),
      [
        ["new", null, undefined],
        ["pending", pending, true],
        ["complete", complete, undefined],
        ["ran", ran, undefined],
        ["archived", archived, true],
        ["owned-session", owned, undefined],
        ["cross-project", crossProject, true],
      ],
    );

    const imported = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "pending",
    });
    assert.deepEqual(imported, { threadId: pending, imported: true });
    assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);
    const reopened = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "owned-session",
    });
    assert.deepEqual(reopened, { threadId: owned, imported: false });
    assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);
    const deletion = yield* client[WS_METHODS.serverDeleteAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "owned-session",
    }).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(deletion));
    assert.deepEqual(deleted, []);

    // The owner project moved, and a new project now points to the session's original directory.
    ownerRoot = "/workspace/moved";
    const otherListing = yield* client[WS_METHODS.serverListAcpRegistrySessions]({
      instanceId: acpInstanceId,
      projectId: otherProjectId,
    });
    const pendingElsewhere = otherListing.sessions.find(
      ({ sessionId }) => sessionId === "cross-project",
    );
    assert.strictEqual(pendingElsewhere?.nativeHistoryPending, true);

    const retried = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: otherProjectId,
      sessionId: "cross-project",
    });
    assert.strictEqual(retried.imported, true);
    assert.strictEqual(retried.threadId, crossProject);
    assert.deepEqual(repaired, [
      { threadId: pending, workspaceRoot: "/workspace/acp" },
      { threadId: crossProject, workspaceRoot: "/workspace/acp" },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EventSink.layer.pipe(Layer.provideMerge(acpStores)),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

const workflowTags = [
  WS_METHODS.workflowsGet,
  WS_METHODS.workflowsAbout,
  WS_METHODS.workflowsSubscribe,
  WS_METHODS.workflowsAnswer,
  WS_METHODS.workflowsResume,
  WS_METHODS.workflowsCancel,
] as const;
const workflowRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof workflowTags)[number]
    > => !(workflowTags as ReadonlyArray<string>).includes(tag),
  ),
);
const workflowRun: WorkflowRun = {
  runId: "run-1",
  workflow: "release",
  version: 1,
  title: "Release 1.2",
  status: "paused",
  detail: "build failed: exit 1",
  result: null,
  pauses: 1,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:01:00.000Z",
  endedAt: null,
};
const workflowStep: WorkflowStep = {
  name: "build",
  kind: "step",
  status: "failed",
  attempts: 2,
  detail: "exit 1",
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: "2026-11-01T00:00:10.000Z",
  endedAt: "2026-11-01T00:01:00.000Z",
};

/** A client for the workflow RPCs whose session holds `scopes`; `calls` records what reached the service. */
const makeWorkflowClient = Effect.fn("test.makeWorkflowClient")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  calls: Array<unknown>,
) {
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      listClientSessions: (sessionId) =>
        Effect.succeed([
          {
            sessionId,
            subject: "workflow-test",
            ...authScopeResponse(scopes),
            method: "browser-session-cookie",
            client: { label: "Review browser", deviceType: "desktop" },
            issuedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe(60_000),
            lastConnectedAt: null,
            connected: true,
            current: true,
          },
        ]),
    }),
    Layer.mock(Workflows.Workflows)({
      about: ({ subject }) =>
        Effect.sync(() => {
          calls.push({ about: subject });
          return { runs: [workflowRun], questions: [] };
        }),
      watch: Stream.make(
        { workflows: [], runs: [workflowRun], questions: [] },
        { workflows: [], runs: [{ ...workflowRun, title: "Updated title" }], questions: [] },
      ),
      get: (runId) =>
        runId === workflowRun.runId
          ? Effect.succeed({
              run: workflowRun,
              steps: [workflowStep],
              references: [],
              questions: [],
            })
          : Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId })),
      answer: (runId, name, value, lookupAnsweredBy) =>
        Effect.map(lookupAnsweredBy ?? Effect.undefined, (answeredBy) => {
          calls.push({ answer: [runId, name], value, answeredBy });
        }),
      resume: (runId) => Effect.sync(() => calls.push({ resume: runId })),
      cancel: (runId, reason) => Effect.sync(() => calls.push({ cancel: runId, reason })),
    }),
  );
  return yield* RpcTest.makeClient(workflowRpcs).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("workflow-test"),
          subject: "workflow-test",
          method: "browser-session-cookie",
          scopes: [...scopes],
        },
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
  );
});
const layerWorkflowRpcTest = Layer.mergeAll(
  Layer.fresh(layerConfigSources),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);

it.effect.each([
  {
    limit: "file count",
    count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1,
    sizeBytes: 1,
    reason: `up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files`,
  },
  {
    limit: "total image size",
    count: 9,
    sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    reason: "Images can total up to 80 MiB",
  },
])("applies the $limit limit when saving a batch of attachments", ({ count, sizeBytes, reason }) =>
  Effect.gen(function* () {
    const tag = WS_METHODS.assetsPersistChatAttachments;
    const rpcs = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          candidate,
        ): candidate is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof tag> =>
          candidate !== tag,
      ),
    );
    const scopes = [AuthOrchestrationOperateScope];
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const client = yield* RpcTest.makeClient(rpcs).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("attachment-batch-test"),
            subject: "attachment-batch-test",
            method: "browser-session-cookie",
            scopes,
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
      ),
    );
    const input = {
      threadId: ThreadId.make("thread-attachments"),
      messageId: MessageId.make("message-attachments"),
    };
    const image = {
      type: "image" as const,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 1,
      dataUrl: "data:image/png;base64,YQ==",
    };
    const rejected = yield* Effect.result(
      client[tag]({
        ...input,
        attachments: Array.from({ length: count }, () => ({ ...image, sizeBytes })),
      }),
    );
    assert(rejected._tag === "Failure");
    assert.equal(rejected.failure._tag, "PersistChatAttachmentsError");
    assert.include(rejected.failure.message, reason);

    const fs = yield* FileSystem.FileSystem;
    const { attachmentsDir } = yield* ServerConfigModule.ServerConfig;
    assert.deepEqual(yield* fs.readDirectory(attachmentsDir), []);
    const { attachments } = yield* client[tag]({ ...input, attachments: [image] });
    assert.equal(attachments.length, 1);
    assert.equal((yield* fs.readDirectory(attachmentsDir)).length, 1);
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

/** A client for the ACP Registry RPCs; `calls` records what reached the agent or the catalog. */
const makeAcpRegistryClient = Effect.fn("test.makeAcpRegistryClient")(function* (
  calls: Array<string>,
  options: {
    readonly nativeSessions?: { readonly canList: boolean };
    readonly managedPolicy?: ManagedPolicySummary;
  },
) {
  const scopes = [AuthOrchestrationReadScope, AuthProvidersManageScope];
  const instance = {
    driverKind: acpDriver,
    snapshot: { getSnapshot: Effect.succeed({ nativeSessions: options.nativeSessions }) },
  } as unknown as ProviderInstance;
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    ServerSettings.layerTest({}, options.managedPolicy),
    Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
      prepare: ({ agentId }) =>
        Effect.sync(() => calls.push(`prepare:${agentId}`)).pipe(
          Effect.as({ agentId, version: "1.0.0", distribution: "npx", prepared: true } as const),
        ),
    }),
    Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({
      project: () => Effect.succeed({ workspaceRoot: "/workspace/acp" } as never),
      sessionManager: () =>
        Effect.succeed({
          instance,
          manager: {
            listSessions: () =>
              Effect.sync(() => calls.push("listSessions")).pipe(
                Effect.as({ sessions: [], nextCursor: null }),
              ),
          } as unknown as NonNullable<ProviderInstance["acpSessionManagement"]>,
        }),
    }),
  );
  return yield* RpcTest.makeClient(acpSessionRpcs).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("acp-test"),
          subject: "acp-test",
          method: "browser-session-cookie",
          scopes,
        },
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
  );
});

it.effect("listing ACP sessions reaches only an agent that advertises listing", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const input = { instanceId: acpInstanceId, projectId: acpProjectId };

    const unprobed = yield* makeAcpRegistryClient(calls, {});
    const refused = yield* unprobed[WS_METHODS.serverListAcpRegistrySessions](input).pipe(
      Effect.flip,
    );
    assert.strictEqual(
      refused._tag === "AcpRegistryOperationError" ? refused.reason : refused._tag,
      "session_list_unsupported",
    );
    assert.deepEqual(calls, []);

    const probed = yield* makeAcpRegistryClient(calls, { nativeSessions: { canList: true } });
    yield* probed[WS_METHODS.serverListAcpRegistrySessions](input);
    assert.deepEqual(calls, ["listSessions"]);
  }).pipe(Effect.provide(layerWorkflowRpcTest)),
);

it.effect("preparing an ACP Registry agent follows the policy's allowed providers", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const policy = (...allowedDrivers: ReadonlyArray<string>): ManagedPolicySummary => ({
      organization: "Example Corp",
      lockedSettings: [],
      limits: {
        providers: {
          allowedDrivers: [
            ProviderDriverKind.make("codex"),
            ...allowedDrivers.map((driver) => ProviderDriverKind.make(driver)),
          ],
          lockedInstanceFields: {},
        },
      },
    });

    const excluded = yield* makeAcpRegistryClient(calls, { managedPolicy: policy() });
    const refused = yield* excluded[WS_METHODS.serverPrepareAcpRegistryAgent]({
      agentId: "example-agent",
    }).pipe(Effect.flip);
    assert.strictEqual(
      refused._tag === "AcpRegistryOperationError" ? refused.message : refused._tag,
      "Example Corp's policy does not allow the ACP Registry provider.",
    );
    assert.deepEqual(calls, []);

    const included = yield* makeAcpRegistryClient(calls, {
      managedPolicy: policy("acpRegistry"),
    });
    yield* included[WS_METHODS.serverPrepareAcpRegistryAgent]({ agentId: "example-agent" });
    const unmanaged = yield* makeAcpRegistryClient(calls, {});
    yield* unmanaged[WS_METHODS.serverPrepareAcpRegistryAgent]({ agentId: "example-agent" });
    assert.deepEqual(calls, ["prepare:example-agent", "prepare:example-agent"]);
  }).pipe(Effect.provide(layerWorkflowRpcTest)),
);

const makeSettingsClient = Effect.fn("test.makeSettingsClient")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    Layer.mock(WebhookNotifications.WebhookNotifications)({
      checkUrl: (url) =>
        url === "https://internal.example.test/hook"
          ? Effect.fail(new WebhookNotificationError({ reason: "private-address" }))
          : Effect.void,
    }),
  );
  return yield* RpcTest.makeClient(RpcGroup.make(WsServerUpdateSettingsRpc)).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("settings-test"),
          subject: "settings-test",
          method: "browser-session-cookie",
          scopes,
        },
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
  );
});

it.effect("a webhook address a send would refuse is never saved", () =>
  Effect.gen(function* () {
    const client = yield* makeSettingsClient([AuthSettingsWriteScope, AuthAccessWriteScope]);
    const save = (url: string) =>
      client[WS_METHODS.serverUpdateSettings]({ patch: { webhookNotifications: { url } } });
    const stored = (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
      Effect.map((settings) => settings.webhookNotifications.url),
    );

    const refused = yield* Effect.flip(save("https://internal.example.test/hook"));
    assert.deepInclude(refused, { _tag: "WebhookNotificationError", reason: "private-address" });
    assert.strictEqual(yield* stored, "");
    yield* save("https://hooks.example.test/hook");
    assert.strictEqual(yield* stored, "https://hooks.example.test/hook");
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

// regression: #398 a project with its own MCP server kept `settings:write` from saving anything.
it.effect(
  "a settings save needs provider management only when a project's MCP server changes",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-mcp");
      const server = (value: string) => ({
        enabled: true,
        transport: {
          type: "stdio" as const,
          command: "notes",
          args: [],
          env: [{ name: "TOKEN", value, sensitive: true }],
        },
      });
      const editor = yield* makeSettingsClient([AuthSettingsWriteScope]);
      const owner = yield* makeSettingsClient([AuthSettingsWriteScope, AuthProvidersManageScope]);
      const saveAs = (client: typeof editor, entry: ProjectSettingsOverrides | null) =>
        client[WS_METHODS.serverUpdateSettings]({
          patch: { projectSettingsOverrides: { [projectId]: entry } },
        });
      const stored = (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
        Effect.map((settings) => settings.projectSettingsOverrides[projectId]),
      );

      const added = yield* Effect.flip(saveAs(editor, { mcpServers: { notes: server("one") } }));
      assert.deepInclude(added, {
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthProvidersManageScope,
      });
      assert.isUndefined(yield* stored);

      const seen = (yield* saveAs(owner, { mcpServers: { notes: server("one") } }))
        .projectSettingsOverrides[projectId]!;
      const saved = yield* stored;
      yield* saveAs(editor, { ...seen, threadTitleInstructions: "Short." });
      assert.strictEqual((yield* stored)?.threadTitleInstructions, "Short.");

      for (const entry of [
        { ...seen, mcpServers: { notes: server("two") } },
        { mcpServers: {} },
        null,
      ]) {
        const refused = yield* Effect.flip(saveAs(editor, entry));
        assert.strictEqual(refused._tag, "EnvironmentAuthorizationError");
      }
      assert.deepEqual(
        (yield* stored)?.mcpServers?.notes?.transport,
        saved?.mcpServers?.notes?.transport,
      );
    }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect("workflow RPCs read a run and pass an answer, a resume and a cancel to the service", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const client = yield* makeWorkflowClient(
      [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      calls,
    );

    assert.deepEqual(yield* client[WS_METHODS.workflowsGet]({ runId: "run-1" }), {
      run: workflowRun,
      steps: [workflowStep],
      references: [],
      questions: [],
    });
    const missing = yield* client[WS_METHODS.workflowsGet]({ runId: "gone" }).pipe(Effect.flip);
    assert.deepEqual(
      [missing._tag, missing.message],
      ["WorkflowRequestError", "Workflow run gone was not found."],
    );

    yield* client[WS_METHODS.workflowsAnswer]({
      runId: "run-1",
      name: "approve",
      choice: "yes",
      reason: "Looks good",
    });
    yield* client[WS_METHODS.workflowsAnswer]({ runId: "run-1", name: "approve", choice: "no" });
    yield* client[WS_METHODS.workflowsResume]({ runId: "run-1" });
    yield* client[WS_METHODS.workflowsCancel]({ runId: "run-1" });
    yield* client[WS_METHODS.workflowsCancel]({ runId: "run-1", reason: "Wrong branch" });

    assert.deepEqual(calls, [
      {
        answer: ["run-1", "approve"],
        value: { choice: "yes", reason: "Looks good" },
        answeredBy: "Review browser",
      },
      { answer: ["run-1", "approve"], value: { choice: "no" }, answeredBy: "Review browser" },
      { resume: "run-1" },
      { cancel: "run-1", reason: undefined },
      { cancel: "run-1", reason: "Wrong branch" },
    ]);
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect("workflow subject search uses the same read scope as run details", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const target = { subject: "https://example.com/issues/1" };
    const restricted = yield* makeWorkflowClient([AuthOrchestrationOperateScope], calls);
    const refused = yield* restricted[WS_METHODS.workflowsAbout](target).pipe(Effect.flip);
    assert.equal(refused._tag, "EnvironmentAuthorizationError");
    assert.deepEqual(calls, []);
    const reader = yield* makeWorkflowClient([AuthOrchestrationReadScope], calls);
    const found = yield* reader[WS_METHODS.workflowsAbout](target);
    assert.deepEqual(found.runs, [workflowRun]);
    assert.deepEqual(calls, [{ about: target.subject }]);
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect("workflow subscriptions send changes only when negotiated by the client", () =>
  Effect.gen(function* () {
    const client = yield* makeWorkflowClient([AuthOrchestrationReadScope], []);
    const snapshot = { workflows: [], runs: [workflowRun], questions: [] };
    const moved = { ...workflowRun, title: "Updated title" };
    assert.deepEqual(yield* Stream.runCollect(client[WS_METHODS.workflowsSubscribe]({})), [
      snapshot,
      { ...snapshot, runs: [moved] },
    ]);
    assert.deepEqual(
      yield* Stream.runCollect(client[WS_METHODS.workflowsSubscribe]({ changes: true })),
      [snapshot, { _tag: "changed", runs: [moved], removed: [], questions: [], closed: [] }],
    );
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect("a session that can only read sees a workflow run but cannot steer it", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const client = yield* makeWorkflowClient([AuthOrchestrationReadScope], calls);

    assert.equal((yield* client[WS_METHODS.workflowsGet]({ runId: "run-1" })).run.runId, "run-1");
    const refused = yield* Effect.all([
      client[WS_METHODS.workflowsAnswer]({ runId: "run-1", name: "approve", choice: "yes" }).pipe(
        Effect.flip,
      ),
      client[WS_METHODS.workflowsResume]({ runId: "run-1" }).pipe(Effect.flip),
      client[WS_METHODS.workflowsCancel]({ runId: "run-1" }).pipe(Effect.flip),
    ]);
    assert.deepEqual(
      refused.map((error) => error._tag),
      Array.from({ length: 3 }, () => "EnvironmentAuthorizationError"),
    );
    assert.deepEqual(calls, []);
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect("a worktree's thread ids include an archived thread that still uses it", () =>
  Effect.gen(function* () {
    const worktreePath = "/repo-worktrees/feature";
    const shell = (id: string, path: string, archivedAt: string | null = null) =>
      ({
        id: ThreadId.make(id),
        worktreePath: path,
        archivedAt,
      }) as unknown as OrchestrationV2ThreadShell;
    const active = [shell("thread:active", worktreePath), shell("thread:elsewhere", "/other")];
    const archived = [
      shell("thread:archived", worktreePath, "2026-11-01T00:00:00.000Z"),
      shell("thread:archived-elsewhere", "/other", "2026-11-01T00:00:00.000Z"),
    ];
    const tag = ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds;
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
        recent: new RecentEvents(0),
        eventLogId: "test-log",
        holdsCursor: () => true,
        latestApplicationSequence: Effect.succeed(0),
      }),
      // The lookup itself is real; only the stored thread paths are made up.
      Layer.mock(TaskFolders.TaskFolders)({
        worktreeThreadIds: (path) =>
          TaskFolders.findWorktreeThreadIds(
            [...active, ...archived].map((thread) => ({
              threadId: thread.id,
              worktreePath: thread.worktreePath!,
            })),
            path,
          ).pipe(Effect.provide(NodeServices.layer)),
      }),
    );
    const client = yield* RpcTest.makeClient(
      WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            candidate,
          ): candidate is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof tag> =>
            candidate !== tag,
        ),
      ),
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("worktree-threads-test"),
            subject: "worktree-threads-test",
            method: "browser-session-cookie",
            scopes: [AuthOrchestrationReadScope],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
        ),
      ),
    );

    const { threadIds } = yield* client[tag]({ worktreePath });
    assert.deepEqual(
      threadIds,
      [ThreadId.make("thread:active"), ThreadId.make("thread:archived")],
      "removing the worktree must warn about the archived thread that still uses it",
    );
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

const dispatchRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
    > => tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  ),
);

it.effect.each([
  { scopes: [AuthOrchestrationReadScope], outcome: "refused" },
  { scopes: [AuthSettingsWriteScope], outcome: "refused" },
  { scopes: [AuthOrchestrationOperateScope], outcome: false },
  { scopes: [AuthOrchestrationOperateScope, AuthProvidersManageScope], outcome: false },
  { scopes: [AuthOrchestrationOperateScope, AuthSettingsWriteScope], outcome: true },
])("a session with $scopes may remember a project's tool approval: $outcome", (testCase) =>
  Effect.gen(function* () {
    const mayRemember: Array<boolean> = [];
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({ enqueueCommand: (effect) => effect }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        dispatch: () =>
          Effect.gen(function* () {
            mayRemember.push(yield* CanRememberProjectApproval);
            return { sequence: 1, storedEvents: [] };
          }),
      }),
    );
    const client = yield* RpcTest.makeClient(dispatchRpcs).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("approval-test"),
            subject: "approval-test",
            method: "browser-session-cookie",
            scopes: testCase.scopes,
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(testCase.scopes))),
      ),
    );
    const respond = client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
      type: "runtime-request.respond",
      commandId: CommandId.make("remember"),
      threadId: ThreadId.make("thread"),
      requestId: RuntimeRequestId.make("request"),
      decision: "acceptAlways",
    });
    if (testCase.outcome === "refused") {
      assert.equal((yield* Effect.flip(respond))._tag, "EnvironmentAuthorizationError");
      assert.deepEqual(mayRemember, []);
    } else {
      yield* respond;
      assert.deepEqual(mayRemember, [testCase.outcome]);
    }
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

const threadReadRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      | typeof ORCHESTRATION_V2_WS_METHODS.getThreadHistoryPage
      | typeof ORCHESTRATION_V2_WS_METHODS.getThreadTranscript
    > =>
      tag !== ORCHESTRATION_V2_WS_METHODS.getThreadHistoryPage &&
      tag !== ORCHESTRATION_V2_WS_METHODS.getThreadTranscript,
  ),
);

it.effect.each([
  { scopes: [AuthOrchestrationReadScope], allowed: true },
  { scopes: [AuthSettingsWriteScope], allowed: false },
])("serves history pages and transcripts over the socket with $scopes: $allowed", (testCase) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread");
    const pageRequests: Array<ReadonlyArray<unknown>> = [];
    const page = { snapshotSequence: 3, items: [], nextCursor: null, hasMoreHistory: false };
    const transcript = {
      threadId,
      title: "Thread",
      updatedAt: DateTime.makeUnsafe("2026-12-25T00:00:00.000Z"),
      items: [],
    };
    let tooLarge = false;
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadHistoryPage: (...args) =>
          Effect.sync(() => {
            pageRequests.push(args);
            return page;
          }),
        getThreadTranscript: () =>
          Effect.suspend(() =>
            tooLarge
              ? Effect.fail(new ThreadManagement.ThreadTranscriptTooLargeError({ threadId }))
              : Effect.succeed(transcript),
          ),
      }),
    );
    const client = yield* RpcTest.makeClient(threadReadRpcs).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("thread-reads-test"),
            subject: "thread-reads-test",
            method: "browser-session-cookie",
            scopes: testCase.scopes,
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(testCase.scopes))),
      ),
    );
    const cursor = encodeThreadHistoryCursor({
      snapshotSequence: 3,
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("item"),
      position: 5,
    });
    const readPage = client[ORCHESTRATION_V2_WS_METHODS.getThreadHistoryPage]({
      threadId,
      cursor,
      throughEntryId: "entry",
      deferWork: true,
      compactIds: true,
    });
    const readTranscript = client[ORCHESTRATION_V2_WS_METHODS.getThreadTranscript]({
      threadId,
    }).pipe(Stream.runCollect);
    if (!testCase.allowed) {
      assert.equal((yield* Effect.flip(readPage))._tag, "EnvironmentAuthorizationError");
      assert.equal((yield* Effect.flip(readTranscript))._tag, "EnvironmentAuthorizationError");
      assert.deepEqual(pageRequests, []);
      return;
    }
    assert.deepInclude(yield* readPage, page);
    assert.deepEqual(yield* readTranscript, [transcript]);
    yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadHistoryPage]({
      threadId,
      cursor,
      view: "work",
    });
    assert.deepEqual(pageRequests, [
      [threadId, cursor, "entry", false, "deferred", false],
      [threadId, cursor, undefined, false, "work", false],
    ]);
    const invalid = client[ORCHESTRATION_V2_WS_METHODS.getThreadHistoryPage]({
      threadId,
      cursor: "not a cursor",
    });
    assert.equal((yield* Effect.flip(invalid))._tag, "OrchestrationV2GetThreadProjectionError");
    assert.equal(pageRequests.length, 2);
    tooLarge = true;
    assert.deepInclude(yield* Effect.flip(readTranscript), {
      _tag: "OrchestrationV2GetThreadTranscriptError",
      reason: "too-large",
    });
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);
