import { CALM_HOST_PRESSURE, EnvironmentId, HostResourcesSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import {
  SYSTEM_USAGE_BUCKET_COUNT,
  SYSTEM_USAGE_WINDOWS,
  advanceSystemUsageTracking,
  aggregateSystemUsage,
  compareHostPressureLevel,
  deriveHostMetrics,
  deriveSystemUsageView,
  maxHostPressureLevel,
  refreshSystemUsage,
  utilizationBarColor,
  type SystemUsageEnvironmentRow,
} from "./systemUsage.ts";

const makeFallbackBuckets = (rightmost: number | null): readonly (number | null)[] => [
  ...Array.from({ length: SYSTEM_USAGE_BUCKET_COUNT - 1 }, () => null),
  rightmost,
];

const GiB = 1024 ** 3;
const decodeHostResourcesSnapshot = Schema.decodeSync(HostResourcesSnapshot);

const baseSnapshot: HostResourcesSnapshot = {
  sampledAt: 1_000,
  cpuUtilization: 0.4,
  cpuCount: 8,
  availableMemoryBytes: 6 * GiB,
  totalMemoryBytes: 16 * GiB,
  diskFreeBytes: 100 * GiB,
  diskTotalBytes: 400 * GiB,
};

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

describe("systemUsage pure helpers", () => {
  it("decodes older HostResourcesSnapshot payloads without disk or history", () => {
    const legacy = decodeHostResourcesSnapshot({
      sampledAt: 500,
      cpuUtilization: 0.25,
      cpuCount: 4,
      availableMemoryBytes: 2 * GiB,
      totalMemoryBytes: 8 * GiB,
    });
    const metrics = deriveHostMetrics(legacy);
    expect(metrics.currentCpuPercent).toBe(25);
    expect(metrics.memoryUsedBytes).toBe(6 * GiB);
    expect(metrics.currentMemoryUsedPercent).toBe(75);
    expect(metrics.diskUsedBytes).toBeNull();
    expect(metrics.diskFreeBytes).toBeNull();
    expect(metrics.diskTotalBytes).toBeNull();
    expect(metrics.currentDiskUsedPercent).toBeNull();
    // Without history there is no window average to show.
    expect(metrics.cpuPercent).toBeNull();
  });

  it("derives clamped percentages and handles null snapshots", () => {
    expect(deriveHostMetrics(null)).toBeNull();
    expect(deriveHostMetrics(undefined)).toBeNull();
    expect(deriveHostMetrics(null, "30m")).toBeNull();

    const metrics = deriveHostMetrics(baseSnapshot);
    expect(metrics).toEqual({
      sampledAt: 1_000,
      windowKey: null,
      windowSampleCount: 0,
      bucketCount: 30,
      bucketDurationMs: 60_000,
      cpuBuckets: makeFallbackBuckets(40),
      memoryBuckets: makeFallbackBuckets(63),
      diskBuckets: makeFallbackBuckets(75),
      cpuPercent: null,
      peakCpuPercent: null,
      currentCpuPercent: 40,
      cpuCount: 8,
      memoryUsedBytes: 10 * GiB,
      memoryAvailableBytes: 6 * GiB,
      memoryTotalBytes: 16 * GiB,
      memoryUsedPercent: null,
      peakMemoryUsedPercent: null,
      currentMemoryUsedPercent: 62.5,
      diskUsedBytes: 300 * GiB,
      diskFreeBytes: 100 * GiB,
      diskTotalBytes: 400 * GiB,
      diskUsedPercent: null,
      peakDiskUsedPercent: null,
      currentDiskUsedPercent: 75,
    });
  });

  it("derives window-aware metrics with buckets and falls back seamlessly for older servers", () => {
    expect(SYSTEM_USAGE_WINDOWS).toEqual(["30m", "6h", "24h"]);
    expect(SYSTEM_USAGE_BUCKET_COUNT).toBe(30);

    const cpu30mBuckets = Array.from({ length: 30 }, (_, i) =>
      i === 0 ? 15 : i === 29 ? 40 : null,
    );
    const mem30mBuckets = Array.from({ length: 30 }, (_, i) =>
      i === 10 ? 50 : i === 29 ? 63 : null,
    );
    const disk30mBuckets = Array.from({ length: 30 }, (_, i) => (i === 29 ? 60 : null));

    const windowedSnapshot: HostResourcesSnapshot = {
      ...baseSnapshot,
      windows: {
        "30m": {
          sampleCount: 12,
          cpuUtilization: 0.25,
          peakCpuUtilization: 0.8,
          memoryUsedRatio: 0.5,
          peakMemoryUsedRatio: 0.75,
          diskUsedRatio: 0.6,
          peakDiskUsedRatio: 0.65,
          bucketCount: 30,
          bucketDurationMs: 60_000,
          cpuBuckets: cpu30mBuckets,
          memoryBuckets: mem30mBuckets,
          diskBuckets: disk30mBuckets,
        },
        "6h": {
          sampleCount: 120,
          cpuUtilization: 0.5,
          peakCpuUtilization: 0.95,
          memoryUsedRatio: 0.75,
          peakMemoryUsedRatio: 0.85,
          diskUsedRatio: 0.7,
          peakDiskUsedRatio: 0.72,
        },
        "24h": {
          sampleCount: 0,
          cpuUtilization: null,
          memoryUsedRatio: null,
        },
      },
    };

    const m30 = deriveHostMetrics(windowedSnapshot, "30m");
    expect(m30).toEqual({
      sampledAt: 1_000,
      windowKey: "30m",
      windowSampleCount: 12,
      bucketCount: 30,
      bucketDurationMs: 60_000,
      cpuBuckets: cpu30mBuckets,
      memoryBuckets: mem30mBuckets,
      diskBuckets: disk30mBuckets,
      cpuPercent: 25,
      peakCpuPercent: 80,
      currentCpuPercent: 40,
      cpuCount: 8,
      memoryUsedBytes: 10 * GiB,
      memoryAvailableBytes: 6 * GiB,
      memoryTotalBytes: 16 * GiB,
      memoryUsedPercent: 50,
      peakMemoryUsedPercent: 75,
      currentMemoryUsedPercent: 62.5,
      diskUsedBytes: 300 * GiB,
      diskFreeBytes: 100 * GiB,
      diskTotalBytes: 400 * GiB,
      diskUsedPercent: 60,
      peakDiskUsedPercent: 65,
      currentDiskUsedPercent: 75,
    });

    // Server with windows summary but without buckets falls back to rightmost live slot.
    const m6h = deriveHostMetrics(windowedSnapshot, "6h");
    expect(m6h.bucketCount).toBe(30);
    expect(m6h.bucketDurationMs).toBe(720_000);
    expect(m6h.cpuBuckets).toEqual(makeFallbackBuckets(40));
    expect(m6h.memoryBuckets).toEqual(makeFallbackBuckets(63));
    expect(m6h.diskBuckets).toEqual(makeFallbackBuckets(75));

    // Empty window (sampleCount === 0) falls back to live metrics and rightmost live bucket.
    const emptyWindowFallback = deriveHostMetrics(windowedSnapshot, "24h");
    expect(emptyWindowFallback.windowKey).toBeNull();
    expect(emptyWindowFallback.windowSampleCount).toBe(0);
    expect(emptyWindowFallback.bucketCount).toBe(30);
    expect(emptyWindowFallback.bucketDurationMs).toBe(2_880_000);
    expect(emptyWindowFallback.cpuBuckets).toEqual(makeFallbackBuckets(40));
    expect(emptyWindowFallback.memoryBuckets).toEqual(makeFallbackBuckets(63));
    expect(emptyWindowFallback.diskBuckets).toEqual(makeFallbackBuckets(75));
    expect(emptyWindowFallback.cpuPercent).toBeNull();
    expect(emptyWindowFallback.memoryUsedPercent).toBeNull();
    expect(emptyWindowFallback.diskUsedPercent).toBeNull();

    // Older server snapshot without windows falls back seamlessly to live metrics and rightmost bucket.
    const legacyFallback = deriveHostMetrics(baseSnapshot, "6h");
    expect(legacyFallback.windowKey).toBeNull();
    expect(legacyFallback.bucketCount).toBe(30);
    expect(legacyFallback.bucketDurationMs).toBe(720_000);
    expect(legacyFallback.cpuBuckets).toEqual(makeFallbackBuckets(40));
    expect(legacyFallback.memoryBuckets).toEqual(makeFallbackBuckets(63));
    expect(legacyFallback.diskBuckets).toEqual(makeFallbackBuckets(75));
    expect(legacyFallback.cpuPercent).toBeNull();
    expect(legacyFallback.currentCpuPercent).toBe(40);
    expect(legacyFallback.memoryUsedBytes).toBe(10 * GiB);
    expect(legacyFallback.diskUsedBytes).toBe(300 * GiB);
  });

  it("interpolates refined green-to-red utilization bar colors across stops", () => {
    expect(utilizationBarColor(null)).toBe("#71717a");
    expect(utilizationBarColor(undefined)).toBe("#71717a");
    expect(utilizationBarColor(Number.NaN)).toBe("#71717a");
    expect(utilizationBarColor(-10)).toBe("#30a46c");
    expect(utilizationBarColor(0)).toBe("#30a46c");
    expect(utilizationBarColor(25)).toBe("#85a540");
    expect(utilizationBarColor(50)).toBe("#d9a514");
    expect(utilizationBarColor(75)).toBe("#e06c2b");
    expect(utilizationBarColor(95)).toBe("#e5484d");
    expect(utilizationBarColor(100)).toBe("#e5484d");
    expect(utilizationBarColor(140)).toBe("#e5484d");
  });

  it("orders and resolves host pressure levels", () => {
    expect(compareHostPressureLevel("none", "elevated")).toBeLessThan(0);
    expect(compareHostPressureLevel("elevated", "severe")).toBeLessThan(0);
    expect(compareHostPressureLevel("severe", "none")).toBeGreaterThan(0);
    expect(compareHostPressureLevel("elevated", "elevated")).toBe(0);

    expect(maxHostPressureLevel(null)).toBe("none");
    expect(maxHostPressureLevel(undefined)).toBe("none");
    expect(maxHostPressureLevel(CALM_HOST_PRESSURE)).toBe("none");
    expect(maxHostPressureLevel({ ...CALM_HOST_PRESSURE, io: "elevated" })).toBe("elevated");
    expect(maxHostPressureLevel({ ...CALM_HOST_PRESSURE, io: "elevated", memory: "severe" })).toBe(
      "severe",
    );
  });

  it("aggregates connected environments while excluding disconnected or stale ones", () => {
    const envA: HostResourcesSnapshot = {
      sampledAt: 1_000,
      cpuUtilization: 0.25,
      cpuCount: 4,
      availableMemoryBytes: 4 * GiB,
      totalMemoryBytes: 8 * GiB,
      diskFreeBytes: 50 * GiB,
      diskTotalBytes: 200 * GiB,
      windows: {
        "30m": {
          sampleCount: 5,
          cpuUtilization: 0.5,
          memoryUsedRatio: 0.75,
          diskUsedRatio: 0.5,
        },
        "6h": {
          sampleCount: 10,
          cpuUtilization: 0.2,
          memoryUsedRatio: 0.25,
          diskUsedRatio: 0.4,
        },
        "24h": {
          sampleCount: 20,
          cpuUtilization: 0.1,
          memoryUsedRatio: 0.5,
          diskUsedRatio: 0.6,
        },
      },
    };
    const envB: HostResourcesSnapshot = {
      sampledAt: 2_000,
      cpuUtilization: 0.75,
      cpuCount: 12,
      availableMemoryBytes: 8 * GiB,
      totalMemoryBytes: 24 * GiB,
    };

    const entries = [
      { connected: true, snapshot: envA },
      { connected: true, snapshot: envB },
      { connected: false, snapshot: baseSnapshot },
    ];
    const live = {
      totalEnvironmentCount: 3,
      connectedEnvironmentCount: 2,
      reportingEnvironmentCount: 2,
      sampledAt: 2_000,
      totalCpuCores: 16,
      currentCpuPercent: (25 * 4 + 75 * 12) / 16,
      currentMemoryUsedPercent: 62.5,
      currentDiskUsedPercent: 75,
      memoryUsedBytes: 20 * GiB,
      memoryAvailableBytes: 12 * GiB,
      memoryTotalBytes: 32 * GiB,
      diskUsedBytes: 150 * GiB,
      diskFreeBytes: 50 * GiB,
      diskTotalBytes: 200 * GiB,
      bucketCount: 30,
      bucketDurationMs: 60_000,
      cpuBuckets: makeFallbackBuckets(63),
      memoryBuckets: makeFallbackBuckets(63),
      diskBuckets: makeFallbackBuckets(75),
    };

    // No window asked for: nothing to average and no peak.
    expect(aggregateSystemUsage(entries)).toEqual({
      ...live,
      cpuPercent: null,
      memoryUsedPercent: null,
      diskUsedPercent: null,
      peakCpuPercent: null,
      peakMemoryUsedPercent: null,
      peakDiskUsedPercent: null,
    });

    // Only envA reports history, so the averages are its 30m window; byte amounts and the
    // current percentages stay live. Several hosts peak at the top of their combined timeline.
    expect(aggregateSystemUsage(entries, "30m")).toEqual({
      ...live,
      cpuPercent: 50,
      memoryUsedPercent: 75,
      diskUsedPercent: 50,
      peakCpuPercent: 63,
      peakMemoryUsedPercent: 63,
      peakDiskUsedPercent: 75,
    });

    // One host keeps its own exact peak.
    const single = aggregateSystemUsage(
      [
        {
          connected: true,
          snapshot: {
            ...envA,
            windows: {
              ...envA.windows!,
              "30m": { ...envA.windows!["30m"], peakCpuUtilization: 0.97 },
            },
          },
        },
      ],
      "30m",
    );
    expect(single.peakCpuPercent).toBe(97);
  });

  it("aggregates weighted multi-host historical buckets and excludes disconnected hosts", () => {
    const emptyBuckets = () => Array.from<number | null>({ length: 30 }).fill(null);

    const hostACpu = emptyBuckets();
    hostACpu[0] = 20;
    hostACpu[15] = 40;
    hostACpu[29] = 60;
    const hostAMem = emptyBuckets();
    hostAMem[0] = 50;
    hostAMem[29] = 80;
    const hostADisk = emptyBuckets();
    hostADisk[0] = 40;
    hostADisk[29] = 50;

    const hostBCpu = emptyBuckets();
    hostBCpu[15] = 80;
    hostBCpu[29] = 100;
    const hostBMem = emptyBuckets();
    hostBMem[29] = 40;
    const hostBDisk = emptyBuckets();
    hostBDisk[29] = 90;

    const hostA: HostResourcesSnapshot = {
      sampledAt: 1_000,
      cpuUtilization: 0.1,
      cpuCount: 4,
      availableMemoryBytes: 6 * GiB,
      totalMemoryBytes: 8 * GiB,
      diskFreeBytes: 100 * GiB,
      diskTotalBytes: 200 * GiB,
      windows: {
        "30m": { sampleCount: 1, cpuUtilization: 0.1, memoryUsedRatio: 0.25 },
        "6h": {
          sampleCount: 10,
          cpuUtilization: 0.4,
          memoryUsedRatio: 0.65,
          diskUsedRatio: 0.45,
          bucketCount: 30,
          bucketDurationMs: 720_000,
          cpuBuckets: hostACpu,
          memoryBuckets: hostAMem,
          diskBuckets: hostADisk,
        },
        "24h": { sampleCount: 1, cpuUtilization: 0.1, memoryUsedRatio: 0.25 },
      },
    };
    const hostB: HostResourcesSnapshot = {
      sampledAt: 2_000,
      cpuUtilization: 0.9,
      cpuCount: 12,
      availableMemoryBytes: 12 * GiB,
      totalMemoryBytes: 24 * GiB,
      diskFreeBytes: 200 * GiB,
      diskTotalBytes: 600 * GiB,
      windows: {
        "30m": { sampleCount: 1, cpuUtilization: 0.9, memoryUsedRatio: 0.5 },
        "6h": {
          sampleCount: 10,
          cpuUtilization: 0.9,
          memoryUsedRatio: 0.4,
          diskUsedRatio: 0.9,
          bucketCount: 30,
          bucketDurationMs: 720_000,
          cpuBuckets: hostBCpu,
          memoryBuckets: hostBMem,
          diskBuckets: hostBDisk,
        },
        "24h": { sampleCount: 1, cpuUtilization: 0.9, memoryUsedRatio: 0.5 },
      },
    };

    const aggregated = aggregateSystemUsage(
      [
        { connected: true, snapshot: hostA },
        { connected: true, snapshot: hostB },
        { connected: false, snapshot: baseSnapshot },
      ],
      "6h",
    );

    expect(aggregated.bucketCount).toBe(30);
    expect(aggregated.bucketDurationMs).toBe(720_000);
    expect(aggregated.cpuBuckets).toHaveLength(30);
    expect(aggregated.memoryBuckets).toHaveLength(30);
    expect(aggregated.diskBuckets).toHaveLength(30);

    // Bucket 0: only hostA has data
    expect(aggregated.cpuBuckets[0]).toBe(20);
    expect(aggregated.memoryBuckets[0]).toBe(50);
    expect(aggregated.diskBuckets[0]).toBe(40);

    // Bucket 5: neither connected host has data -> null
    expect(aggregated.cpuBuckets[5]).toBeNull();
    expect(aggregated.memoryBuckets[5]).toBeNull();
    expect(aggregated.diskBuckets[5]).toBeNull();

    // Bucket 15: CPU weighted (40*4 + 80*12) / 16 = 70
    expect(aggregated.cpuBuckets[15]).toBe(70);

    // Bucket 29: weighted across hostA + hostB
    // CPU: (60*4 + 100*12) / 16 = 90
    // Memory: (80*8 + 40*24) / 32 = 50
    // Disk: (50*200 + 90*600) / 800 = 80
    expect(aggregated.cpuBuckets[29]).toBe(90);
    expect(aggregated.memoryBuckets[29]).toBe(50);
    expect(aggregated.diskBuckets[29]).toBe(80);

    // Current live combined percentages reflect live snapshots, not 6h window averages
    // CPU: (10*4 + 90*12) / 16 = 70
    // Memory: (2 GiB + 12 GiB) / 32 GiB = 43.75%
    // Disk: (100 GiB + 400 GiB) / 800 GiB = 62.5%
    expect(aggregated.currentCpuPercent).toBe(70);
    expect(aggregated.currentMemoryUsedPercent).toBe(43.75);
    expect(aggregated.currentDiskUsedPercent).toBe(62.5);

    // Peaks are the highest point of the combined timeline, not a mix of each host's own peak.
    expect(aggregated.peakCpuPercent).toBe(90);
    expect(aggregated.peakMemoryUsedPercent).toBe(50);
    expect(aggregated.peakDiskUsedPercent).toBe(80);
  });
});

describe("deriveSystemUsageView", () => {
  const row = (
    label: string,
    overrides: Partial<SystemUsageEnvironmentRow> = {},
  ): SystemUsageEnvironmentRow => ({
    environmentId: EnvironmentId.make(label),
    label,
    isPrimary: false,
    connection: { phase: "connected", error: null, traceId: null },
    isConnected: true,
    isPending: false,
    hasError: false,
    snapshot: baseSnapshot,
    ...overrides,
  });
  const primary = row("primary", { isPrimary: true });
  const remoteOf = (rows: readonly SystemUsageEnvironmentRow[]) => {
    tracking = advanceSystemUsageTracking(tracking, rows);
    return deriveSystemUsageView(tracking, "30m").environments.find(
      (environment) => environment.label === "remote",
    )!;
  };
  let tracking: ReturnType<typeof advanceSystemUsageTracking> | null = null;

  it("lists the primary host first and hides a pre-disconnect sample until a fresh one arrives", () => {
    tracking = advanceSystemUsageTracking(null, [row("remote"), primary]);
    const view = deriveSystemUsageView(tracking, "30m");
    expect(view.environments.map((environment) => environment.label)).toEqual([
      "primary",
      "remote",
    ]);
    expect(view.isPending).toBe(false);

    const dropped = row("remote", {
      connection: { phase: "reconnecting", error: null, traceId: null },
      isConnected: false,
      snapshot: null,
    });
    expect(remoteOf([dropped, primary]).metrics).toBeNull();

    // The reconnected query first hands back the snapshot it held before the drop.
    const stale = remoteOf([row("remote"), primary]);
    expect(stale.metrics).toBeNull();
    expect(stale.isPending).toBe(true);

    const fresh = remoteOf([
      row("remote", { snapshot: { ...baseSnapshot, sampledAt: 2_000 } }),
      primary,
    ]);
    expect(fresh.metrics?.sampledAt).toBe(2_000);
    expect(fresh.isPending).toBe(false);
  });
});

describe("refreshSystemUsage", () => {
  it("refreshes connected environments and aborts cleanly on disconnect", async () => {
    const registry = AtomRegistry.make();
    registries.push(registry);

    const connectedId = EnvironmentId.make("connected");
    const disconnectingId = EnvironmentId.make("disconnecting");
    const offlineId = EnvironmentId.make("offline");

    const connectedFetch = Promise.withResolvers<HostResourcesSnapshot>();
    const disconnectingFetch = Promise.withResolvers<HostResourcesSnapshot>();
    let offlineCalls = 0;

    const presentationsMap = new Map<EnvironmentId, Atom.Writable<EnvironmentPresentation | null>>([
      [
        connectedId,
        Atom.make({ connection: { phase: "connected" } } as EnvironmentPresentation | null),
      ],
      [
        disconnectingId,
        Atom.make({ connection: { phase: "connected" } } as EnvironmentPresentation | null),
      ],
      [
        offlineId,
        Atom.make({ connection: { phase: "offline" } } as EnvironmentPresentation | null),
      ],
    ]);

    const queries = new Map<EnvironmentId, Atom.Atom<never>>([
      [connectedId, Atom.make(Effect.promise(() => connectedFetch.promise)) as never],
      [disconnectingId, Atom.make(Effect.promise(() => disconnectingFetch.promise)) as never],
      [
        offlineId,
        Atom.make(
          Effect.sync(() => {
            offlineCalls++;
            return baseSnapshot;
          }),
        ) as never,
      ],
    ]);

    const refreshing = refreshSystemUsage({
      registry,
      environmentIds: [connectedId, disconnectingId, offlineId],
      server: {
        liveHostResources: ({ environmentId }) => queries.get(environmentId)!,
      },
      presentations: {
        presentationAtom: (environmentId) => presentationsMap.get(environmentId)!,
      },
    });

    connectedFetch.resolve(baseSnapshot);
    registry.set(presentationsMap.get(disconnectingId)!, {
      connection: { phase: "reconnecting" },
    } as EnvironmentPresentation);

    await refreshing;
    expect(offlineCalls).toBe(0);
  });
});
