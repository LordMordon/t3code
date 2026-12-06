import {
  type EnvironmentId,
  type HostPressure,
  type HostPressureLevel,
  type HostResourcesSnapshot,
  type HostResourcesWindowKey,
  worstHostPressureLevel,
} from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentConnectionPresentation } from "../connection/presentation.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import { executeAtomQuery } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

const HOST_PRESSURE_RANK: Record<HostPressureLevel, number> = {
  none: 0,
  elevated: 1,
  severe: 2,
};

export const SYSTEM_USAGE_WINDOWS = ["30m", "6h", "24h"] as const;
export type SystemUsageWindowKey = HostResourcesWindowKey;
export const SYSTEM_USAGE_BUCKET_COUNT = 30;

const SYSTEM_USAGE_BUCKET_DURATION_MS: Record<SystemUsageWindowKey, number> = {
  "30m": 60_000,
  "6h": 720_000,
  "24h": 2_880_000,
};

const UTILIZATION_BAR_NEUTRAL_COLOR = "#71717a";

const UTILIZATION_COLOR_STOPS: readonly {
  readonly at: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
}[] = [
  { at: 0, r: 0x30, g: 0xa4, b: 0x6c }, // #30a46c
  { at: 50, r: 0xd9, g: 0xa5, b: 0x14 }, // #d9a514
  { at: 75, r: 0xe0, g: 0x6c, b: 0x2b }, // #e06c2b
  { at: 95, r: 0xe5, g: 0x48, b: 0x4d }, // #e5484d
];

function toHexByte(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, "0");
}

/** Smooth green-to-red hex color across 0% (#30a46c) -> 50% (#d9a514) -> 75% (#e06c2b) -> 95-100% (#e5484d). */
export function utilizationBarColor(percent: number | null | undefined): string {
  if (percent == null || !Number.isFinite(percent)) {
    return UTILIZATION_BAR_NEUTRAL_COLOR;
  }
  const clamped = Math.max(0, Math.min(100, percent));
  const first = UTILIZATION_COLOR_STOPS[0]!;
  const last = UTILIZATION_COLOR_STOPS[UTILIZATION_COLOR_STOPS.length - 1]!;
  if (clamped <= first.at) {
    return `#${toHexByte(first.r)}${toHexByte(first.g)}${toHexByte(first.b)}`;
  }
  if (clamped >= last.at) {
    return `#${toHexByte(last.r)}${toHexByte(last.g)}${toHexByte(last.b)}`;
  }
  for (let i = 0; i < UTILIZATION_COLOR_STOPS.length - 1; i++) {
    const start = UTILIZATION_COLOR_STOPS[i]!;
    const end = UTILIZATION_COLOR_STOPS[i + 1]!;
    if (clamped <= end.at) {
      const t = (clamped - start.at) / (end.at - start.at);
      const r = start.r + (end.r - start.r) * t;
      const g = start.g + (end.g - start.g) * t;
      const b = start.b + (end.b - start.b) * t;
      return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    }
  }
  return `#${toHexByte(last.r)}${toHexByte(last.g)}${toHexByte(last.b)}`;
}

export interface DerivedHostMetrics {
  readonly sampledAt: number;
  readonly windowKey: SystemUsageWindowKey | null;
  readonly windowSampleCount: number;
  readonly bucketCount: number;
  readonly bucketDurationMs: number;
  readonly cpuBuckets: readonly (number | null)[];
  readonly memoryBuckets: readonly (number | null)[];
  readonly diskBuckets: readonly (number | null)[];
  readonly cpuPercent: number | null;
  readonly peakCpuPercent: number | null;
  readonly currentCpuPercent: number | null;
  readonly cpuCount: number;
  readonly memoryUsedBytes: number;
  readonly memoryAvailableBytes: number;
  readonly memoryTotalBytes: number;
  readonly memoryUsedPercent: number | null;
  readonly peakMemoryUsedPercent: number | null;
  readonly currentMemoryUsedPercent: number | null;
  readonly diskUsedBytes: number | null;
  readonly diskFreeBytes: number | null;
  readonly diskTotalBytes: number | null;
  readonly diskUsedPercent: number | null;
  readonly peakDiskUsedPercent: number | null;
  readonly currentDiskUsedPercent: number | null;
}

export interface SystemUsageEnvironmentEntry {
  readonly connected: boolean;
  readonly snapshot: HostResourcesSnapshot | null | undefined;
}

export interface AggregatedSystemUsage {
  readonly totalEnvironmentCount: number;
  readonly connectedEnvironmentCount: number;
  readonly reportingEnvironmentCount: number;
  /** The newest sample among the reporting hosts. */
  readonly sampledAt: number | null;
  readonly totalCpuCores: number;
  /** Window averages; null when no host reports history. */
  readonly cpuPercent: number | null;
  readonly memoryUsedPercent: number | null;
  readonly diskUsedPercent: number | null;
  readonly peakCpuPercent: number | null;
  readonly peakMemoryUsedPercent: number | null;
  readonly peakDiskUsedPercent: number | null;
  readonly currentCpuPercent: number | null;
  readonly currentMemoryUsedPercent: number | null;
  readonly currentDiskUsedPercent: number | null;
  readonly memoryUsedBytes: number;
  readonly memoryAvailableBytes: number;
  readonly memoryTotalBytes: number;
  readonly diskUsedBytes: number | null;
  readonly diskFreeBytes: number | null;
  readonly diskTotalBytes: number | null;
  readonly bucketCount: number;
  readonly bucketDurationMs: number;
  readonly cpuBuckets: readonly (number | null)[];
  readonly memoryBuckets: readonly (number | null)[];
  readonly diskBuckets: readonly (number | null)[];
}

function clampPercent(fraction: number): number | null {
  if (!Number.isFinite(fraction)) return null;
  return Math.max(0, Math.min(1, fraction)) * 100;
}

function roundBucketPercent(percent: number | null | undefined): number | null {
  if (percent == null || !Number.isFinite(percent)) return null;
  return Math.round(Math.max(0, Math.min(100, percent)));
}

function fallbackBuckets(
  bucketCount: number,
  currentPercent: number | null,
): readonly (number | null)[] {
  const buckets: Array<number | null> = Array.from({ length: bucketCount }, () => null);
  if (bucketCount > 0) {
    buckets[bucketCount - 1] = roundBucketPercent(currentPercent);
  }
  return buckets;
}

function normalizeBuckets(
  raw: readonly (number | null)[] | undefined,
  bucketCount: number,
  currentPercent: number | null,
): readonly (number | null)[] {
  if (raw === undefined || raw.length === 0) {
    return fallbackBuckets(bucketCount, currentPercent);
  }
  const buckets: Array<number | null> = Array.from({ length: bucketCount }, () => null);
  const offset = raw.length - bucketCount;
  for (let i = 0; i < bucketCount; i++) {
    const sourceIndex = offset + i;
    if (sourceIndex >= 0 && sourceIndex < raw.length) {
      buckets[i] = roundBucketPercent(raw[sourceIndex]);
    }
  }
  return buckets;
}

function finalizeAggregatedBuckets(
  weightedSums: Float64Array,
  weightSums: Float64Array,
  fallbackSums: Float64Array,
  fallbackCounts: Uint32Array,
  bucketCount: number,
): readonly (number | null)[] {
  const buckets: Array<number | null> = Array.from({ length: bucketCount }, () => null);
  for (let i = 0; i < bucketCount; i++) {
    const weight = weightSums[i] ?? 0;
    if (weight > 0) {
      buckets[i] = roundBucketPercent((weightedSums[i] ?? 0) / weight);
    } else {
      const count = fallbackCounts[i] ?? 0;
      if (count > 0) {
        buckets[i] = roundBucketPercent((fallbackSums[i] ?? 0) / count);
      }
    }
  }
  return buckets;
}

function accumulateHostBuckets(
  hostBuckets: readonly (number | null)[],
  bucketCount: number,
  weight: number,
  weightedSums: Float64Array,
  weightSums: Float64Array,
  fallbackSums: Float64Array,
  fallbackCounts: Uint32Array,
): void {
  const offset = hostBuckets.length - bucketCount;
  for (let i = 0; i < bucketCount; i++) {
    const sourceIndex = offset + i;
    if (sourceIndex < 0 || sourceIndex >= hostBuckets.length) continue;
    const raw = hostBuckets[sourceIndex];
    if (raw == null || !Number.isFinite(raw)) continue;
    const clamped = Math.max(0, Math.min(100, raw));
    fallbackSums[i] = (fallbackSums[i] ?? 0) + clamped;
    fallbackCounts[i] = (fallbackCounts[i] ?? 0) + 1;
    if (weight > 0) {
      weightedSums[i] = (weightedSums[i] ?? 0) + clamped * weight;
      weightSums[i] = (weightSums[i] ?? 0) + weight;
    }
  }
}

function createBucketAccumulator(bucketCount: number) {
  const weightedSums = new Float64Array(bucketCount);
  const weightSums = new Float64Array(bucketCount);
  const fallbackSums = new Float64Array(bucketCount);
  const fallbackCounts = new Uint32Array(bucketCount);
  return {
    add: (hostBuckets: readonly (number | null)[], weight: number) =>
      accumulateHostBuckets(
        hostBuckets,
        bucketCount,
        weight,
        weightedSums,
        weightSums,
        fallbackSums,
        fallbackCounts,
      ),
    finish: () =>
      finalizeAggregatedBuckets(
        weightedSums,
        weightSums,
        fallbackSums,
        fallbackCounts,
        bucketCount,
      ),
  };
}

function highestBucket(buckets: readonly (number | null)[]): number | null {
  let highest: number | null = null;
  for (const bucket of buckets) {
    if (bucket !== null && (highest === null || bucket > highest)) highest = bucket;
  }
  return highest;
}

export function compareHostPressureLevel(a: HostPressureLevel, b: HostPressureLevel): number {
  return HOST_PRESSURE_RANK[a] - HOST_PRESSURE_RANK[b];
}

export function maxHostPressureLevel(pressure: HostPressure | null | undefined): HostPressureLevel {
  return pressure == null ? "none" : worstHostPressureLevel(pressure);
}

export function deriveHostMetrics(
  snapshot: HostResourcesSnapshot,
  windowKey?: SystemUsageWindowKey,
): DerivedHostMetrics;
export function deriveHostMetrics(
  snapshot: HostResourcesSnapshot | null | undefined,
  windowKey?: SystemUsageWindowKey,
): DerivedHostMetrics | null;
export function deriveHostMetrics(
  snapshot: HostResourcesSnapshot | null | undefined,
  windowKey?: SystemUsageWindowKey,
): DerivedHostMetrics | null {
  if (snapshot == null) return null;

  const currentCpuPercent =
    snapshot.cpuUtilization === null ? null : clampPercent(snapshot.cpuUtilization);
  const cpuCount = Math.max(0, snapshot.cpuCount);

  const memoryTotalBytes = Math.max(0, snapshot.totalMemoryBytes);
  const memoryAvailableBytes = Math.min(
    memoryTotalBytes,
    Math.max(0, snapshot.availableMemoryBytes),
  );
  const memoryUsedBytes = Math.max(0, memoryTotalBytes - memoryAvailableBytes);
  const currentMemoryUsedPercent =
    memoryTotalBytes > 0 ? clampPercent(memoryUsedBytes / memoryTotalBytes) : null;

  const rawDiskFree = snapshot.diskFreeBytes ?? null;
  const rawDiskTotal = snapshot.diskTotalBytes ?? null;
  const diskTotalBytes = rawDiskTotal !== null && rawDiskTotal > 0 ? rawDiskTotal : null;
  const diskFreeBytes =
    rawDiskFree === null
      ? null
      : diskTotalBytes !== null
        ? Math.min(diskTotalBytes, rawDiskFree)
        : rawDiskFree;
  const diskUsedBytes =
    diskTotalBytes !== null && diskFreeBytes !== null
      ? Math.max(0, diskTotalBytes - diskFreeBytes)
      : null;
  const currentDiskUsedPercent =
    diskTotalBytes !== null && diskUsedBytes !== null
      ? clampPercent(diskUsedBytes / diskTotalBytes)
      : null;

  // Byte amounts always describe the live sample; only the percentages below are window averages.
  const live = {
    sampledAt: snapshot.sampledAt,
    currentCpuPercent,
    cpuCount,
    memoryUsedBytes,
    memoryAvailableBytes,
    memoryTotalBytes,
    currentMemoryUsedPercent,
    diskUsedBytes,
    diskFreeBytes,
    diskTotalBytes,
    currentDiskUsedPercent,
  };

  const rawWindowSummary = windowKey !== undefined ? snapshot.windows?.[windowKey] : undefined;
  const windowSummary =
    rawWindowSummary !== undefined && rawWindowSummary.sampleCount > 0
      ? rawWindowSummary
      : undefined;
  const defaultBucketDurationMs = SYSTEM_USAGE_BUCKET_DURATION_MS[windowKey ?? "30m"];

  if (windowSummary === undefined) {
    const bucketCount = SYSTEM_USAGE_BUCKET_COUNT;
    return {
      ...live,
      windowKey: null,
      windowSampleCount: 0,
      bucketCount,
      bucketDurationMs: defaultBucketDurationMs,
      cpuBuckets: fallbackBuckets(bucketCount, currentCpuPercent),
      memoryBuckets: fallbackBuckets(bucketCount, currentMemoryUsedPercent),
      diskBuckets: fallbackBuckets(bucketCount, currentDiskUsedPercent),
      cpuPercent: null,
      peakCpuPercent: null,
      memoryUsedPercent: null,
      peakMemoryUsedPercent: null,
      diskUsedPercent: null,
      peakDiskUsedPercent: null,
    };
  }

  const bucketCount = windowSummary.bucketCount ?? SYSTEM_USAGE_BUCKET_COUNT;
  const percentOf = (ratio: number | null | undefined) =>
    ratio == null ? null : clampPercent(ratio);

  return {
    ...live,
    windowKey: windowKey ?? null,
    windowSampleCount: windowSummary.sampleCount,
    bucketCount,
    bucketDurationMs: windowSummary.bucketDurationMs ?? defaultBucketDurationMs,
    cpuBuckets: normalizeBuckets(windowSummary.cpuBuckets, bucketCount, currentCpuPercent),
    memoryBuckets: normalizeBuckets(
      windowSummary.memoryBuckets,
      bucketCount,
      currentMemoryUsedPercent,
    ),
    diskBuckets: normalizeBuckets(windowSummary.diskBuckets, bucketCount, currentDiskUsedPercent),
    cpuPercent: percentOf(windowSummary.cpuUtilization),
    peakCpuPercent: percentOf(windowSummary.peakCpuUtilization),
    memoryUsedPercent: percentOf(windowSummary.memoryUsedRatio),
    peakMemoryUsedPercent: percentOf(windowSummary.peakMemoryUsedRatio),
    diskUsedPercent: percentOf(windowSummary.diskUsedRatio),
    peakDiskUsedPercent: percentOf(windowSummary.peakDiskUsedRatio),
  };
}

export function aggregateSystemUsage(
  entries: readonly SystemUsageEnvironmentEntry[],
  windowKey?: SystemUsageWindowKey,
): AggregatedSystemUsage {
  const bucketCount = SYSTEM_USAGE_BUCKET_COUNT;
  let connectedEnvironmentCount = 0;
  let reportingEnvironmentCount = 0;
  let windowedEnvironmentCount = 0;
  let sampledAt: number | null = null;
  let latest: DerivedHostMetrics | null = null;
  let totalCpuCores = 0;
  let cpuAverageSum = 0;
  let cpuAverageWeight = 0;
  let currentCpuSum = 0;
  let currentCpuWeight = 0;
  let memoryUsedBytes = 0;
  let memoryAvailableBytes = 0;
  let memoryTotalBytes = 0;
  let memoryAverageSum = 0;
  let memoryAverageWeight = 0;
  let diskUsedBytes = 0;
  let diskFreeBytes = 0;
  let diskTotalBytes = 0;
  let diskAverageSum = 0;
  let diskAverageWeight = 0;
  const cpuBuckets = createBucketAccumulator(bucketCount);
  const memoryBuckets = createBucketAccumulator(bucketCount);
  const diskBuckets = createBucketAccumulator(bucketCount);

  for (const entry of entries) {
    if (!entry.connected) continue;
    connectedEnvironmentCount++;

    const metrics = deriveHostMetrics(entry.snapshot, windowKey);
    if (metrics === null) continue;
    reportingEnvironmentCount++;
    if (metrics.windowKey !== null) windowedEnvironmentCount++;
    if (sampledAt === null || metrics.sampledAt > sampledAt) sampledAt = metrics.sampledAt;
    latest = metrics;
    totalCpuCores += metrics.cpuCount;

    // A host that reports no core count still counts as one core.
    const cpuWeight = Math.max(1, metrics.cpuCount);
    if (metrics.cpuPercent !== null) {
      cpuAverageSum += metrics.cpuPercent * cpuWeight;
      cpuAverageWeight += cpuWeight;
    }
    if (metrics.currentCpuPercent !== null) {
      currentCpuSum += metrics.currentCpuPercent * cpuWeight;
      currentCpuWeight += cpuWeight;
    }

    if (metrics.memoryTotalBytes > 0) {
      memoryUsedBytes += metrics.memoryUsedBytes;
      memoryAvailableBytes += metrics.memoryAvailableBytes;
      memoryTotalBytes += metrics.memoryTotalBytes;
      if (metrics.memoryUsedPercent !== null) {
        memoryAverageSum += metrics.memoryUsedPercent * metrics.memoryTotalBytes;
        memoryAverageWeight += metrics.memoryTotalBytes;
      }
    }

    if (
      metrics.diskTotalBytes !== null &&
      metrics.diskFreeBytes !== null &&
      metrics.diskUsedBytes !== null
    ) {
      diskUsedBytes += metrics.diskUsedBytes;
      diskFreeBytes += metrics.diskFreeBytes;
      diskTotalBytes += metrics.diskTotalBytes;
      if (metrics.diskUsedPercent !== null) {
        diskAverageSum += metrics.diskUsedPercent * metrics.diskTotalBytes;
        diskAverageWeight += metrics.diskTotalBytes;
      }
    }

    cpuBuckets.add(metrics.cpuBuckets, metrics.cpuCount);
    memoryBuckets.add(metrics.memoryBuckets, metrics.memoryTotalBytes);
    diskBuckets.add(metrics.diskBuckets, metrics.diskTotalBytes ?? 0);
  }

  const combinedCpuBuckets = cpuBuckets.finish();
  const combinedMemoryBuckets = memoryBuckets.finish();
  const combinedDiskBuckets = diskBuckets.finish();
  // Hosts peak at different moments, so the peak of several hosts is the highest point of their
  // combined timeline. One host keeps its own exact peak.
  const peak = (own: number | null | undefined, buckets: readonly (number | null)[]) =>
    reportingEnvironmentCount === 1
      ? (own ?? null)
      : windowedEnvironmentCount === 0
        ? null
        : highestBucket(buckets);
  const hasDisk = diskTotalBytes > 0;

  return {
    totalEnvironmentCount: entries.length,
    connectedEnvironmentCount,
    reportingEnvironmentCount,
    sampledAt,
    totalCpuCores,
    cpuPercent: cpuAverageWeight > 0 ? cpuAverageSum / cpuAverageWeight : null,
    memoryUsedPercent: memoryAverageWeight > 0 ? memoryAverageSum / memoryAverageWeight : null,
    diskUsedPercent: diskAverageWeight > 0 ? diskAverageSum / diskAverageWeight : null,
    peakCpuPercent: peak(latest?.peakCpuPercent, combinedCpuBuckets),
    peakMemoryUsedPercent: peak(latest?.peakMemoryUsedPercent, combinedMemoryBuckets),
    peakDiskUsedPercent: peak(latest?.peakDiskUsedPercent, combinedDiskBuckets),
    currentCpuPercent: currentCpuWeight > 0 ? currentCpuSum / currentCpuWeight : null,
    currentMemoryUsedPercent:
      memoryTotalBytes > 0 ? clampPercent(memoryUsedBytes / memoryTotalBytes) : null,
    currentDiskUsedPercent: hasDisk ? clampPercent(diskUsedBytes / diskTotalBytes) : null,
    memoryUsedBytes,
    memoryAvailableBytes,
    memoryTotalBytes,
    diskUsedBytes: hasDisk ? diskUsedBytes : null,
    diskFreeBytes: hasDisk ? diskFreeBytes : null,
    diskTotalBytes: hasDisk ? diskTotalBytes : null,
    bucketCount,
    bucketDurationMs: SYSTEM_USAGE_BUCKET_DURATION_MS[windowKey ?? "30m"],
    cpuBuckets: combinedCpuBuckets,
    memoryBuckets: combinedMemoryBuckets,
    diskBuckets: combinedDiskBuckets,
  };
}

export interface SystemUsageEnvironmentRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly connection: EnvironmentConnectionPresentation;
  readonly isConnected: boolean;
  readonly isPending: boolean;
  readonly hasError: boolean;
  readonly snapshot: HostResourcesSnapshot | null;
}

export interface SystemUsageEnvironment extends SystemUsageEnvironmentRow {
  readonly metrics: DerivedHostMetrics | null;
}

/** `liveAtom` polls each connected host; `passiveAtom` lists the hosts without polling. */
export function createSystemUsageAtoms({
  server,
  presentations,
}: {
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "liveHostResources">;
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationsAtom">;
}) {
  const rowsAtom = (live: boolean) =>
    Atom.make((get): readonly SystemUsageEnvironmentRow[] =>
      [...get(presentations.presentationsAtom)].map(([environmentId, presentation]) => {
        const isConnected = presentation.connection.phase === "connected";
        const result =
          live && isConnected
            ? get(server.liveHostResources({ environmentId, input: { history: true } }))
            : null;
        const snapshot = result?._tag === "Success" ? result.value : null;
        return {
          environmentId,
          label: presentation.serverConfig?.environment.label ?? presentation.entry.target.label,
          isPrimary: presentation.entry.target._tag === "PrimaryConnectionTarget",
          connection: presentation.connection,
          isConnected,
          isPending:
            isConnected &&
            (result === null || result._tag === "Initial" || (result.waiting && snapshot === null)),
          hasError: result?._tag === "Failure",
          snapshot,
        };
      }),
    );
  return {
    liveAtom: rowsAtom(true).pipe(Atom.withLabel("system-usage:live")),
    passiveAtom: rowsAtom(false).pipe(Atom.withLabel("system-usage:passive")),
  };
}

export interface SystemUsageTracking {
  readonly source: readonly SystemUsageEnvironmentRow[];
  readonly lastSampledAt: ReadonlyMap<EnvironmentId, number>;
  readonly staleSampledAt: ReadonlyMap<EnvironmentId, number>;
}

/**
 * Remembers each host's last sample across a disconnect. A reconnecting query first hands back
 * the snapshot it cached before the drop, which must stay hidden until a fresh sample arrives.
 */
export function advanceSystemUsageTracking(
  previous: SystemUsageTracking | null,
  rows: readonly SystemUsageEnvironmentRow[],
): SystemUsageTracking {
  const lastSampledAt = new Map<EnvironmentId, number>();
  const staleSampledAt = new Map<EnvironmentId, number>();
  for (const row of rows) {
    const last = previous?.lastSampledAt.get(row.environmentId);
    const stale = previous?.staleSampledAt.get(row.environmentId);
    if (!row.isConnected) {
      const staleAt = last ?? stale;
      if (staleAt !== undefined) staleSampledAt.set(row.environmentId, staleAt);
      continue;
    }
    const fresh = row.snapshot !== null && row.snapshot.sampledAt !== stale;
    if (fresh) {
      lastSampledAt.set(row.environmentId, row.snapshot.sampledAt);
      continue;
    }
    if (last !== undefined) lastSampledAt.set(row.environmentId, last);
    if (stale !== undefined) staleSampledAt.set(row.environmentId, stale);
  }
  return { source: rows, lastSampledAt, staleSampledAt };
}

function compareSystemUsageEnvironments(
  left: SystemUsageEnvironment,
  right: SystemUsageEnvironment,
): number {
  if (left.isPrimary !== right.isPrimary) return left.isPrimary ? -1 : 1;
  if (left.isConnected !== right.isConnected) return left.isConnected ? -1 : 1;
  return left.label.localeCompare(right.label);
}

export function deriveSystemUsageView(
  tracking: SystemUsageTracking,
  windowKey: SystemUsageWindowKey,
): {
  readonly environments: readonly SystemUsageEnvironment[];
  readonly aggregated: AggregatedSystemUsage;
  readonly isPending: boolean;
} {
  const environments = tracking.source
    .map((row): SystemUsageEnvironment => {
      const isStale =
        row.snapshot !== null &&
        tracking.staleSampledAt.get(row.environmentId) === row.snapshot.sampledAt;
      const snapshot = row.isConnected && !isStale ? row.snapshot : null;
      return {
        ...row,
        isPending: row.isPending || (row.isConnected && isStale),
        snapshot,
        metrics: deriveHostMetrics(snapshot, windowKey),
      };
    })
    // Hermes lacks toSorted.
    .sort(compareSystemUsageEnvironments);
  const aggregated = aggregateSystemUsage(
    environments.map((environment) => ({
      connected: environment.isConnected,
      snapshot: environment.snapshot,
    })),
    windowKey,
  );
  return {
    environments,
    aggregated,
    isPending:
      aggregated.connectedEnvironmentCount > 0 &&
      aggregated.reportingEnvironmentCount === 0 &&
      environments.some((environment) => environment.isPending),
  };
}

export async function refreshSystemUsage({
  registry,
  server,
  presentations,
  environmentIds,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "liveHostResources">;
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationAtom">;
  environmentIds: readonly EnvironmentId[];
}): Promise<void> {
  await Promise.all(
    environmentIds.map(async (environmentId) => {
      const query = server.liveHostResources({ environmentId, input: { history: true } });
      const presentation = presentations.presentationAtom(environmentId);
      const controller = new AbortController();
      const abortWhenDisconnected = () => {
        if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
      };
      const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
      abortWhenDisconnected();
      try {
        if (controller.signal.aborted) return;
        registry.refresh(query);
        await executeAtomQuery(registry, query, {
          reportFailure: false,
          signal: controller.signal,
        });
      } finally {
        unsubscribe();
      }
    }),
  );
}
