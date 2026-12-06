import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useAtomValue } from "@effect/atom-react";
import { connectionErrorText, connectionStatusText } from "@t3tools/client-runtime/connection";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  SYSTEM_USAGE_BUCKET_COUNT,
  SYSTEM_USAGE_WINDOWS,
  utilizationBarColor,
  type AggregatedSystemUsage,
  type DerivedHostMetrics,
  type SystemUsageEnvironment,
  type SystemUsageWindowKey,
} from "@t3tools/client-runtime/state/system-usage";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { T, msg, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { LayersIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useSystemUsage } from "../../state/systemUsage";
import { resolveHour12 } from "../../timestampFormat";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const WINDOW_LABELS = {
  "30m": msg({ context: "time window duration" })`30m`,
  "6h": msg({ context: "time window duration" })`6h`,
  "24h": msg({ context: "time window duration" })`24h`,
} as const satisfies Record<SystemUsageWindowKey, unknown>;

const WINDOW_START_LABELS = {
  "30m": msg({ context: "timeline axis start label" })`30m ago`,
  "6h": msg({ context: "timeline axis start label" })`6h ago`,
  "24h": msg({ context: "timeline axis start label" })`24h ago`,
} as const satisfies Record<SystemUsageWindowKey, unknown>;

const EMPTY_BUCKETS: readonly (number | null)[] = Array.from(
  { length: SYSTEM_USAGE_BUCKET_COUNT },
  () => null,
);

const bucketTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getBucketTimeFormatter(locale: string, hour12: boolean): Intl.DateTimeFormat {
  const key = `${locale}:${hour12 ? "12" : "24"}`;
  let formatter = bucketTimeFormatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      hour: hour12 ? "numeric" : "2-digit",
      minute: "2-digit",
      hour12,
    });
    bucketTimeFormatterCache.set(key, formatter);
  }
  return formatter;
}

function formatBucketTimeRange(
  sampledAt: number | null,
  bucketIndex: number,
  bucketCount: number,
  bucketDurationMs: number,
  locale: string,
  hour12: boolean,
): string | null {
  if (
    sampledAt === null ||
    !Number.isFinite(sampledAt) ||
    bucketCount <= 0 ||
    bucketDurationMs <= 0
  ) {
    return null;
  }
  const startMs = sampledAt - (bucketCount - bucketIndex) * bucketDurationMs;
  const endMs = sampledAt - (bucketCount - bucketIndex - 1) * bucketDurationMs;
  const formatter = getBucketTimeFormatter(locale, hour12);
  return `${formatter.format(new Date(startMs))}–${formatter.format(new Date(endMs))}`;
}

interface MetricRowSpec {
  readonly id: "cpu" | "memory" | "disk";
  readonly label: string;
  readonly averagePercent: number | null;
  readonly peakPercent: number | null;
  readonly currentPercent: number | null;
  readonly buckets: readonly (number | null)[];
  readonly detail: string;
  readonly tooltipDetail: string | null;
}

interface TimelineTiming {
  readonly sampledAt: number | null;
  readonly bucketCount: number;
  readonly bucketDurationMs: number;
}

function isSystemUsageWindowKey(value: string | null | undefined): value is SystemUsageWindowKey {
  return SYSTEM_USAGE_WINDOWS.some((key) => key === value);
}

function formatWholePercent(percent: number | null): string | null {
  if (percent === null || !Number.isFinite(percent)) return null;
  return `${Math.round(Math.max(0, Math.min(100, percent)))}%`;
}

function clampBarPercent(percent: number | null): number | null {
  if (percent === null || !Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(100, percent));
}

function resolveSystemUsageShortcut(
  event: ShortcutEventLike & { target: EventTarget | null },
  keybindings: ResolvedKeybindingsConfig,
) {
  const target = event.target;
  if (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable ||
      target.closest(
        '[role="dialog"]:not([data-app-modal]), [aria-modal="true"]:not([data-app-modal]), [data-slot$="popup"]:not([data-app-modal])',
      ))
  ) {
    return null;
  }

  return resolveShortcutCommand(event, keybindings);
}

export function SystemUsagePage() {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const modalActionsRef = useRef<DialogPrimitive.Root.Actions | null>(null);
  const refreshingRef = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [windowKey, setWindowKey] = useState<SystemUsageWindowKey>("30m");

  const { environments, aggregated, isPending, refresh } = useSystemUsage(windowKey);

  const onSystemUsageKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    ) {
      return;
    }
    const command = resolveSystemUsageShortcut(event, keybindings);
    if (command === "systemUsage.open") {
      event.preventDefault();
      event.stopPropagation();
      modalActionsRef.current?.close();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture keydown listener so the systemUsage.open shortcut toggles the modal closed
  useEffect(() => {
    globalThis.window.addEventListener("keydown", onSystemUsageKeyDown, true);
    return () => globalThis.window.removeEventListener("keydown", onSystemUsageKeyDown, true);
  }, []);

  const handleRefresh = async () => {
    if (refreshingRef.current || aggregated.connectedEnvironmentCount === 0) return;
    refreshingRef.current = true;
    setIsRefreshing(true);
    await settlePromise(refresh);
    refreshingRef.current = false;
    setIsRefreshing(false);
  };

  const windowLabel = m(WINDOW_LABELS[windowKey]);
  const windowStartLabel = m(WINDOW_START_LABELS[windowKey]);

  return (
    <AppRouteModal label={gt`System usage`} actionsRef={modalActionsRef}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="@container/system-header flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2">
          <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2">
            <WorkspaceBreadcrumb ariaLabel={gt`System usage breadcrumb`} className="min-w-0">
              <WorkspaceBreadcrumbItem current>
                <h1>
                  <T>System usage</T>
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>

            <div className="flex shrink-0 items-center justify-end gap-2">
              <div className="hidden @lg/system-header:flex">
                <ToggleGroup
                  aria-label={gt`System usage timeframe`}
                  variant="segmented"
                  value={[windowKey]}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (isSystemUsageWindowKey(value)) setWindowKey(value);
                  }}
                >
                  {SYSTEM_USAGE_WINDOWS.map((key) => (
                    <Toggle key={key} value={key}>
                      {m(WINDOW_LABELS[key])}
                    </Toggle>
                  ))}
                </ToggleGroup>
              </div>
              <div className="flex @lg/system-header:hidden">
                <Select
                  value={windowKey}
                  onValueChange={(value) => {
                    if (isSystemUsageWindowKey(value)) setWindowKey(value);
                  }}
                >
                  <SelectTrigger
                    aria-label={gt`System usage timeframe`}
                    size="compact"
                    variant="ghost"
                    className="w-auto min-w-0"
                  >
                    <SelectValue>{windowLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {SYSTEM_USAGE_WINDOWS.map((key) => (
                      <SelectItem key={key} value={key}>
                        {m(WINDOW_LABELS[key])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <Button
                onClick={() => void handleRefresh()}
                aria-label={gt`Refresh system usage`}
                aria-busy={isRefreshing}
                disabled={isRefreshing || aggregated.connectedEnvironmentCount === 0}
                size="icon-sm"
                variant="ghost"
              >
                <RefreshIcon size="sm" refreshing={isRefreshing} />
              </Button>
            </div>
          </div>
          <AppRouteModalClose />
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {environments.length === 0 ? (
              <p className="py-8 text-sm text-muted-foreground">
                <T>Connect a host to see system usage.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-6">
                <AllHostsCard
                  aggregated={aggregated}
                  isPending={isPending}
                  windowLabel={windowLabel}
                  windowStartLabel={windowStartLabel}
                  locale={locale}
                  hour12={hour12}
                />

                <section className="flex flex-col gap-2.5">
                  <h2 className="text-xs font-medium text-muted-foreground">
                    <T>Hosts</T>
                  </h2>
                  <div className="flex flex-col gap-2.5">
                    {environments.map((environment) => (
                      <HostUsageCard
                        key={environment.environmentId}
                        environment={environment}
                        windowLabel={windowLabel}
                        windowStartLabel={windowStartLabel}
                        locale={locale}
                        hour12={hour12}
                      />
                    ))}
                  </div>
                </section>
              </div>
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}

function AllHostsCard({
  aggregated,
  isPending,
  windowLabel,
  windowStartLabel,
  locale,
  hour12,
}: {
  readonly aggregated: AggregatedSystemUsage;
  readonly isPending: boolean;
  readonly windowLabel: string;
  readonly windowStartLabel: string;
  readonly locale: string;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const connectedSummary =
    aggregated.connectedEnvironmentCount === aggregated.totalEnvironmentCount
      ? gt`${{ count: aggregated.connectedEnvironmentCount }} connected`
      : gt`${{ connected: aggregated.connectedEnvironmentCount }} of ${{ total: aggregated.totalEnvironmentCount }} connected`;

  const coresText =
    aggregated.totalCpuCores > 0
      ? gt`${plural(
          { count: aggregated.totalCpuCores },
          {
            one: part`${{ count: aggregated.totalCpuCores }} core`,
            other: part`${{ count: aggregated.totalCpuCores }} cores`,
          },
        )}`
      : null;

  const rows: readonly MetricRowSpec[] = [
    {
      id: "cpu",
      label: gt({ context: "system resource metric" })`CPU`,
      averagePercent: aggregated.cpuPercent,
      peakPercent: aggregated.peakCpuPercent,
      currentPercent: aggregated.currentCpuPercent,
      buckets: aggregated.cpuBuckets,
      detail: coresText ?? "-",
      tooltipDetail: coresText,
    },
    {
      id: "memory",
      label: gt({ context: "system resource metric" })`Memory`,
      averagePercent: aggregated.memoryUsedPercent,
      peakPercent: aggregated.peakMemoryUsedPercent,
      currentPercent: aggregated.currentMemoryUsedPercent,
      buckets: aggregated.memoryBuckets,
      detail:
        aggregated.memoryTotalBytes > 0
          ? gt`${{ used: formatBytes(aggregated.memoryUsedBytes) }} / ${{ total: formatBytes(aggregated.memoryTotalBytes) }}`
          : gt`Unavailable`,
      tooltipDetail:
        aggregated.memoryTotalBytes > 0
          ? gt`${{ available: formatBytes(aggregated.memoryAvailableBytes) }} available of ${{ total: formatBytes(aggregated.memoryTotalBytes) }}`
          : null,
    },
    {
      id: "disk",
      label: gt({ context: "system resource metric" })`Disk`,
      averagePercent: aggregated.diskUsedPercent,
      peakPercent: aggregated.peakDiskUsedPercent,
      currentPercent: aggregated.currentDiskUsedPercent,
      buckets: aggregated.diskBuckets,
      detail:
        aggregated.diskTotalBytes !== null && aggregated.diskUsedBytes !== null
          ? gt`${{ used: formatBytes(aggregated.diskUsedBytes) }} / ${{ total: formatBytes(aggregated.diskTotalBytes) }}`
          : gt`Unavailable`,
      tooltipDetail:
        aggregated.diskFreeBytes !== null && aggregated.diskTotalBytes !== null
          ? gt`${{ free: formatBytes(aggregated.diskFreeBytes) }} free of ${{ total: formatBytes(aggregated.diskTotalBytes) }}`
          : null,
    },
  ];

  const timing: TimelineTiming = {
    sampledAt: aggregated.sampledAt,
    bucketCount: aggregated.bucketCount,
    bucketDurationMs: aggregated.bucketDurationMs,
  };

  return (
    <section className="@container rounded-xl border border-border/60 bg-card/50 px-4 py-3.5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <LayersIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <h2 className="truncate text-sm font-medium text-foreground">
            <T>All hosts</T>
          </h2>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {connectedSummary}
        </span>
      </div>

      {isPending ? (
        <UsageCardRowsSkeleton />
      ) : aggregated.reportingEnvironmentCount > 0 ? (
        <UsageMetricRows
          rows={rows}
          timing={timing}
          windowLabel={windowLabel}
          windowStartLabel={windowStartLabel}
          locale={locale}
          hour12={hour12}
        />
      ) : aggregated.connectedEnvironmentCount === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No hosts connected.</T>
        </p>
      ) : (
        <p className="text-xs text-warning-foreground">
          <T>Could not read host resources.</T>
        </p>
      )}
    </section>
  );
}

function HostUsageCard({
  environment,
  windowLabel,
  windowStartLabel,
  locale,
  hour12,
}: {
  readonly environment: SystemUsageEnvironment;
  readonly windowLabel: string;
  readonly windowStartLabel: string;
  readonly locale: string;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const isConnecting =
    environment.connection.phase === "connecting" ||
    environment.connection.phase === "reconnecting";
  const connectionError = connectionErrorText(environment.connection, m);

  return (
    <section className="@container rounded-xl border border-border/60 bg-card/20 px-4 py-3.5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              environment.isConnected ? "bg-success" : "bg-muted-foreground/40",
            )}
          />
          <h3 className="truncate text-sm font-medium text-foreground">{environment.label}</h3>
          {environment.isPrimary ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
              {gt({ context: "primary local environment badge" })`Current`}
            </span>
          ) : null}
        </div>
        {!environment.isConnected ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            {isConnecting
              ? gt({ context: "connection status" })`Connecting…`
              : gt({ context: "connection status" })`Offline`}
          </span>
        ) : null}
      </div>

      {!environment.isConnected ? (
        <p className="text-xs text-muted-foreground">
          {connectionError !== null
            ? connectionStatusText(environment.connection, m)
            : isConnecting
              ? gt`Waiting for connection…`
              : gt`Connect this host to see usage.`}
        </p>
      ) : environment.metrics !== null ? (
        <HostMetricsRows
          metrics={environment.metrics}
          windowLabel={windowLabel}
          windowStartLabel={windowStartLabel}
          locale={locale}
          hour12={hour12}
        />
      ) : environment.hasError ? (
        <p className="text-xs text-warning-foreground">
          <T>Could not read host resources.</T>
        </p>
      ) : (
        <UsageCardRowsSkeleton />
      )}
    </section>
  );
}

function HostMetricsRows({
  metrics,
  windowLabel,
  windowStartLabel,
  locale,
  hour12,
}: {
  readonly metrics: DerivedHostMetrics;
  readonly windowLabel: string;
  readonly windowStartLabel: string;
  readonly locale: string;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const coresText =
    metrics.cpuCount > 0
      ? gt`${plural(
          { count: metrics.cpuCount },
          {
            one: part`${{ count: metrics.cpuCount }} core`,
            other: part`${{ count: metrics.cpuCount }} cores`,
          },
        )}`
      : null;

  const rows: readonly MetricRowSpec[] = [
    {
      id: "cpu",
      label: gt({ context: "system resource metric" })`CPU`,
      averagePercent: metrics.cpuPercent,
      peakPercent: metrics.peakCpuPercent,
      currentPercent: metrics.currentCpuPercent,
      buckets: metrics.cpuBuckets,
      detail: coresText ?? "-",
      tooltipDetail: coresText,
    },
    {
      id: "memory",
      label: gt({ context: "system resource metric" })`Memory`,
      averagePercent: metrics.memoryUsedPercent,
      peakPercent: metrics.peakMemoryUsedPercent,
      currentPercent: metrics.currentMemoryUsedPercent,
      buckets: metrics.memoryBuckets,
      detail:
        metrics.memoryTotalBytes > 0
          ? gt`${{ used: formatBytes(metrics.memoryUsedBytes) }} / ${{ total: formatBytes(metrics.memoryTotalBytes) }}`
          : gt`Unavailable`,
      tooltipDetail:
        metrics.memoryTotalBytes > 0
          ? gt`${{ available: formatBytes(metrics.memoryAvailableBytes) }} available of ${{ total: formatBytes(metrics.memoryTotalBytes) }}`
          : null,
    },
    {
      id: "disk",
      label: gt({ context: "system resource metric" })`Disk`,
      averagePercent: metrics.diskUsedPercent,
      peakPercent: metrics.peakDiskUsedPercent,
      currentPercent: metrics.currentDiskUsedPercent,
      buckets: metrics.diskBuckets,
      detail:
        metrics.diskTotalBytes !== null && metrics.diskUsedBytes !== null
          ? gt`${{ used: formatBytes(metrics.diskUsedBytes) }} / ${{ total: formatBytes(metrics.diskTotalBytes) }}`
          : gt`Unavailable`,
      tooltipDetail:
        metrics.diskFreeBytes !== null && metrics.diskTotalBytes !== null
          ? gt`${{ free: formatBytes(metrics.diskFreeBytes) }} free of ${{ total: formatBytes(metrics.diskTotalBytes) }}`
          : null,
    },
  ];

  const timing: TimelineTiming = {
    sampledAt: metrics.sampledAt,
    bucketCount: metrics.bucketCount,
    bucketDurationMs: metrics.bucketDurationMs,
  };

  return (
    <UsageMetricRows
      rows={rows}
      timing={timing}
      windowLabel={windowLabel}
      windowStartLabel={windowStartLabel}
      locale={locale}
      hour12={hour12}
    />
  );
}

function UsageMetricRows({
  rows,
  timing,
  windowLabel,
  windowStartLabel,
  locale,
  hour12,
}: {
  readonly rows: readonly MetricRowSpec[];
  readonly timing: TimelineTiming;
  readonly windowLabel: string;
  readonly windowStartLabel: string;
  readonly locale: string;
  readonly hour12: boolean;
}) {
  const gt = useGT();

  return (
    <div className="flex flex-col gap-3 @lg:grid @lg:grid-cols-[9.5rem_minmax(0,1fr)_9rem] @lg:items-center @lg:gap-x-4 @lg:gap-y-2.5">
      {rows.map((row) => {
        const currentBarPercent = clampBarPercent(row.currentPercent);
        const currentPercentText = formatWholePercent(row.currentPercent) ?? "-";
        return (
          <div
            key={row.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 @lg:contents"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="w-13 shrink-0 truncate text-xs text-muted-foreground">
                {row.label}
              </span>
              <div
                aria-hidden="true"
                className="h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-muted-foreground/20 dark:bg-muted/80"
              >
                {currentBarPercent !== null && currentBarPercent > 0 ? (
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${currentBarPercent}%`,
                      backgroundColor: utilizationBarColor(currentBarPercent),
                    }}
                  />
                ) : null}
              </div>
              <span className="w-9 shrink-0 text-end text-xs font-medium text-foreground tabular-nums">
                {currentPercentText}
              </span>
            </div>

            <div className="order-last col-span-2 min-w-0 @lg:order-none @lg:col-span-1">
              <UsageMetricTimelineBar
                row={row}
                timing={timing}
                windowLabel={windowLabel}
                locale={locale}
                hour12={hour12}
              />
            </div>

            <span className="truncate text-end text-xs whitespace-nowrap text-muted-foreground tabular-nums">
              {row.detail}
            </span>
          </div>
        );
      })}

      <div
        aria-hidden="true"
        className="flex items-center justify-between text-2xs text-muted-foreground/70 tabular-nums @lg:col-start-2 @lg:-mt-1"
      >
        <span>{windowStartLabel}</span>
        <span>{gt({ context: "timeline axis end label" })`Now`}</span>
      </div>
    </div>
  );
}

function UsageMetricTimelineBar({
  row,
  timing,
  windowLabel,
  locale,
  hour12,
}: {
  readonly row: MetricRowSpec;
  readonly timing: TimelineTiming;
  readonly windowLabel: string;
  readonly locale: string;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const buckets = row.buckets.length > 0 ? row.buckets : EMPTY_BUCKETS;
  const bucketCount =
    buckets.length > 0
      ? buckets.length
      : timing.bucketCount > 0
        ? timing.bucketCount
        : SYSTEM_USAGE_BUCKET_COUNT;
  const activeIndex =
    hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < buckets.length
      ? hoveredIndex
      : null;

  const averageText = formatWholePercent(row.averagePercent);
  const peakText = formatWholePercent(row.peakPercent);
  const currentText = formatWholePercent(row.currentPercent);

  const ariaLabel =
    currentText !== null && averageText !== null
      ? gt`${{ metric: row.label }}: ${{ current: currentText }} current, ${{ average: averageText }} ${{ window: windowLabel }} average, ${{ detail: row.detail }}`
      : currentText !== null
        ? gt`${{ metric: row.label }}: ${{ current: currentText }} current, ${{ detail: row.detail }}`
        : gt`${{ metric: row.label }}: ${{ detail: row.detail }}`;

  const activeBucketValue = activeIndex !== null ? (buckets[activeIndex] ?? null) : null;
  const activeBucketPercent = formatWholePercent(activeBucketValue);
  const activeBucketRange =
    activeIndex !== null
      ? formatBucketTimeRange(
          timing.sampledAt,
          activeIndex,
          bucketCount,
          timing.bucketDurationMs,
          locale,
          hour12,
        )
      : null;

  const headlineText =
    activeIndex !== null
      ? activeBucketPercent !== null
        ? activeBucketRange !== null
          ? gt`${{ range: activeBucketRange }} · ${{ percent: activeBucketPercent }}`
          : activeBucketPercent
        : activeBucketRange !== null
          ? gt`${{ range: activeBucketRange }} · No data`
          : gt`No data`
      : averageText !== null
        ? gt`${{ metric: row.label }} · ${{ window: windowLabel }} avg ${{ average: averageText }}`
        : currentText !== null
          ? row.label
          : gt`${{ metric: row.label }} unavailable`;

  const summaryText =
    activeIndex !== null
      ? averageText !== null && peakText !== null && currentText !== null
        ? gt`${{ window: windowLabel }} avg ${{ average: averageText }} · Peak ${{ peak: peakText }} · Current ${{ current: currentText }}`
        : averageText !== null && peakText !== null
          ? gt`${{ window: windowLabel }} avg ${{ average: averageText }} · Peak ${{ peak: peakText }}`
          : averageText !== null && currentText !== null
            ? gt`${{ window: windowLabel }} avg ${{ average: averageText }} · Current ${{ current: currentText }}`
            : averageText !== null
              ? gt`${{ window: windowLabel }} avg ${{ average: averageText }}`
              : peakText !== null && currentText !== null
                ? gt`Peak ${{ peak: peakText }} · Current ${{ current: currentText }}`
                : currentText !== null
                  ? gt`Current ${{ current: currentText }}`
                  : null
      : peakText !== null && currentText !== null
        ? gt`Peak ${{ peak: peakText }} · Current ${{ current: currentText }}`
        : peakText !== null
          ? gt`Peak ${{ peak: peakText }}`
          : currentText !== null
            ? gt`Current ${{ current: currentText }}`
            : null;

  const bucketSlots = buckets.map((value, slotIndex) => ({
    id: `${row.id}-bucket-${slotIndex}`,
    index: slotIndex,
    value,
  }));

  return (
    <SharedTooltipTrigger
      render={
        <div
          role="img"
          aria-label={ariaLabel}
          tabIndex={0}
          onMouseLeave={() => setHoveredIndex(null)}
          onBlur={() => setHoveredIndex(null)}
          className="grid h-3.5 w-full cursor-default gap-0.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background @lg:h-4.5"
          style={{ gridTemplateColumns: `repeat(${bucketCount}, minmax(0, 1fr))` }}
        />
      }
      label={
        <div className="flex flex-col gap-0.5 tabular-nums">
          <span className="font-medium text-foreground">{headlineText}</span>
          {summaryText !== null ? (
            <span className="text-muted-foreground">{summaryText}</span>
          ) : null}
          {row.tooltipDetail !== null ? (
            <span className="text-muted-foreground">{row.tooltipDetail}</span>
          ) : null}
        </div>
      }
    >
      {bucketSlots.map((slot) => {
        const isHovered = activeIndex === slot.index;
        const isDimmed = activeIndex !== null && !isHovered;
        const hasValue = slot.value !== null;
        return (
          <div
            key={slot.id}
            onMouseEnter={() => setHoveredIndex(slot.index)}
            className={cn(
              "h-full rounded-xs",
              !hasValue && "bg-muted-foreground/15 dark:bg-muted/65",
              isDimmed && "opacity-45",
              isHovered && "ring-1 ring-inset ring-foreground/60",
            )}
            style={hasValue ? { backgroundColor: utilizationBarColor(slot.value) } : undefined}
          />
        );
      })}
    </SharedTooltipTrigger>
  );
}

function UsageCardRowsSkeleton() {
  return (
    <div className="flex flex-col gap-3 @lg:grid @lg:grid-cols-[9.5rem_minmax(0,1fr)_9rem] @lg:items-center @lg:gap-x-4 @lg:gap-y-2.5">
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex flex-col gap-1.5 @lg:contents">
          <Skeleton className="h-3.5 w-32" />
          <Skeleton className="h-3.5 w-full @lg:h-4.5" />
          <Skeleton className="h-3.5 w-20 @lg:ms-auto" />
        </div>
      ))}
    </div>
  );
}
