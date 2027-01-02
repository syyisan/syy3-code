import type { UsageProviderKind } from "@t3tools/contracts";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import { PI_FAUX_PROVIDER } from "@t3tools/provider-pi/server/usage";
import * as Schema from "effect/Schema";

import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import { mergeUsageCopies } from "./usageAggregation.ts";
import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";

const USAGE_SCAN_CACHE_VERSION = 18 as const;
const SPEED_COMPATIBLE_SINCE_VERSION = 4;

/**
 * An older server sharing that directory cannot read a newer cache and would
 * replace it, dropping saved usage for deleted transcripts. Separate files keep
 * the newer one; older files are removed once it is saved.
 */
export const SCAN_CACHE_FILE_NAME = "usage-scan-cache-v18.json";
export const LEGACY_SCAN_CACHE_FILE_NAMES = [
  "usage-scan-cache-v17.json",
  "usage-scan-cache-v16.json",
  "usage-scan-cache-v15.json",
  "usage-scan-cache-v14.json",
  "usage-scan-cache-v13.json",
  "usage-scan-cache-v12.json",
  "usage-scan-cache-v11.json",
  "usage-scan-cache-v10.json",
  "usage-scan-cache-v9.json",
  "usage-scan-cache-v8.json",
  "usage-scan-cache-v7.json",
  "usage-scan-cache-v6.json",
  "usage-scan-cache-v5.json",
  "usage-scan-cache.json",
] as const;

const SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  /** The owning session when Claude forks share the same immutable request records. */
  readonly sessionId?: string;
  readonly records: readonly UsageRecord[];
  /** Unterminated tail records stay separate because incremental parsing rereads them. */
  readonly tailRecords: readonly UsageRecord[];
  /** Whole-file timestamps, including diagnostics from the tentative tail. */
  readonly malformedRecords: readonly number[];
  readonly position: TranscriptParsePosition;
}

export type ScanCache = Map<string, CachedFile>;

function singleSession(records: readonly UsageRecord[], tail: readonly UsageRecord[]) {
  const id = records[0]?.sessionId;
  return records.every((r) => r.sessionId === id) && tail.every((r) => r.sessionId === id)
    ? id
    : undefined;
}

// Claude rewrites the session id when it forks a transcript. A matching request
// key alone is insufficient: streaming copies can still have different usage.
export function shareClaudeRecords(
  records: readonly UsageRecord[],
  tail: readonly UsageRecord[],
  pool: Pick<Map<string, UsageRecord>, "get" | "set">,
): Pick<CachedFile, "records" | "sessionId"> {
  const sessionId = singleSession(records, tail);
  if (sessionId === undefined) return { records };
  let shared = false;
  const pooled = records.map((record) => {
    const key = record.dedupeKey;
    if (key === null) return record;
    const saved = pool.get(key);
    if (saved === record) return record;
    if (
      saved !== undefined &&
      saved.timestampMs === record.timestampMs &&
      saved.model === record.model &&
      saved.speed === record.speed &&
      saved.rateModel === record.rateModel &&
      saved.modelCalls === record.modelCalls &&
      saved.unresolvedServiceTierTurnId === record.unresolvedServiceTierTurnId &&
      saved.cacheCreation1hTokens === record.cacheCreation1hTokens &&
      saved.reportedCostUsd === record.reportedCostUsd &&
      saved.totals.uncachedInputTokens === record.totals.uncachedInputTokens &&
      saved.totals.cachedInputTokens === record.totals.cachedInputTokens &&
      saved.totals.cacheCreationTokens === record.totals.cacheCreationTokens &&
      saved.totals.outputTokens === record.totals.outputTokens &&
      saved.totals.reasoningTokens === record.totals.reasoningTokens
    ) {
      shared = true;
      return saved;
    }
    pool.set(key, record);
    return record;
  });
  return shared ? { records: pooled, sessionId } : { records };
}

export function ownRecords(file: CachedFile): readonly UsageRecord[] {
  const sessionId = file.sessionId;
  return sessionId === undefined ? file.records : file.records.map((r) => ({ ...r, sessionId }));
}

type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  speed: number,
  rateModelIndex?: number | null,
  unresolvedServiceTierTurnId?: string | null,
  cacheCreation1hTokens?: number,
  modelCalls?: number,
];

interface SerializedFile {
  readonly s: number;
  readonly m: number;
  readonly p: UsageProviderKind;
  readonly r: readonly SerializedRecord[];
  readonly t: readonly SerializedRecord[];
  readonly mr: number;
  readonly mt?: readonly number[];
  readonly fi?: string;
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  readonly cs: unknown;
}

interface SerializedCache {
  readonly grokTurnFallback?: boolean;
  readonly grokCostOnce?: boolean;
  readonly piCacheWrite1h?: boolean;
  readonly codexRepeatedSnapshot?: boolean;
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
}

interface InternTables {
  readonly models: string[];
  readonly sessions: string[];
  readonly modelIndex: Map<string, number>;
  readonly sessionIndex: Map<string, number>;
}

function makeInternTables(): InternTables {
  return { models: [], sessions: [], modelIndex: new Map(), sessionIndex: new Map() };
}

function intern(table: string[], index: Map<string, number>, value: string): number {
  const existing = index.get(value);
  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);
  return next;
}

function serializeFile(entry: CachedFile, tables: InternTables): SerializedFile {
  const serializeRecord = (record: UsageRecord): SerializedRecord => [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, entry.sessionId ?? record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.dedupeKey,
    record.reportedCostUsd,
    SPEEDS.indexOf(record.speed),
    record.rateModel === undefined
      ? null
      : intern(tables.models, tables.modelIndex, record.rateModel),
    ...(record.modelCalls !== undefined && record.modelCalls > 1
      ? ([
          record.unresolvedServiceTierTurnId ?? null,
          record.cacheCreation1hTokens ?? 0,
          record.modelCalls,
        ] as const)
      : record.cacheCreation1hTokens !== undefined
        ? ([record.unresolvedServiceTierTurnId ?? null, record.cacheCreation1hTokens] as const)
        : record.unresolvedServiceTierTurnId !== undefined
          ? ([record.unresolvedServiceTierTurnId] as const)
          : ([] as const)),
  ];
  return {
    s: entry.size,
    m: entry.mtimeMs,
    p: entry.provider,
    r: entry.records.map(serializeRecord),
    t: entry.tailRecords.map(serializeRecord),
    mr: entry.malformedRecords.length,
    ...(entry.malformedRecords.length === 0 ? {} : { mt: entry.malformedRecords }),
    ...(entry.position.fileId === undefined ? {} : { fi: entry.position.fileId }),
    o: entry.position.resumeOffset,
    gl: entry.position.guardLength,
    gh: entry.position.guardHash,
    cs: entry.position.state,
  };
}

/** Yields the document in pieces so large caches never become one string; growing intern tables preserve indexes, retaining unused strings until restart. */
export function makeScanCacheWriter(): (
  cache: ScanCache,
  extra: Readonly<Record<string, unknown>>,
) => Iterable<string> {
  const tables = makeInternTables();
  function* encode(entries: readonly (readonly [string, CachedFile])[], extra: object) {
    yield '{"files":{';
    for (const [index, [path, entry]] of entries.entries()) {
      yield `${index === 0 ? "" : ","}${JSON.stringify(path)}:${JSON.stringify(serializeFile(entry, tables))}`;
    }
    // Encoded after the files, which may have added to the intern tables.
    const tail = JSON.stringify({
      ...extra,
      version: USAGE_SCAN_CACHE_VERSION,
      grokTurnFallback: true,
      grokCostOnce: true,
      piCacheWrite1h: true,
      codexRepeatedSnapshot: true,
      models: tables.models,
      sessions: tables.sessions,
    });
    yield `},${tail.slice(1)}`;
  }
  // Snapshot now: the encoding runs later, while the file is written.
  return (cache, extra) => encode([...cache], extra);
}

/**
 * Reads a document too large for one string, fed in chunks. The intern tables follow the files, so
 * each file stays as bytes, outside the JS heap, and is parsed when `decodeScanCache` reaches it.
 */
export function makeScanCacheReader() {
  const root: Record<string, unknown> = {};
  const files: Record<string, unknown> = {};
  let parts: Uint8Array[] = [];
  let depth = 0;
  let started = false;
  let inString = false;
  let escaped = false;
  let inFiles = false;
  let filePath: string | undefined;

  const take = () => {
    const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    parts = [];
    return bytes;
  };
  const text = (bytes: Uint8Array) =>
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  const endMember = () => {
    const bytes = take();
    if (!inFiles) {
      const member = text(bytes);
      if (member.trim() !== "") Object.assign(root, JSON.parse(`{${member}}`));
      return;
    }
    if (filePath === undefined) {
      if (text(bytes).trim() !== "") throw new SyntaxError("Malformed usage scan cache");
      return;
    }
    Object.defineProperty(files, filePath, {
      configurable: true,
      enumerable: true,
      get: () => {
        try {
          return JSON.parse(text(bytes));
        } catch {
          // Rejected by the decoder like any other corrupt entry.
          return undefined;
        }
      },
    });
    filePath = undefined;
  };

  return {
    push(chunk: Uint8Array) {
      let start = 0;
      const cut = (index: number) => {
        parts.push(chunk.subarray(start, index));
        start = index + 1;
      };
      for (let index = 0; index < chunk.length; index++) {
        const byte = chunk[index]!;
        if (inString) {
          if (escaped) escaped = false;
          else if (byte === 0x5c) escaped = true;
          else if (byte === 0x22) inString = false;
          continue;
        }
        if (depth === 0) {
          if (byte === 0x20 || (byte >= 0x09 && byte <= 0x0d)) continue;
          if (started || byte !== 0x7b) throw new SyntaxError("Malformed usage scan cache");
          started = true;
          depth = 1;
          start = index + 1;
          continue;
        }
        switch (byte) {
          case 0x22: // "
            inString = true;
            break;
          case 0x7b: // {
          case 0x5b: // [
            depth++;
            if (depth === 2 && byte === 0x7b) {
              cut(index);
              const key = take();
              if (text(key).trim() === '"files":') {
                inFiles = true;
                root.files = files;
              } else {
                parts = [key];
                start = index;
              }
            }
            break;
          case 0x7d: // }
          case 0x5d: // ]
            if (depth === 1 || (depth === 2 && inFiles)) {
              cut(index);
              endMember();
              inFiles = false;
            }
            depth--;
            break;
          case 0x2c: // ,
            if (depth === 1 || (depth === 2 && inFiles)) {
              cut(index);
              endMember();
            }
            break;
          case 0x3a: // :
            if (depth === 2 && inFiles) {
              cut(index);
              filePath = String(JSON.parse(text(take())));
            }
            break;
        }
      }
      if (depth > 0) parts.push(chunk.subarray(start));
    },
    /** Throws when the document was cut short. */
    end(): unknown {
      if (!started || depth !== 0) throw new SyntaxError("Truncated usage scan cache");
      return root;
    },
  };
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function decodeScanCache(
  document: unknown,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
  pool = new Map<string, UsageRecord>(),
): ScanCache {
  const cache: ScanCache = new Map();
  const isValidState = makeStateValidators(formats);
  if (typeof document !== "object" || document === null) return cache;

  const root = document as Partial<SerializedCache>;
  const version = root.version;
  if (
    typeof version !== "number" ||
    version < SPEED_COMPATIBLE_SINCE_VERSION ||
    version > USAGE_SCAN_CACHE_VERSION
  ) {
    return cache;
  }
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;

  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  // Reject entire corrupt entries; partial survivors would appear warm and hide usage until the file changes.
  const decodeRecords = (
    rows: readonly unknown[],
    provider: UsageProviderKind,
  ): UsageRecord[] | null => {
    const records: UsageRecord[] = [];
    for (const row of rows) {
      if (!isRecordArray(row) || row.length < 11) return null;
      const [
        timestampMs,
        modelIndex,
        sessionIndex,
        uncached,
        cached,
        cacheCreation,
        output,
        reasoning,
        dedupeKey,
        reportedCostUsd,
        speedIndex,
        rateModelIndex,
        unresolvedServiceTierTurnId,
        cacheCreation1h = 0,
        modelCalls = 1,
      ] = row as SerializedRecord;
      const speed = typeof speedIndex === "number" ? SPEEDS[speedIndex] : undefined;

      const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
      const rateModel = typeof rateModelIndex === "number" ? models[rateModelIndex] : undefined;
      if (
        typeof timestampMs !== "number" ||
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        (unresolvedServiceTierTurnId != null && typeof unresolvedServiceTierTurnId !== "string") ||
        !Number.isFinite(cacheCreation1h) ||
        typeof modelCalls !== "number" ||
        !Number.isFinite(modelCalls) ||
        modelCalls < 0 ||
        (rateModelIndex != null && rateModel === undefined) ||
        !Number.isFinite(uncached) ||
        !Number.isFinite(cached) ||
        !Number.isFinite(cacheCreation) ||
        !Number.isFinite(output) ||
        !Number.isFinite(reasoning) ||
        speed === undefined
      ) {
        return null;
      }

      // Unchanged and deleted transcripts may only exist in the cache, so the
      // parser cannot remove their previously saved synthetic rows.
      if (provider === "claude" && model === CLAUDE_SYNTHETIC_MODEL) continue;
      if (provider === "pi" && model.startsWith(`${PI_FAUX_PROVIDER}/`)) continue;

      const calls = Math.trunc(modelCalls);
      records.push({
        provider,
        timestampMs,
        model,
        ...(rateModel === undefined ? {} : { rateModel }),
        sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: cacheCreation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        ...(cacheCreation1h > 0 ? { cacheCreation1hTokens: cacheCreation1h } : {}),
        reportedCostUsd: typeof reportedCostUsd === "number" ? reportedCostUsd : null,
        speed,
        ...(calls > 1 ? { modelCalls: calls } : {}),
        ...(version >= 7 && unresolvedServiceTierTurnId != null
          ? { unresolvedServiceTierTurnId }
          : {}),
        dedupeKey:
          typeof dedupeKey !== "string"
            ? null
            : // Saved copies of moved transcripts must still match the re-parsed v17 key.
              provider === "grok" &&
                version < 17 &&
                dedupeKey.endsWith(`:${model}`) &&
                !dedupeKey.endsWith(`:${timestampMs}:${model}`)
              ? `${dedupeKey.slice(0, -model.length)}${timestampMs}:${model}`
              : dedupeKey,
      });
    }
    return records;
  };

  // Read one at a time: a streamed document parses each entry on access.
  for (const path of Object.keys(root.files)) {
    const raw: unknown = root.files[path];
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedFile>;
    if (typeof entry.s !== "number" || typeof entry.m !== "number") continue;
    if (entry.p === undefined) continue;
    const format = formats.get(entry.p);
    if (format === undefined) continue;
    if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) continue;
    const malformedCount = entry.mr === undefined ? 0 : entry.mr;
    if (!Number.isSafeInteger(malformedCount) || malformedCount < 0) continue;
    const malformedRecords = entry.mt ?? (malformedCount === 0 ? [] : undefined);
    if (
      malformedRecords !== undefined &&
      (!Array.isArray(malformedRecords) ||
        malformedRecords.length !== malformedCount ||
        !malformedRecords.every(Number.isFinite))
    )
      continue;
    // A count saved without dates cannot be limited to a window, so the file re-parses whole.
    const undated = malformedRecords === undefined;
    // Position fields feed byte offsets and a Buffer allocation in the reader,
    // so anything outside their real ranges must reject the entry: a bogus
    // guard length would otherwise fail every parse of the file, silently
    // dropping its usage instead of costing the documented cold re-parse.
    if (
      typeof entry.o !== "number" ||
      !Number.isSafeInteger(entry.o) ||
      entry.o < 0 ||
      typeof entry.gl !== "number" ||
      !Number.isSafeInteger(entry.gl) ||
      entry.gl < 0 ||
      entry.gl > GUARD_LENGTH ||
      entry.gl > entry.o ||
      typeof entry.gh !== "number" ||
      !Number.isFinite(entry.gh)
    ) {
      continue;
    }
    // Keep history for deleted rollouts, but re-parse incompatible reducer state: v13 Claude 1h writes,
    // v14 Codex ledgers, v15 rewound Codex counters (clean v14 stays served), v17 time-keyed Grok turns,
    // v18 Grok modelCalls, `grokTurnFallback` all-zero Grok model counts, `grokCostOnce` negative Grok
    // model costs, `piCacheWrite1h` Pi and OMP writes.
    const legacy =
      (entry.p === "claude" && version < 13) ||
      (entry.p === "grok" &&
        (version < 18 || root.grokTurnFallback !== true || root.grokCostOnce !== true)) ||
      ((entry.p === "pi" || entry.p === "omp") && root.piCacheWrite1h !== true) ||
      (format.state !== undefined &&
        (version < 6 ||
          // A repeated Codex snapshot could drop requests without counting a skipped record.
          (entry.p === "codex" && root.codexRepeatedSnapshot !== true)));
    // A corrupt state disqualifies the entry: resuming with it would attach
    // appended usage to the wrong model or replay fork-copied history.
    if (!legacy && !isValidState.get(entry.p)?.(entry.cs)) continue;
    const resumable = !legacy && !undated;

    const provider = entry.p;
    const records = decodeRecords(entry.r, provider);
    const tailRecords = decodeRecords(entry.t, provider);
    if (records === null || tailRecords === null) continue;

    cache.set(path, {
      size: legacy || undated ? -1 : entry.s,
      mtimeMs: entry.m,
      provider,
      ...(provider === "claude" ? shareClaudeRecords(records, tailRecords, pool) : { records }),
      tailRecords,
      malformedRecords: malformedRecords ?? [],
      position: resumable
        ? {
            ...(typeof entry.fi === "string" ? { fileId: entry.fi } : {}),
            resumeOffset: entry.o,
            guardLength: entry.gl,
            guardHash: entry.gh,
            state: entry.cs,
          }
        : { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
  }

  return cache;
}

function makeStateValidators(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ReadonlyMap<UsageProviderKind, (value: unknown) => boolean> {
  return new Map(
    [...formats].map(([provider, format]) => {
      const isState = format.state === undefined ? undefined : Schema.is(format.state.schema);
      return [
        provider,
        (value: unknown) => value === null || (isState !== undefined && isState(value)),
      ] as const;
    }),
  );
}

export function pruneScanCache(cache: ScanCache, retentionCutoffMs: number): number {
  let removed = 0;
  for (const [path, entry] of cache) {
    if (entry.mtimeMs < retentionCutoffMs) {
      cache.delete(path);
      removed += 1;
    }
  }
  return removed;
}

/** Pass only newline-terminated records: an unterminated tail can still change, so the aggregator merges it per scan. */
export function dedupeWithinFile(records: readonly UsageRecord[]): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  const firstIndex = new Map<string, number>();
  for (const record of records) {
    if (record.dedupeKey !== null) {
      const index = firstIndex.get(record.dedupeKey);
      if (index !== undefined) {
        kept[index] = mergeUsageCopies(kept[index]!, record);
        continue;
      }
      firstIndex.set(record.dedupeKey, kept.length);
    }
    kept.push(record);
  }
  return kept;
}
