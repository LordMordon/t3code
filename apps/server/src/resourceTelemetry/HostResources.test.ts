import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import type * as NodeOS from "node:os";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as Config from "../config.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

// An 8-CPU host; every cpus() call advances each CPU by 100 ms at `host.busy` utilization.
const host = vi.hoisted(() => ({
  busy: 0,
  reads: 0,
  load: 0,
  disk: { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 },
  worktreesDisk: null as { bavail: number; blocks: number; bsize: number } | null,
  hangStatfs: false,
  statfsCalls: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  statfs: (path: string) => {
    host.statfsCalls++;
    if (host.hangStatfs) return new Promise(() => {});
    const disk = path.endsWith("/worktrees") && host.worktreesDisk ? host.worktreesDisk : host.disk;
    return Promise.resolve({ ...disk });
  },
}));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    totalmem: () => 4 * 1024 ** 3,
    loadavg: () => [host.load, host.load, host.load],
    availableParallelism: () => 8,
    cpus: () => {
      const elapsed = 100 * host.reads++;
      const times = {
        user: elapsed * host.busy,
        nice: 0,
        sys: 0,
        idle: elapsed * (1 - host.busy),
        irq: 0,
      };
      return Array.from({ length: 8 }, () => ({ model: "test", speed: 1, times }));
    },
  };
});
const setup = (busy = 0) => {
  host.busy = busy;
  host.reads = 0;
  host.load = 0;
  host.disk = { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 };
  host.worktreesDisk = null;
  host.hangStatfs = false;
  host.statfsCalls = 0;
};

afterEach(() => {
  host.hangStatfs = false;
});

const layerConfig = Config.layerTest(process.cwd(), { prefix: "host-resources-" }).pipe(
  Layer.provide(NodeServices.layer),
);

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const cgroup = "/sys/fs/cgroup/t3.slice/server.scope";
const unlimitedCgroup = {
  "/proc/self/cgroup": ["0::/t3.slice/server.scope\n"],
  "/proc/meminfo": [`MemTotal: ${4 * 1024 * 1024} kB\nMemAvailable: ${2 * 1024 * 1024} kB\n`],
  [`${cgroup}/cpu.max`]: ["max 100000\n"],
  [`${cgroup}/cpu.stat`]: ["usage_usec 5000000\n"],
  [`${cgroup}/memory.max`]: ["max\n"],
  [`${cgroup}/memory.current`]: [`${600 * MiB}\n`],
  [`${cgroup}/memory.stat`]: [`anon ${450 * MiB}\ninactive_file ${100 * MiB}\n`],
};

// Each path serves its values in order and repeats the last one.
const linuxHost = (files: Record<string, ReadonlyArray<string>>) => {
  const reads = new Map<string, number>();
  return HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            const values = files[path];
            if (!values) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              );
            }
            const index = reads.get(path) ?? 0;
            reads.set(path, index + 1);
            return Effect.succeed(values[Math.min(index, values.length - 1)]!);
          },
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        NativeTelemetryClient.layerTest(),
        layerConfig,
        Path.layer,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("HostResources spawned on linux")),
        ),
      ),
    ),
  );
};

const read = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.read);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

describe("HostResources.layer", () => {
  it.effect("reports the CPU quota and usage of the server's cgroup", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      // One CPU of quota, 150 ms of it used during the 200 ms sample.
      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 0.75);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["100000 100000\n"],
          [`${cgroup}/cpu.stat`]: [
            "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\n",
            "usage_usec 5150000\nuser_usec 4100000\nsystem_usec 1050000\n",
          ],
        }),
      ),
    ),
  );

  it.effect("reports memory against the server cgroup's memory.max", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, GiB);
      // 600 MiB charged, of which 100 MiB is reclaimable page cache.
      assert.strictEqual(snapshot.availableMemoryBytes, GiB - 500 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }),
      ),
    ),
  );

  it.effect("keeps host values when the cgroup has no limits", () =>
    Effect.gen(function* () {
      setup(0.25);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 8);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
      assert.strictEqual(snapshot.windows?.["30m"].sampleCount, 1);
      assert.closeTo(snapshot.windows?.["30m"].cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.closeTo(snapshot.windows?.["30m"].memoryUsedRatio ?? Number.NaN, 0.5, 1e-9);
      assert.closeTo(snapshot.windows?.["30m"].diskUsedRatio ?? Number.NaN, 0.5, 1e-9);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("accumulates background window samples every 30s in HostResources.layer", () =>
    Effect.gen(function* () {
      setup(0.2);
      // Background sampler waits 30s before its first sample (which takes 200ms).
      yield* TestClock.adjust("30 seconds");
      yield* TestClock.adjust("200 millis");
      // The next background sample, 30s later, is the second one kept.
      host.busy = 0.8;
      yield* TestClock.adjust("31 seconds");
      const snapshot = yield* read;

      assert.strictEqual(snapshot.windows?.["30m"].sampleCount, 2);
      assert.closeTo(snapshot.windows?.["30m"].cpuUtilization ?? Number.NaN, 0.5, 1e-6);
      assert.closeTo(snapshot.windows?.["30m"].peakCpuUtilization ?? Number.NaN, 0.8, 1e-6);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );
});

const quiet: HostResources.PressureSample = {
  memorySome: 0,
  memoryFull: 0,
  agentsMemoryFull: 0,
  memoryAvailableShare: 0.6,
  darwinMemoryLevel: null,
  cpuSome: 0,
  ioFull: 0,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: 500 * GiB,
  diskTotalBytes: 1000 * GiB,
};
const unread: HostResources.PressureSample = {
  memorySome: null,
  memoryFull: null,
  agentsMemoryFull: null,
  memoryAvailableShare: null,
  darwinMemoryLevel: null,
  cpuSome: null,
  ioFull: null,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: null,
  diskTotalBytes: null,
};
const levels = (overrides: Partial<HostResources.PressureLevels>) => ({
  ...HostResources.CALM,
  ...overrides,
});

describe("pressure levels", () => {
  it.each([
    { name: "a quiet host", previous: {}, sample: quiet, expected: {} },
    {
      name: "throttled agents, as in the 4 h freeze",
      previous: {},
      sample: { ...quiet, memorySome: 30, memoryFull: 3, agentsMemoryFull: 85 },
      expected: { memory: "severe" },
    },
    {
      name: "brief memory stalls",
      previous: {},
      sample: { ...quiet, memorySome: 12, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "macOS critical memory pressure",
      previous: {},
      sample: { ...unread, darwinMemoryLevel: 4 },
      expected: { memory: "severe" },
    },
    {
      name: "work waiting for a CPU most of the last minute",
      previous: {},
      sample: { ...quiet, cpuSome: 70 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs, without PSI",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.02 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs while they sit mostly idle",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "storage stalling every task",
      previous: {},
      sample: { ...quiet, ioFull: 12 },
      expected: { io: "elevated" },
    },
    {
      name: "a disk under 5 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 4 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a sample where nothing could be read",
      previous: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
      sample: unread,
      expected: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
    },
  ] as const)("reads $name", ({ previous, sample, expected }) => {
    expect(HostResources.nextPressureLevels(levels(previous), sample)).toEqual(levels(expected));
  });

  it("does not say memory is slowing agents while only a job outside T3 stalls at its own limit", () => {
    // Host-wide `full` tracks one cgroup throttled at its own limit while the agents never wait.
    const sample = { ...quiet, memorySome: 35, memoryFull: 33, agentsMemoryFull: 0 };
    expect(HostResources.nextPressureLevels(levels({}), sample).memory).not.toBe("severe");
  });

  it("does not call the CPU overloaded while only a job outside T3 waits on its own cpu.max", () => {
    // Host CPU PSI counts tasks held back by one cgroup's quota while most cores sit idle.
    const capped = { ...quiet, cpuSome: 59.5, cpuIdle: 0.78 };
    expect(HostResources.nextPressureLevels(levels({}), capped).cpu).toBe("none");
    expect(HostResources.nextPressureLevels(levels({ cpu: "severe" }), capped).cpu).toBe("none");
  });
});

describe("HostResources pressure on Linux", () => {
  const scope = "/agents/owned/t3code-claude-0123abcd.scope";
  const pressured = (overrides: Record<string, ReadonlyArray<string>>) =>
    linuxHost({
      "/proc/pressure/memory": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/cpu": ["some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
      [`/sys/fs/cgroup${scope}/memory.current`]: [`${900 * MiB}\n`],
      [`/sys/fs/cgroup${scope}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 15000000\n"],
      ...overrides,
    }).pipe(
      Layer.provide(
        Layer.succeed(AgentScope.AgentScope, {
          ...AgentScope.AgentScope.defaultValue(),
          controlGroups: Effect.succeed({
            slice: "/agents",
            scopes: [{ path: scope, threadId: "thread-1", agent: "claude" }],
          }),
        }),
      ),
    );

  // A level CPU PSI would raise is checked against CPU time, read twice 200 ms apart at first.
  const readPressure = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild((yield* HostResources.HostResources).readPressure);
    yield* TestClock.adjust("200 millis");
    return yield* Fiber.join(fiber);
  });

  it.effect("names the agents using the most CPU while work waits for one", () =>
    Effect.gen(function* () {
      setup(0.98);
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("6 seconds");
      const [first, second] = yield* Fiber.join(samples);
      expect(first).toMatchObject({ cpu: "severe", memory: "none", disk: "none" });
      // One reading cannot tell CPU use; the next one, 15 s of CPU in 5 s, can.
      expect(first?.heaviestAgents).toEqual([]);
      expect(second?.heaviestAgents).toEqual([
        { threadId: "thread-1", agent: "claude", memoryBytes: 960 * MiB, cpuCores: 3 },
      ]);
    }).pipe(Effect.provide(pressured({}))),
  );

  it.effect("stamps when each severe episode began, so a new one is told apart", () =>
    Effect.gen(function* () {
      setup(0.98);
      const starts: Array<number | undefined> = [];
      for (let sample = 0; sample < 4; sample++) {
        yield* TestClock.adjust("5 seconds");
        starts.push((yield* readPressure).severeSince?.cpu);
      }
      expect(starts).toEqual([5_200, 5_200, undefined, 20_800]);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
          ],
        }),
      ),
    ),
  );

  it.effect("reports a nearly full disk with its free space", () =>
    Effect.gen(function* () {
      setup();
      host.disk = { bavail: 3 * 1024 * 1024 * 2, blocks: 1024 * 1024 * 1024, bsize: 512 };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 3 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );
});

const answersOnce = (level: number) => {
  let answered = false;
  return Effect.sync(() => {
    if (answered) return null;
    answered = true;
    return level;
  });
};

const layerDarwin = (memoryPressureLevel: Effect.Effect<number | null>) =>
  HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativeTelemetryClient.layerTest({ memoryPressureLevel }),
        Layer.succeed(HostProcess.Platform, "darwin"),
        FileSystem.layerNoop({}),
        layerConfig,
        Path.layer,
        // Under pressure a new process may never start, so sampling must not spawn one.
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("sampling spawned a process")),
        ),
      ),
    ),
  );

describe("HostResources pressure on macOS", () => {
  it.effect("reads the level from the running sidecar instead of spawning sysctl", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      const [first] = yield* Stream.take(hostResources.pressure, 1).pipe(Stream.runCollect);
      expect(first?.memory).toBe("severe");
      const later = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      // The sidecar stops answering: the warning must not outlive the pressure.
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(later)).map((pressure) => pressure.memory)).toEqual([
        "severe",
        "none",
      ]);
    }).pipe(Effect.provide(layerDarwin(answersOnce(4)))),
  );
});

describe("recordHostResourcesHistorySample", () => {
  const MIN = 60 * 1_000;
  const HOUR = 60 * MIN;

  it("filters 30m, 6h, and 24h windows, computes averages and peaks, and evicts samples older than 24h", () => {
    let history: ReadonlyArray<HostResources.HostResourcesHistoryPoint> = [];
    const push = (point: HostResources.HostResourcesHistoryPoint) => {
      const result = HostResources.recordHostResourcesHistorySample(history, point);
      history = result.history;
      return result.windows;
    };

    // t = 0: evicted once t reaches 25h
    push({ sampledAt: 0, cpuUtilization: 0.1, memoryUsedRatio: 0.2, diskUsedRatio: 0.5 });
    // t = 10h: inside 24h only at t = 25h
    push({ sampledAt: 10 * HOUR, cpuUtilization: 0.4, memoryUsedRatio: 0.5, diskUsedRatio: 0.6 });
    // t = 22h: inside 6h and 24h at t = 25h
    push({ sampledAt: 22 * HOUR, cpuUtilization: 0.6, memoryUsedRatio: 0.7, diskUsedRatio: 0.7 });
    // t = 24h45m: inside 30m, 6h, and 24h at t = 25h
    push({
      sampledAt: 24 * HOUR + 45 * MIN,
      cpuUtilization: 0.8,
      memoryUsedRatio: 0.9,
      diskUsedRatio: 0.8,
    });
    // t = 25h: current sample
    const windows = push({
      sampledAt: 25 * HOUR,
      cpuUtilization: 1.0,
      memoryUsedRatio: 0.5,
      diskUsedRatio: 0.9,
    });

    expect(history.map((point) => point.sampledAt)).toEqual([
      10 * HOUR,
      22 * HOUR,
      24 * HOUR + 45 * MIN,
      25 * HOUR,
    ]);

    expect(windows["30m"].sampleCount).toBe(2);
    expect(windows["30m"].cpuUtilization).toBeCloseTo(0.9, 9);
    expect(windows["30m"].peakCpuUtilization).toBeCloseTo(1.0, 9);
    expect(windows["30m"].memoryUsedRatio).toBeCloseTo(0.7, 9);
    expect(windows["30m"].peakMemoryUsedRatio).toBeCloseTo(0.9, 9);
    expect(windows["30m"].diskUsedRatio).toBeCloseTo(0.85, 9);
    expect(windows["30m"].peakDiskUsedRatio).toBeCloseTo(0.9, 9);

    expect(windows["6h"].sampleCount).toBe(3);
    expect(windows["6h"].cpuUtilization).toBeCloseTo((0.6 + 0.8 + 1.0) / 3, 9);
    expect(windows["6h"].peakCpuUtilization).toBeCloseTo(1.0, 9);
    expect(windows["6h"].memoryUsedRatio).toBeCloseTo((0.7 + 0.9 + 0.5) / 3, 9);
    expect(windows["6h"].peakMemoryUsedRatio).toBeCloseTo(0.9, 9);
    expect(windows["6h"].diskUsedRatio).toBeCloseTo((0.7 + 0.8 + 0.9) / 3, 9);
    expect(windows["6h"].peakDiskUsedRatio).toBeCloseTo(0.9, 9);

    expect(windows["24h"].sampleCount).toBe(4);
    expect(windows["24h"].cpuUtilization).toBeCloseTo((0.4 + 0.6 + 0.8 + 1.0) / 4, 9);
    expect(windows["24h"].peakCpuUtilization).toBeCloseTo(1.0, 9);
    expect(windows["24h"].memoryUsedRatio).toBeCloseTo((0.5 + 0.7 + 0.9 + 0.5) / 4, 9);
    expect(windows["24h"].peakMemoryUsedRatio).toBeCloseTo(0.9, 9);
    expect(windows["24h"].diskUsedRatio).toBeCloseTo((0.6 + 0.7 + 0.8 + 0.9) / 4, 9);
    expect(windows["24h"].peakDiskUsedRatio).toBeCloseTo(0.9, 9);
  });

  it("handles null metrics without skewing averages and keeps one sample per 30s", () => {
    const s1 = HostResources.recordHostResourcesHistorySample([], {
      sampledAt: 1_000,
      cpuUtilization: null,
      memoryUsedRatio: 0.4,
      diskUsedRatio: null,
    });
    const allNullBuckets = Array.from({ length: 30 }, () => null);
    const rightmostMemoryBuckets = [...Array.from({ length: 29 }, () => null), 40];
    expect(s1.windows["30m"]).toEqual({
      sampleCount: 1,
      cpuUtilization: null,
      peakCpuUtilization: null,
      memoryUsedRatio: 0.4,
      peakMemoryUsedRatio: 0.4,
      diskUsedRatio: null,
      peakDiskUsedRatio: null,
      bucketCount: 30,
      bucketDurationMs: 60_000,
      cpuBuckets: allNullBuckets,
      memoryBuckets: rightmostMemoryBuckets,
      diskBuckets: allNullBuckets,
    });

    const s2 = HostResources.recordHostResourcesHistorySample(s1.history, {
      sampledAt: 31_000,
      cpuUtilization: 0.2,
      memoryUsedRatio: 0.6,
      diskUsedRatio: null,
    });
    expect(s2.windows["30m"].sampleCount).toBe(2);
    expect(s2.windows["30m"].cpuUtilization).toBeCloseTo(0.2, 9);
    expect(s2.windows["30m"].peakCpuUtilization).toBeCloseTo(0.2, 9);
    expect(s2.windows["30m"].memoryUsedRatio).toBeCloseTo(0.5, 9);
    expect(s2.windows["30m"].peakMemoryUsedRatio).toBeCloseTo(0.6, 9);
    expect(s2.windows["30m"].diskUsedRatio).toBeNull();
    expect(s2.windows["30m"].peakDiskUsedRatio).toBeNull();

    // A listening client samples every 5s; those must not outweigh the 30s background samples.
    const s3 = HostResources.recordHostResourcesHistorySample(s2.history, {
      sampledAt: 36_000,
      cpuUtilization: 1,
      memoryUsedRatio: 1,
      diskUsedRatio: 1,
    });
    expect(s3.history).toBe(s2.history);
    expect(s3.windows["30m"].sampleCount).toBe(2);
    expect(s3.windows["30m"].cpuUtilization).toBeCloseTo(0.2, 9);
  });

  it("places samples into 30 chronological buckets per window, averages within buckets, and marks gaps as null", () => {
    const now = 24 * HOUR;
    const window30Start = now - 30 * MIN;
    let history: ReadonlyArray<HostResources.HostResourcesHistoryPoint> = [];
    const push = (point: HostResources.HostResourcesHistoryPoint) => {
      const result = HostResources.recordHostResourcesHistorySample(history, point);
      history = result.history;
      return result.windows;
    };

    // Oldest boundary of 24h window -> bucket 0 in 24h
    push({ sampledAt: 0, cpuUtilization: 0.15, memoryUsedRatio: 0.25, diskUsedRatio: 0.5 });
    // Oldest boundary of 6h window (18h) -> bucket 0 in 6h
    push({
      sampledAt: 18 * HOUR,
      cpuUtilization: 0.35,
      memoryUsedRatio: 0.45,
      diskUsedRatio: 0.55,
    });
    // Oldest boundary of 30m window -> bucket 0 in 30m
    push({
      sampledAt: window30Start,
      cpuUtilization: 0.1,
      memoryUsedRatio: 0.2,
      diskUsedRatio: 0.6,
    });
    // Two samples inside bucket 15 of 30m (offset 15m00s and 15m30s); a third 15s later is too soon to keep
    push({
      sampledAt: window30Start + 15 * MIN,
      cpuUtilization: 0.2,
      memoryUsedRatio: 0.4,
      diskUsedRatio: 0.7,
    });
    push({
      sampledAt: window30Start + 15 * MIN + 30_000,
      cpuUtilization: 0.8,
      memoryUsedRatio: 0.6,
      diskUsedRatio: 0.8,
    });
    push({
      sampledAt: window30Start + 15 * MIN + 45_000,
      cpuUtilization: null,
      memoryUsedRatio: 0.8,
      diskUsedRatio: null,
    });
    // Rightmost sample at `now` -> always lands in bucket 29
    const windows = push({
      sampledAt: now,
      cpuUtilization: 0.914,
      memoryUsedRatio: 0.856,
      diskUsedRatio: 0.9,
    });

    expect(windows["30m"].bucketCount).toBe(30);
    expect(windows["30m"].bucketDurationMs).toBe(60_000);
    expect(windows["6h"].bucketCount).toBe(30);
    expect(windows["6h"].bucketDurationMs).toBe(720_000);
    expect(windows["24h"].bucketCount).toBe(30);
    expect(windows["24h"].bucketDurationMs).toBe(2_880_000);

    expect(windows["30m"].cpuBuckets).toHaveLength(30);
    expect(windows["30m"].memoryBuckets).toHaveLength(30);
    expect(windows["30m"].diskBuckets).toHaveLength(30);

    // 30m: bucket 0 (oldest), bucket 15 (averaged ignoring null), bucket 29 (newest), gaps are null
    expect(windows["30m"].cpuBuckets?.[0]).toBe(10);
    expect(windows["30m"].cpuBuckets?.[1]).toBeNull();
    expect(windows["30m"].cpuBuckets?.[14]).toBeNull();
    expect(windows["30m"].cpuBuckets?.[15]).toBe(50);
    expect(windows["30m"].cpuBuckets?.[16]).toBeNull();
    expect(windows["30m"].cpuBuckets?.[28]).toBeNull();
    expect(windows["30m"].cpuBuckets?.[29]).toBe(91);

    expect(windows["30m"].memoryBuckets?.[0]).toBe(20);
    expect(windows["30m"].memoryBuckets?.[15]).toBe(50);
    expect(windows["30m"].memoryBuckets?.[29]).toBe(86);

    expect(windows["30m"].diskBuckets?.[0]).toBe(60);
    expect(windows["30m"].diskBuckets?.[15]).toBe(75);
    expect(windows["30m"].diskBuckets?.[29]).toBe(90);

    // 6h: 18h lands in bucket 0, 24h lands in bucket 29, middle gaps are null
    expect(windows["6h"].cpuBuckets?.[0]).toBe(35);
    expect(windows["6h"].cpuBuckets?.[1]).toBeNull();
    expect(windows["6h"].cpuBuckets?.[29]).toBe(91);

    // 24h: t=0 -> bucket 0, t=18h -> bucket floor(18*60/48)=22, t=23h30m..24h all fall in final 48m bucket 29
    // avg((0.1 + 0.2 + 0.8 + 0.914) / 4) = 0.5035 -> 50
    expect(windows["24h"].cpuBuckets?.[0]).toBe(15);
    expect(windows["24h"].cpuBuckets?.[1]).toBeNull();
    expect(windows["24h"].cpuBuckets?.[22]).toBe(35);
    expect(windows["24h"].cpuBuckets?.[29]).toBe(50);
  });

  it.effect("restores a saved history without samples older than 24h or from the future", () =>
    Effect.gen(function* () {
      const now = 30 * HOUR;
      const point = (sampledAt: number): HostResources.HostResourcesHistoryPoint => ({
        sampledAt,
        cpuUtilization: 0.123456,
        memoryUsedRatio: null,
        diskUsedRatio: 0.5,
      });
      const saved = HostResources.encodeHostResourcesHistory([
        point(5 * HOUR),
        point(29 * HOUR),
        point(31 * HOUR),
      ]);

      expect(yield* HostResources.decodeHostResourcesHistory(saved, now)).toEqual([
        { ...point(29 * HOUR), cpuUtilization: 0.1235 },
      ]);
      expect(yield* HostResources.decodeHostResourcesHistory("{ torn write", now)).toEqual([]);
    }),
  );
});
