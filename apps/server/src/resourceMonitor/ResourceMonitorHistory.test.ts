import type {
  DesktopHostSnapshot,
  ResourceMonitorProcessSample,
  ResourceMonitorSnapshotEvent,
  ResourceMonitorHealth,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { buildResourceMonitorHistory } from "./ResourceMonitorHistory.ts";

const SERVER_PID = 100;
const ELECTRON_PID = 200;
const CHILD_PID = 300;
const STARTED_AT_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"));

function processSample(
  input: Partial<ResourceMonitorProcessSample> &
    Pick<ResourceMonitorProcessSample, "pid" | "ppid" | "startTimeMs">,
): ResourceMonitorProcessSample {
  return {
    runTimeMs: 1_000,
    name: `process-${input.pid}`,
    command: `process-${input.pid}`,
    status: "Running",
    cpuPercent: 0,
    cpuTimeMs: 0,
    residentBytes: 1_024,
    virtualBytes: 2_048,
    ioReadBytes: 0,
    ioWriteBytes: 0,
    ioSemantics: "storage",
    ...input,
  };
}

function snapshot(
  sequence: number,
  sampledAtUnixMs: number,
  childCpuTimeMs: number,
  childWriteBytes: number,
): ResourceMonitorSnapshotEvent {
  const processes = [
    processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
    processSample({
      pid: ELECTRON_PID,
      ppid: 1,
      startTimeMs: 20,
      name: "electron",
      command: "electron",
    }),
    processSample({
      pid: CHILD_PID,
      ppid: SERVER_PID,
      startTimeMs: 30,
      name: "codex",
      command: "codex app-server --label example",
      cpuTimeMs: childCpuTimeMs,
      ioWriteBytes: childWriteBytes,
    }),
  ];
  return {
    version: 3,
    type: "snapshot",
    sequence,
    sampledAtUnixMs,
    collectionDurationMicros: 100,
    scannedProcessCount: processes.length,
    retainedProcessCount: processes.length,
    inaccessibleProcessCount: 0,
    processes,
  };
}

const health: ResourceMonitorHealth = {
  native: {
    status: "healthy",
    lastSampleAt: Option.none(),
    lastError: Option.none(),
  },
  desktop: {
    status: "healthy",
    lastSampleAt: Option.none(),
    lastError: Option.none(),
  },
  sidecarVersion: Option.some("0.1.0"),
  sidecarPid: Option.some(400),
  restartCount: 0,
  collectionDurationMicros: 100,
  scannedProcessCount: 3,
  retainedProcessCount: 3,
  inaccessibleProcessCount: 0,
};

function desktopSnapshot(): DesktopHostSnapshot {
  const sampledAt = DateTime.makeUnsafe(STARTED_AT_MS + 1_000);
  return {
    version: 1,
    type: "desktopHost",
    sequence: 1,
    sampledAtUnixMs: STARTED_AT_MS + 1_000,
    electronPid: ELECTRON_PID,
    power: {
      source: "electron-main",
      idle: "false",
      idleSeconds: 0,
      locked: "false",
      suspended: false,
      onBattery: "false",
      lowPowerMode: "unknown",
      thermalState: "nominal",
      stale: false,
      updatedAt: sampledAt,
    },
    speedLimitPercent: Option.none(),
    electronProcesses: [
      {
        pid: ELECTRON_PID,
        creationTimeMs: 20,
        type: "Browser",
        cpuPercent: 999,
        idleWakeupsPerSecond: 999,
        workingSetBytes: 999_999,
        peakWorkingSetBytes: 999_999,
      },
    ],
  };
}

describe("buildResourceMonitorHistory", () => {
  it("replays native snapshots on demand without applying current Electron metrics", () => {
    const history = buildResourceMonitorHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 2_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.some(400),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots: [
        snapshot(1, STARTED_AT_MS, 100, 1_000),
        snapshot(2, STARTED_AT_MS + 1_000, 350, 5_000),
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    const electron = history.topProcesses.find((process) => process.identity.pid === ELECTRON_PID);
    expect(child?.sampleCount).toBe(2);
    expect(child).toMatchObject({ name: "codex", command: "codex" });
    expect(child?.cpuTimeMs).toBe(250);
    expect(child?.ioWriteBytes).toBe(4_000);
    expect(electron?.category).toBe("electron-main");
    expect(electron?.currentRssBytes).toBe(1_024);
    expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(4_000);
  });

  it("uses observed RSS for the history-window peak instead of the lifetime process peak", () => {
    const first = snapshot(1, STARTED_AT_MS, 100, 1_000);
    const second = snapshot(2, STARTED_AT_MS + 1_000, 200, 2_000);
    const history = buildResourceMonitorHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 2_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        {
          ...first,
          processes: first.processes.map((process) =>
            process.pid === CHILD_PID
              ? { ...process, residentBytes: 2_000, peakResidentBytes: 50_000 }
              : process,
          ),
        },
        {
          ...second,
          processes: second.processes.map((process) =>
            process.pid === CHILD_PID
              ? { ...process, residentBytes: 3_000, peakResidentBytes: 60_000 }
              : process,
          ),
        },
      ],
      health,
    });

    expect(
      history.topProcesses.find((process) => process.identity.pid === CHILD_PID)?.peakRssBytes,
    ).toBe(3_000);
  });

  it("retains cumulative baselines while a process is absent from an intermediate sample", () => {
    const first = snapshot(1, STARTED_AT_MS, 100, 1_000);
    const absent = snapshot(2, STARTED_AT_MS + 1_000, 0, 0);
    const returned = snapshot(3, STARTED_AT_MS + 2_000, 350, 5_000);
    const history = buildResourceMonitorHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 3_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        first,
        {
          ...absent,
          processes: absent.processes.filter((process) => process.pid !== CHILD_PID),
        },
        returned,
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    expect(child?.cpuTimeMs).toBe(250);
    expect(child?.ioWriteBytes).toBe(4_000);
  });

  it("uses the preceding sample as a baseline without attributing pre-window deltas", () => {
    const readAtMs = STARTED_AT_MS + 10_000;
    const history = buildResourceMonitorHistory({
      readAt: DateTime.makeUnsafe(readAtMs),
      windowMs: 5_000,
      bucketMs: 5_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        snapshot(1, STARTED_AT_MS, 100, 1_000),
        snapshot(2, STARTED_AT_MS + 5_000, 600, 6_000),
        snapshot(3, readAtMs + 1_000, 10_000, 20_000),
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    expect(child?.sampleCount).toBe(1);
    expect(child?.cpuTimeMs).toBe(0);
    expect(child?.ioWriteBytes).toBe(0);
    expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(0);
    expect(
      history.buckets.every((bucket) => DateTime.toEpochMillis(bucket.startedAt) <= readAtMs),
    ).toBe(true);
  });

  it("prorates a cumulative delta that crosses the history window boundary", () => {
    const readAtMs = STARTED_AT_MS + 10_000;
    const history = buildResourceMonitorHistory({
      readAt: DateTime.makeUnsafe(readAtMs),
      windowMs: 5_000,
      bucketMs: 5_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        snapshot(1, STARTED_AT_MS, 100, 1_000),
        snapshot(2, STARTED_AT_MS + 7_500, 850, 8_500),
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    expect(child?.cpuTimeMs).toBe(250);
    expect(child?.ioWriteBytes).toBe(2_500);
    expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(2_500);
  });

  it("replays the Electron root identity recorded with each native sample", () => {
    const oldElectron = snapshot(1, STARTED_AT_MS, 100, 1_000);
    const restartedElectron = snapshot(2, STARTED_AT_MS + 1_000, 200, 2_000);
    const history = buildResourceMonitorHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 2_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        {
          ...oldElectron,
          externalProcesses: [{ pid: ELECTRON_PID, startTimeMs: 20 }],
        },
        {
          ...restartedElectron,
          externalProcesses: [{ pid: 201, startTimeMs: 40 }],
          processes: [
            ...restartedElectron.processes.filter((process) => process.pid !== ELECTRON_PID),
            processSample({
              pid: ELECTRON_PID,
              ppid: SERVER_PID,
              startTimeMs: 999,
              name: "reused",
              command: "unrelated process",
            }),
            processSample({
              pid: 201,
              ppid: 1,
              startTimeMs: 40,
              name: "electron",
              command: "electron",
            }),
          ],
        },
      ],
      health,
    });

    expect(
      history.topProcesses.find(
        (process) => process.identity.pid === ELECTRON_PID && process.identity.startTimeMs === 20,
      )?.category,
    ).toBe("electron-main");
    expect(
      history.topProcesses.find(
        (process) => process.identity.pid === ELECTRON_PID && process.identity.startTimeMs === 999,
      ),
    ).toMatchObject({ category: "server-child", command: "reused" });
    expect(history.topProcesses.find((process) => process.identity.pid === 201)?.category).toBe(
      "electron-main",
    );
  });

  it("summarizes per-process deltas from the preceding baseline and splits a reused PID", () => {
    const windowMs = 20_000;
    const bucketMs = 10_000;
    const readAtMs = STARTED_AT_MS + 30_000;
    const precedingAtMs = STARTED_AT_MS + 5_000;
    const firstInWindowAtMs = STARTED_AT_MS + 15_000;
    const secondInWindowAtMs = STARTED_AT_MS + 25_000;

    const makeSnap = (
      sequence: number,
      sampledAtUnixMs: number,
      processes: ReadonlyArray<ResourceMonitorProcessSample>,
    ): ResourceMonitorSnapshotEvent => ({
      version: 3,
      type: "snapshot",
      sequence,
      sampledAtUnixMs,
      collectionDurationMicros: 100,
      scannedProcessCount: processes.length,
      retainedProcessCount: processes.length,
      inaccessibleProcessCount: 0,
      externalProcesses: [],
      processes: [...processes],
    });

    const preceding = makeSnap(1, precedingAtMs, [
      processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
      processSample({
        pid: CHILD_PID,
        ppid: SERVER_PID,
        startTimeMs: 30,
        cpuTimeMs: 100,
        cpuPercent: 90,
        residentBytes: 99_999,
        ioWriteBytes: 1_000,
      }),
    ]);
    const inWindow1 = makeSnap(2, firstInWindowAtMs, [
      processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
      processSample({
        pid: CHILD_PID,
        ppid: SERVER_PID,
        startTimeMs: 30,
        cpuTimeMs: 300,
        cpuPercent: 2,
        residentBytes: 2_048,
        ioWriteBytes: 3_000,
      }),
    ]);
    const inWindow2 = makeSnap(3, secondInWindowAtMs, [
      processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
      processSample({
        pid: CHILD_PID,
        ppid: SERVER_PID,
        startTimeMs: 99,
        cpuTimeMs: 50,
        cpuPercent: 5,
        residentBytes: 4_096,
        ioWriteBytes: 500,
      }),
    ]);

    const history = buildResourceMonitorHistory({
      readAt: DateTime.makeUnsafe(readAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [preceding, inWindow1, inWindow2],
      health,
    });

    const originalChild = history.topProcesses.find(
      (process) => process.identity.pid === CHILD_PID && process.identity.startTimeMs === 30,
    );
    const reusedChild = history.topProcesses.find(
      (process) => process.identity.pid === CHILD_PID && process.identity.startTimeMs === 99,
    );

    expect(originalChild).toMatchObject({
      sampleCount: 1,
      firstSeenAt: DateTime.makeUnsafe(precedingAtMs),
      lastSeenAt: DateTime.makeUnsafe(firstInWindowAtMs),
      cpuTimeMs: 100,
      ioWriteBytes: 1_000,
      peakRssBytes: 2_048,
      maxCpuPercent: 2,
    });
    expect(reusedChild).toMatchObject({
      sampleCount: 1,
      firstSeenAt: DateTime.makeUnsafe(secondInWindowAtMs),
      lastSeenAt: DateTime.makeUnsafe(secondInWindowAtMs),
      cpuTimeMs: 0,
      ioWriteBytes: 0,
      peakRssBytes: 4_096,
    });
  });
});

describe("buildResourceMonitorHistory tree replay", () => {
  const GIT_PID = 302;
  const ELECTRON_ROOT = { pid: ELECTRON_PID, startTimeMs: ELECTRON_PID * 100 };
  const read = (snapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>, readAtMs: number) =>
    buildResourceMonitorHistory({
      readAt: DateTime.makeUnsafe(readAtMs),
      windowMs: 60_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.some(400),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots,
      health,
    });

  // Server -> node provider -> shell -> git, plus an Electron root with a renderer.
  function treeSnapshot(
    sequence: number,
    change: (process: ResourceMonitorProcessSample) => ResourceMonitorProcessSample = (p) => p,
    options: Pick<ResourceMonitorSnapshotEvent, "externalProcesses"> = {
      externalProcesses: [ELECTRON_ROOT],
    },
  ): ResourceMonitorSnapshotEvent {
    const tree: ReadonlyArray<readonly [pid: number, ppid: number, name: string]> = [
      [SERVER_PID, 1, "t3"],
      [ELECTRON_PID, 1, "electron"],
      [ELECTRON_PID + 1, ELECTRON_PID, "renderer"],
      [CHILD_PID, SERVER_PID, "node"],
      [CHILD_PID + 1, CHILD_PID, "zsh"],
      [GIT_PID, CHILD_PID + 1, "git"],
    ];
    const processes = tree.map(([pid, ppid, name]) =>
      change(
        processSample({
          pid,
          ppid,
          startTimeMs: pid * 100,
          name,
          command: name === "node" ? "codex" : name,
          cpuTimeMs: sequence * (pid % 7) * 40,
          residentBytes: pid * 1_000 + sequence,
          ioReadBytes: sequence * pid,
          ioWriteBytes: sequence * 2 * pid,
        }),
      ),
    );
    return {
      ...snapshot(sequence, STARTED_AT_MS + sequence * 1_000, 0, 0),
      ...options,
      processes,
    };
  }

  it("reuses the tree layout for unchanged samples without re-walking parent links", () => {
    let parentLinkReads = 0;
    const counted = ({ ppid, ...rest }: ResourceMonitorProcessSample) => ({
      ...rest,
      get ppid() {
        parentLinkReads += 1;
        return ppid;
      },
    });
    const snapshots = Array.from({ length: 60 }, (_, index) => treeSnapshot(index + 1, counted));
    read(snapshots.slice(0, 1), STARTED_AT_MS + 1_500);
    const firstSampleReads = parentLinkReads;
    parentLinkReads = 0;
    read(snapshots, STARTED_AT_MS + 60_500);
    const readsPerUnchangedSample = (parentLinkReads - firstSampleReads) / (snapshots.length - 1);
    expect(
      readsPerUnchangedSample,
      "parent links re-walked per unchanged process tree sample",
    ).toBeLessThanOrEqual(2 * snapshots[0]!.processes.length);
  });

  it("matches a full merge of every sample across tree changes", () => {
    const update =
      (pid: number, fields: Partial<ResourceMonitorProcessSample>) => (sequence: number) =>
        treeSnapshot(sequence, (process) =>
          process.pid === pid ? { ...process, ...fields } : process,
        );
    const roots =
      (externalProcesses: ResourceMonitorSnapshotEvent["externalProcesses"]) =>
      (sequence: number) =>
        treeSnapshot(sequence, undefined, externalProcesses ? { externalProcesses } : {});
    const withProcesses =
      (edit: (processes: ResourceMonitorProcessSample[]) => ResourceMonitorProcessSample[]) =>
      (sequence: number) => {
        const sample = treeSnapshot(sequence);
        return { ...sample, processes: edit([...sample.processes]) };
      };
    const base = (sequence: number) => treeSnapshot(sequence);
    // Runs of three samples, each change between unchanged runs so one field must invalidate the
    // layout, and a 40s gap before the last run.
    const runs = [
      base,
      update(CHILD_PID, { cpuTimeMs: 5 }),
      base,
      update(GIT_PID, { startTimeMs: 9_999 }),
      base,
      update(ELECTRON_PID + 1, { ppid: SERVER_PID }),
      base,
      update(CHILD_PID, { command: "claude" }),
      base,
      update(GIT_PID, { name: "git-remote-https" }),
      base,
      update(ELECTRON_PID + 1, { command: "renderer --type=renderer" }),
      base,
      update(ELECTRON_PID + 1, { electronRole: "gpu" }),
      base,
      withProcesses((processes) => processes.filter((process) => process.pid !== GIT_PID)),
      base,
      roots([]),
      base,
      roots([{ pid: ELECTRON_PID, startTimeMs: 50_000 }]),
      base,
      roots([{ pid: ELECTRON_PID }]),
      roots(undefined),
      base,
      withProcesses((processes) => [...processes, { ...processes[5]!, ppid: 1, startTimeMs: 1 }]),
      base,
    ];
    const snapshots = runs.flatMap((run, runIndex) =>
      [1, 2, 3].map((offset) => {
        const sample = run(runIndex * 3 + offset);
        const gapMs = runIndex === runs.length - 1 ? 40_000 : 0;
        return { ...sample, sampledAtUnixMs: sample.sampledAtUnixMs + gapMs };
      }),
    );
    // A repeated identical server row changes no output but leaves no layout to reuse.
    const fullMerge = snapshots.map((sample) => ({
      ...sample,
      processes: [...sample.processes, sample.processes[0]!],
    }));
    // Read as each run ends, while its last sample still sets every process's latest fields.
    for (const readAtMs of snapshots
      .filter((_, index) => index % 3 === 2)
      .map((sample) => sample.sampledAtUnixMs + 500)) {
      expect(read(snapshots, readAtMs)).toEqual(read(fullMerge, readAtMs));
    }
  });
});
