import type {
  DesktopHostSnapshot,
  ResourceMonitorSnapshotEvent,
  ResourceMonitorHealth,
  ResourceMonitorHistory,
  ResourceMonitorHistoryBucket,
  ResourceMonitorProcess,
  ResourceMonitorProcessSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { emptyMonitorCounters, mergeProcesses, type ProcessState } from "./Model.ts";

const MAX_HISTORY_WINDOW_MS = 60 * 60_000;

export function normalizeResourceMonitorHistoryInput(input: {
  readonly windowMs: number;
  readonly bucketMs: number;
}): { readonly windowMs: number; readonly bucketMs: number } {
  const windowMs = Math.max(1_000, Math.min(MAX_HISTORY_WINDOW_MS, input.windowMs));
  return {
    windowMs,
    bucketMs: Math.max(1_000, Math.min(windowMs, input.bucketMs)),
  };
}

interface AggregateSample {
  readonly sampledAtMs: number;
  readonly cpuPercent: number;
  readonly rssBytes: number;
  readonly processCount: number;
  readonly ioReadBytes: number;
  readonly ioWriteBytes: number;
}

interface ProcessSummaryAccumulator {
  readonly firstSeenAt: DateTime.Utc;
  latest: ResourceMonitorProcess;
  cpuPercentTotal: number;
  maxCpuPercent: number;
  cpuTimeMs: number;
  peakRssBytes: number;
  ioReadBytes: number;
  ioWriteBytes: number;
  sampleCount: number;
}

const EMPTY_PID_SET: ReadonlySet<number> = new Set();
const EMPTY_START_TIMES: ReadonlyMap<number, number> = new Map();

function isLegacyBackendCategory(category: ResourceMonitorProcess["category"]): boolean {
  return (
    category === "server" ||
    category === "server-child" ||
    category === "provider-root" ||
    category === "terminal-root"
  );
}

export interface BuildResourceMonitorHistoryInput {
  readonly readAt: DateTime.Utc;
  readonly windowMs: number;
  readonly bucketMs: number;
  readonly sampleIntervalMs: number;
  readonly serverPid: number;
  readonly sidecarPid: Option.Option<number>;
  readonly desktopSnapshot: Option.Option<DesktopHostSnapshot>;
  readonly snapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>;
  readonly health: ResourceMonitorHealth;
}

export type ResourceMonitorHistoryWithLegacyBuckets = ResourceMonitorHistory & {
  readonly legacyBackendBuckets?: ReadonlyArray<ResourceMonitorHistoryBucket>;
};

function finalizeProcessSummaries(
  summaries: ReadonlyMap<string, ProcessSummaryAccumulator>,
): ReadonlyArray<ResourceMonitorProcessSummary> {
  const topProcesses: ResourceMonitorProcessSummary[] = [];
  for (const accumulator of summaries.values()) {
    const latest = accumulator.latest;
    topProcesses.push({
      identity: latest.identity,
      ppid: latest.ppid,
      depth: latest.depth,
      name: latest.name,
      command: latest.command,
      category: latest.category,
      firstSeenAt: accumulator.firstSeenAt,
      lastSeenAt: latest.lastSeenAt,
      currentCpuPercent: latest.cpuPercent,
      avgCpuPercent: accumulator.cpuPercentTotal / accumulator.sampleCount,
      maxCpuPercent: accumulator.maxCpuPercent,
      cpuTimeMs: accumulator.cpuTimeMs,
      currentRssBytes: latest.residentBytes,
      peakRssBytes: accumulator.peakRssBytes,
      ioReadBytes: accumulator.ioReadBytes,
      ioWriteBytes: accumulator.ioWriteBytes,
      ioSemantics: latest.ioSemantics,
      sampleCount: accumulator.sampleCount,
    });
  }
  return topProcesses.toSorted(
    (left, right) => right.cpuTimeMs - left.cpuTimeMs || right.peakRssBytes - left.peakRssBytes,
  );
}

function buildBuckets(input: {
  readonly samples: ReadonlyArray<AggregateSample>;
  readonly nowMs: number;
  readonly windowMs: number;
  readonly bucketMs: number;
}): ReadonlyArray<ResourceMonitorHistoryBucket> {
  const windowStartMs = input.nowMs - input.windowMs;
  const buckets: ResourceMonitorHistoryBucket[] = [];
  // Samples arrive sorted by sampledAtMs, so one cursor walks them across all buckets.
  let index = 0;
  for (let startedAtMs = windowStartMs; startedAtMs < input.nowMs; startedAtMs += input.bucketMs) {
    const endedAtMs = Math.min(input.nowMs, startedAtMs + input.bucketMs);
    const isLastBucket = endedAtMs === input.nowMs;
    while (index < input.samples.length && input.samples[index]!.sampledAtMs < startedAtMs) {
      index += 1;
    }
    let count = 0;
    let cpuTotal = 0;
    let maxCpuPercent = -Infinity;
    let maxRssBytes = -Infinity;
    let maxProcessCount = -Infinity;
    let ioReadBytes = 0;
    let ioWriteBytes = 0;
    while (index < input.samples.length) {
      const sample = input.samples[index]!;
      if (isLastBucket ? sample.sampledAtMs > endedAtMs : sample.sampledAtMs >= endedAtMs) {
        break;
      }
      count += 1;
      cpuTotal += sample.cpuPercent;
      maxCpuPercent = Math.max(maxCpuPercent, sample.cpuPercent);
      maxRssBytes = Math.max(maxRssBytes, sample.rssBytes);
      maxProcessCount = Math.max(maxProcessCount, sample.processCount);
      ioReadBytes += sample.ioReadBytes;
      ioWriteBytes += sample.ioWriteBytes;
      index += 1;
    }
    buckets.push({
      startedAt: DateTime.makeUnsafe(startedAtMs),
      endedAt: DateTime.makeUnsafe(endedAtMs),
      avgCpuPercent: count === 0 ? 0 : cpuTotal / count,
      maxCpuPercent: count === 0 ? 0 : maxCpuPercent,
      maxRssBytes: count === 0 ? 0 : maxRssBytes,
      ioReadBytes,
      ioWriteBytes,
      maxProcessCount: count === 0 ? 0 : maxProcessCount,
    });
  }
  return buckets;
}

export function buildResourceMonitorHistory(
  input: BuildResourceMonitorHistoryInput,
): ResourceMonitorHistoryWithLegacyBuckets & {
  readonly legacyBackendBuckets: ReadonlyArray<ResourceMonitorHistoryBucket>;
} {
  const readAtMs = DateTime.toEpochMillis(input.readAt);
  const { windowMs, bucketMs } = normalizeResourceMonitorHistoryInput(input);
  const windowStartMs = readAtMs - windowMs;
  const eligibleSnapshots: ResourceMonitorSnapshotEvent[] = [];
  let needsSort = false;
  let previousEligibleAtMs = -Infinity;
  for (const snapshot of input.snapshots) {
    if (!(snapshot.sampledAtUnixMs <= readAtMs)) continue;
    if (snapshot.sampledAtUnixMs < previousEligibleAtMs) {
      needsSort = true;
    }
    previousEligibleAtMs = snapshot.sampledAtUnixMs;
    eligibleSnapshots.push(snapshot);
  }
  if (needsSort) {
    eligibleSnapshots.sort((left, right) => left.sampledAtUnixMs - right.sampledAtUnixMs);
  }
  let firstInWindowIndex = 0;
  while (
    firstInWindowIndex < eligibleSnapshots.length &&
    eligibleSnapshots[firstInWindowIndex]!.sampledAtUnixMs < windowStartMs
  ) {
    firstInWindowIndex += 1;
  }
  const precedingSnapshot =
    firstInWindowIndex > 0 ? eligibleSnapshots[firstInWindowIndex - 1] : undefined;
  const startIndex = precedingSnapshot ? firstInWindowIndex - 1 : firstInWindowIndex;
  const aggregateSamples: AggregateSample[] = [];
  const legacyBackendAggregateSamples: AggregateSample[] = [];
  const processSummaries = new Map<string, ProcessSummaryAccumulator>();
  let processSampleCount = 0;
  const previous = new Map<string, ProcessState>();
  const counters = emptyMonitorCounters();
  let previousSnapshotAtMs: number | undefined;
  const fallbackElectronRootPids = new Set<number>();
  const fallbackElectronRootStartTimes = new Map<number, number>();
  Option.match(input.desktopSnapshot, {
    onNone: () => undefined,
    onSome: (desktopSnapshot) => {
      fallbackElectronRootPids.add(desktopSnapshot.electronPid);
      const creationTimeMs = desktopSnapshot.electronProcesses.find(
        (metric) => metric.pid === desktopSnapshot.electronPid,
      )?.creationTimeMs;
      if (creationTimeMs !== undefined) {
        fallbackElectronRootStartTimes.set(desktopSnapshot.electronPid, creationTimeMs);
      }
    },
  });

  for (let index = startIndex; index < eligibleSnapshots.length; index += 1) {
    const snapshot = eligibleSnapshots[index]!;
    const deltaWindowFraction =
      previousSnapshotAtMs !== undefined &&
      previousSnapshotAtMs < windowStartMs &&
      snapshot.sampledAtUnixMs > previousSnapshotAtMs
        ? Math.max(
            0,
            Math.min(
              1,
              (snapshot.sampledAtUnixMs - windowStartMs) /
                (snapshot.sampledAtUnixMs - previousSnapshotAtMs),
            ),
          )
        : 1;
    previousSnapshotAtMs = snapshot.sampledAtUnixMs;
    const externalProcesses = snapshot.externalProcesses;
    let electronRootPids: ReadonlySet<number>;
    let electronRootStartTimes: ReadonlyMap<number, number>;
    if (externalProcesses === undefined) {
      electronRootPids = fallbackElectronRootPids;
      electronRootStartTimes = fallbackElectronRootStartTimes;
    } else if (externalProcesses.length === 0) {
      electronRootPids = EMPTY_PID_SET;
      electronRootStartTimes = EMPTY_START_TIMES;
    } else {
      const pids = new Set<number>();
      const startTimes = new Map<number, number>();
      for (const process of externalProcesses) {
        pids.add(process.pid);
        if (process.startTimeMs !== undefined) {
          startTimes.set(process.pid, process.startTimeMs);
        }
      }
      electronRootPids = pids;
      electronRootStartTimes = startTimes;
    }
    const merged = mergeProcesses({
      serverPid: input.serverPid,
      sidecarPid: input.sidecarPid,
      fallbackSampledAtMs: snapshot.sampledAtUnixMs,
      nativeSnapshot: Option.some(snapshot),
      desktopSnapshot: Option.none(),
      electronRootPids,
      electronRootStartTimes,
      previous,
      counters,
      updatePrevious: true,
      accumulateCounters: false,
    });
    // Keep absent identities' baselines without copying every exited process on each sample.
    for (const [identityKey, state] of merged.previous) {
      previous.set(identityKey, state);
    }
    if (snapshot.sampledAtUnixMs < windowStartMs) {
      continue;
    }
    let ioReadTotal = 0;
    let ioWriteTotal = 0;
    let backendIoReadTotal = 0;
    let backendIoWriteTotal = 0;
    const scaleDeltas = deltaWindowFraction !== 1;
    for (const processDelta of merged.deltas) {
      const cpuTimeMs = scaleDeltas
        ? Math.round(processDelta.cpuTimeMs * deltaWindowFraction)
        : processDelta.cpuTimeMs;
      const ioReadBytes = scaleDeltas
        ? Math.round(processDelta.ioReadBytes * deltaWindowFraction)
        : processDelta.ioReadBytes;
      const ioWriteBytes = scaleDeltas
        ? Math.round(processDelta.ioWriteBytes * deltaWindowFraction)
        : processDelta.ioWriteBytes;
      ioReadTotal += ioReadBytes;
      ioWriteTotal += ioWriteBytes;
      if (isLegacyBackendCategory(processDelta.category)) {
        backendIoReadTotal += ioReadBytes;
        backendIoWriteTotal += ioWriteBytes;
      }
      const process = processDelta.process;
      const accumulator = processSummaries.get(processDelta.identityKey);
      if (accumulator === undefined) {
        processSummaries.set(processDelta.identityKey, {
          firstSeenAt: process.firstSeenAt,
          latest: process,
          cpuPercentTotal: process.cpuPercent,
          maxCpuPercent: process.cpuPercent,
          cpuTimeMs,
          peakRssBytes: process.residentBytes,
          ioReadBytes,
          ioWriteBytes,
          sampleCount: 1,
        });
      } else {
        accumulator.latest = process;
        accumulator.cpuPercentTotal += process.cpuPercent;
        accumulator.maxCpuPercent = Math.max(accumulator.maxCpuPercent, process.cpuPercent);
        accumulator.cpuTimeMs += cpuTimeMs;
        accumulator.peakRssBytes = Math.max(accumulator.peakRssBytes, process.residentBytes);
        accumulator.ioReadBytes += ioReadBytes;
        accumulator.ioWriteBytes += ioWriteBytes;
        accumulator.sampleCount += 1;
      }
    }
    processSampleCount += merged.deltas.length;
    aggregateSamples.push({
      sampledAtMs: snapshot.sampledAtUnixMs,
      cpuPercent: merged.groups.allT3.currentCpuPercent,
      rssBytes: merged.groups.allT3.currentRssBytes,
      processCount: merged.groups.allT3.processCount,
      ioReadBytes: ioReadTotal,
      ioWriteBytes: ioWriteTotal,
    });
    legacyBackendAggregateSamples.push({
      sampledAtMs: snapshot.sampledAtUnixMs,
      cpuPercent: merged.groups.backend.currentCpuPercent,
      rssBytes: merged.groups.backend.currentRssBytes,
      processCount: merged.groups.backend.processCount,
      ioReadBytes: backendIoReadTotal,
      ioWriteBytes: backendIoWriteTotal,
    });
  }

  return {
    readAt: input.readAt,
    windowMs,
    bucketMs,
    sampleIntervalMs: input.sampleIntervalMs,
    retainedSampleCount: aggregateSamples.length + processSampleCount,
    buckets: buildBuckets({ samples: aggregateSamples, nowMs: readAtMs, windowMs, bucketMs }),
    legacyBackendBuckets: buildBuckets({
      samples: legacyBackendAggregateSamples,
      nowMs: readAtMs,
      windowMs,
      bucketMs,
    }),
    topProcesses: finalizeProcessSummaries(processSummaries),
    health: input.health,
  };
}
