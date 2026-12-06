import {
  SYSTEM_USAGE_BUCKET_COUNT,
  SYSTEM_USAGE_WINDOWS,
  utilizationBarColor,
  type AggregatedSystemUsage,
  type DerivedHostMetrics,
  type SystemUsageEnvironment,
  type SystemUsageWindowKey,
} from "@t3tools/client-runtime/state/system-usage";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react-native";
import { use, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useSystemUsage } from "../../state/system-usage";
import { useWorkspaceSettledContentWidth } from "../layout/workspace-content-width";
import { SettingsScreen } from "../settings/components/SettingsScreen";

// Below this the page keeps the phone's stacked bar rows.
const WIDE_WIDTH = 600;
const MAX_CONTENT_WIDTH = 1080;
const BUCKET_SLOTS: readonly number[] = Array.from(
  { length: SYSTEM_USAGE_BUCKET_COUNT },
  (_, slot) => slot,
);

const WINDOW_META: Record<
  SystemUsageWindowKey,
  {
    readonly label: string | Msg;
    readonly agoLabel: string | Msg;
    readonly accessibilityLabel: string | Msg;
  }
> = {
  "30m": {
    label: msg({ context: "short label for the past 30 minutes" })`30m`,
    agoLabel: msg({ context: "time axis start label for the past 30 minutes" })`30m ago`,
    accessibilityLabel: msg("Past 30 minutes"),
  },
  "6h": {
    label: msg({ context: "short label for the past 6 hours" })`6h`,
    agoLabel: msg({ context: "time axis start label for the past 6 hours" })`6h ago`,
    accessibilityLabel: msg("Past 6 hours"),
  },
  "24h": {
    label: msg({ context: "short label for the past 24 hours" })`24h`,
    agoLabel: msg({ context: "time axis start label for the past 24 hours" })`24h ago`,
    accessibilityLabel: msg("Past 24 hours"),
  },
};

export function SystemUsageRouteScreen(props: { readonly workspace?: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const [measuredWidth, setWidth] = useState(0);
  // A workspace pane knows its width in the render that resizes it; measuring lags a frame.
  const width = useWorkspaceSettledContentWidth() ?? measuredWidth;
  const wide = width >= WIDE_WIDTH;

  const [windowKey, setWindowKey] = useState<SystemUsageWindowKey>("30m");
  const windowOptions = SYSTEM_USAGE_WINDOWS.map((value) => ({
    value,
    label: m(WINDOW_META[value].label),
    accessibilityLabel: m(WINDOW_META[value].accessibilityLabel),
  }));

  const { environments, aggregated, isPending, refresh } = useSystemUsage(windowKey, !headerOnly);

  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const handleRefresh = () => {
    if (refreshingRef.current || aggregated.connectedEnvironmentCount === 0) return;
    refreshingRef.current = true;
    setRefreshing(true);
    void refresh().finally(() => {
      refreshingRef.current = false;
      setRefreshing(false);
    });
  };

  return (
    <SettingsScreen
      title={gt({ context: "screen title, system resource usage" })`System`}
      refresh={{
        accessibilityLabel: gt`Refresh system usage`,
        disabled: refreshing || aggregated.connectedEnvironmentCount === 0,
        onPress: handleRefresh,
      }}
      workspaceRoot={props.workspace}
    >
      {headerOnly ? null : (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
          onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
          refreshControl={
            aggregated.connectedEnvironmentCount > 0 ? (
              <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />
            ) : undefined
          }
        >
          <View className="w-full gap-4 self-center" style={{ maxWidth: MAX_CONTENT_WIDTH }}>
            {environments.length === 0 ? (
              <Text className="py-16 text-center text-base text-foreground-muted">
                <T>Connect an environment to view system usage.</T>
              </Text>
            ) : (
              <>
                <SegmentedControl
                  options={windowOptions}
                  selected={windowKey}
                  onSelect={setWindowKey}
                  size="compact"
                  className={wide ? "w-64 self-end" : undefined}
                />

                <AllHostsCard
                  aggregated={aggregated}
                  isPending={isPending}
                  wide={wide}
                  windowKey={windowKey}
                />

                <View className="gap-2">
                  <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
                    {gt({ context: "section heading above host system usage cards" })`Hosts`}
                  </Text>
                  <View className="gap-3">
                    {environments.map((environment) => (
                      <HostUsageCard
                        key={environment.environmentId}
                        environment={environment}
                        wide={wide}
                        windowKey={windowKey}
                      />
                    ))}
                  </View>
                </View>
              </>
            )}
          </View>
        </ScrollView>
      )}
    </SettingsScreen>
  );
}

function AllHostsCard(props: {
  readonly aggregated: AggregatedSystemUsage;
  readonly isPending: boolean;
  readonly wide: boolean;
  readonly windowKey: SystemUsageWindowKey;
}) {
  const gt = useGT();
  const { aggregated, isPending, wide, windowKey } = props;

  const connectedSummary =
    aggregated.connectedEnvironmentCount === aggregated.totalEnvironmentCount
      ? gt`${{ count: aggregated.connectedEnvironmentCount }} connected`
      : gt`${{ connected: aggregated.connectedEnvironmentCount }} of ${{ total: aggregated.totalEnvironmentCount }} connected`;

  return (
    <View className="gap-3.5 rounded-[24px] border-continuous bg-grouped-card p-4">
      <View className="flex-row items-center justify-between gap-3">
        <Text className="text-base font-t3-semibold text-foreground">
          <T>All hosts</T>
        </Text>
        <Text className="text-xs tabular-nums text-foreground-muted">{connectedSummary}</Text>
      </View>

      {aggregated.connectedEnvironmentCount === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>Live CPU, memory, and disk telemetry appears once connected.</T>
        </Text>
      ) : isPending ? (
        <CardBarsSkeleton wide={wide} />
      ) : aggregated.reportingEnvironmentCount === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>Could not read system resources.</T>
        </Text>
      ) : (
        <MetricBars
          wide={wide}
          windowKey={windowKey}
          currentCpuPercent={aggregated.currentCpuPercent}
          cpuBuckets={aggregated.cpuBuckets}
          cpuCount={aggregated.totalCpuCores}
          currentMemoryUsedPercent={aggregated.currentMemoryUsedPercent}
          memoryBuckets={aggregated.memoryBuckets}
          memoryUsedBytes={aggregated.memoryUsedBytes}
          memoryTotalBytes={aggregated.memoryTotalBytes}
          currentDiskUsedPercent={aggregated.currentDiskUsedPercent}
          diskBuckets={aggregated.diskBuckets}
          diskUsedBytes={aggregated.diskUsedBytes}
          diskTotalBytes={aggregated.diskTotalBytes}
        />
      )}
    </View>
  );
}

function HostUsageCard(props: {
  readonly environment: SystemUsageEnvironment;
  readonly wide: boolean;
  readonly windowKey: SystemUsageWindowKey;
}) {
  const gt = useGT();
  const { environment, wide, windowKey } = props;

  return (
    <View
      className={cn(
        "gap-3.5 rounded-[24px] border-continuous bg-grouped-card p-4",
        !environment.isConnected && "opacity-70",
      )}
    >
      <View className="flex-row items-center justify-between gap-3">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <View
            className={cn(
              "size-2 shrink-0 rounded-full",
              environment.isConnected ? "bg-adaptive-emerald-600-400" : "bg-foreground-tertiary",
            )}
          />
          <Text className="shrink text-base font-t3-medium text-foreground" numberOfLines={1}>
            {environment.label}
          </Text>
        </View>
        {!environment.isConnected ? (
          <Text className="text-xs text-foreground-muted">
            {connectionPhaseLabel(environment.connection.phase, gt)}
          </Text>
        ) : environment.isPrimary ? (
          <View className="rounded-full bg-subtle px-2.5 py-0.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt({ context: "badge on the primary host card" })`Current`}
            </Text>
          </View>
        ) : null}
      </View>

      {!environment.isConnected ? (
        <Text className="text-sm text-foreground-muted">
          {environment.connection.phase === "connecting" ||
          environment.connection.phase === "reconnecting"
            ? gt`Connecting to host…`
            : gt`Host is offline.`}
        </Text>
      ) : environment.isPending ? (
        <CardBarsSkeleton wide={wide} />
      ) : environment.metrics !== null ? (
        <HostMetricBars metrics={environment.metrics} wide={wide} windowKey={windowKey} />
      ) : (
        <Text className="text-sm text-foreground-muted">
          <T>Could not read system resources.</T>
        </Text>
      )}
    </View>
  );
}

function HostMetricBars(props: {
  readonly metrics: DerivedHostMetrics;
  readonly wide: boolean;
  readonly windowKey: SystemUsageWindowKey;
}) {
  const { metrics, wide, windowKey } = props;
  return (
    <MetricBars
      wide={wide}
      windowKey={windowKey}
      currentCpuPercent={metrics.currentCpuPercent}
      cpuBuckets={metrics.cpuBuckets}
      cpuCount={metrics.cpuCount}
      currentMemoryUsedPercent={metrics.currentMemoryUsedPercent}
      memoryBuckets={metrics.memoryBuckets}
      memoryUsedBytes={metrics.memoryUsedBytes}
      memoryTotalBytes={metrics.memoryTotalBytes}
      currentDiskUsedPercent={metrics.currentDiskUsedPercent}
      diskBuckets={metrics.diskBuckets}
      diskUsedBytes={metrics.diskUsedBytes}
      diskTotalBytes={metrics.diskTotalBytes}
    />
  );
}

function MetricBars(props: {
  readonly wide: boolean;
  readonly windowKey: SystemUsageWindowKey;
  readonly currentCpuPercent: number | null;
  readonly cpuBuckets: readonly (number | null)[];
  readonly cpuCount: number;
  readonly currentMemoryUsedPercent: number | null;
  readonly memoryBuckets: readonly (number | null)[];
  readonly memoryUsedBytes: number;
  readonly memoryTotalBytes: number;
  readonly currentDiskUsedPercent: number | null;
  readonly diskBuckets: readonly (number | null)[];
  readonly diskUsedBytes: number | null;
  readonly diskTotalBytes: number | null;
}) {
  const gt = useGT();
  const cpuDetail =
    props.cpuCount > 0
      ? gt`${plural(
          { count: props.cpuCount },
          {
            one: part`${{ count: props.cpuCount }} core`,
            other: part`${{ count: props.cpuCount }} cores`,
          },
        )}`
      : gt`Unavailable`;

  const memoryDetail =
    props.memoryTotalBytes > 0
      ? `${formatBytes(props.memoryUsedBytes)} / ${formatBytes(props.memoryTotalBytes)}`
      : gt`Unavailable`;

  const diskDetail =
    props.diskTotalBytes !== null && props.diskUsedBytes !== null && props.diskTotalBytes > 0
      ? `${formatBytes(props.diskUsedBytes)} / ${formatBytes(props.diskTotalBytes)}`
      : gt`Unavailable`;

  return (
    <View className="gap-2.5">
      <View className="gap-3">
        <ResourceBarRow
          wide={props.wide}
          label={gt({ context: "system resource metric" })`CPU`}
          currentPercent={props.currentCpuPercent}
          buckets={props.cpuBuckets}
          detail={cpuDetail}
        />
        <ResourceBarRow
          wide={props.wide}
          label={gt({ context: "system resource metric" })`Memory`}
          currentPercent={props.currentMemoryUsedPercent}
          buckets={props.memoryBuckets}
          detail={memoryDetail}
        />
        <ResourceBarRow
          wide={props.wide}
          label={gt({ context: "system resource metric" })`Disk`}
          currentPercent={props.currentDiskUsedPercent}
          buckets={props.diskBuckets}
          detail={diskDetail}
        />
      </View>
      <TimeAxisFooter wide={props.wide} windowKey={props.windowKey} />
    </View>
  );
}

function ResourceBarRow(props: {
  readonly wide: boolean;
  readonly label: string;
  readonly currentPercent: number | null;
  readonly buckets: readonly (number | null)[];
  readonly detail: string;
}) {
  const gt = useGT();
  const clamped =
    props.currentPercent === null ? null : Math.max(0, Math.min(100, props.currentPercent));
  const displayPercent = clamped === null ? "-" : `${Math.round(clamped)}%`;
  const accessiblePercent = clamped === null ? gt`Unavailable` : `${Math.round(clamped)}%`;
  const accessibilityLabel = `${props.label} ${accessiblePercent}, ${props.detail}`;

  if (props.wide) {
    return (
      <View
        accessible
        accessibilityLabel={accessibilityLabel}
        className="flex-row items-center gap-3"
      >
        <View className="w-40 shrink-0 flex-row items-center gap-2">
          <Text
            className="min-w-14 flex-1 text-sm font-t3-medium text-foreground"
            numberOfLines={1}
          >
            {props.label}
          </Text>
          <MiniUtilizationBar percent={clamped} />
          <Text className="w-9 shrink-0 text-right text-sm font-t3-semibold tabular-nums text-foreground">
            {displayPercent}
          </Text>
        </View>
        <View className="min-w-0 flex-1">
          <HistoricalTimelineBar buckets={props.buckets} />
        </View>
        <Text
          className="w-36 shrink-0 text-right text-xs tabular-nums text-foreground-muted"
          numberOfLines={1}
        >
          {props.detail}
        </Text>
      </View>
    );
  }

  return (
    <View accessible accessibilityLabel={accessibilityLabel} className="gap-1.5">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-row items-center gap-2">
          <Text className="min-w-14 text-sm font-t3-medium text-foreground" numberOfLines={1}>
            {props.label}
          </Text>
          <MiniUtilizationBar percent={clamped} />
          <Text className="min-w-9 text-right text-sm font-t3-semibold tabular-nums text-foreground">
            {displayPercent}
          </Text>
        </View>
        <Text
          className="shrink text-right text-xs tabular-nums text-foreground-muted"
          numberOfLines={1}
        >
          {props.detail}
        </Text>
      </View>
      <HistoricalTimelineBar buckets={props.buckets} />
    </View>
  );
}

function MiniUtilizationBar(props: { readonly percent: number | null }) {
  const fill = props.percent === null ? 0 : Math.max(0, Math.min(100, props.percent)) / 100;
  const fillColor = utilizationBarColor(props.percent);

  return (
    <View className="h-1.5 w-11 shrink-0 flex-row overflow-hidden rounded-full bg-subtle">
      {fill > 0 ? (
        <View
          className="h-full rounded-full"
          style={{ flex: fill, minWidth: 3, backgroundColor: fillColor }}
        />
      ) : null}
      <View style={{ flex: Math.max(0, 1 - fill) }} />
    </View>
  );
}

function HistoricalTimelineBar(props: { readonly buckets: readonly (number | null)[] }) {
  return (
    <View className="h-4 w-full flex-row items-stretch gap-[2px]">
      {BUCKET_SLOTS.map((slot) => {
        const value = props.buckets[slot] ?? null;
        return (
          <View
            key={slot}
            className={cn("flex-1 rounded-[2px]", value === null && "bg-subtle opacity-60")}
            style={value === null ? undefined : { backgroundColor: utilizationBarColor(value) }}
          />
        );
      })}
    </View>
  );
}

function TimeAxisFooter(props: {
  readonly wide: boolean;
  readonly windowKey: SystemUsageWindowKey;
}) {
  const gt = useGT();
  const m = useMessages();
  const startLabel = m(WINDOW_META[props.windowKey].agoLabel);
  const endLabel = gt({ context: "time axis end label on system usage chart" })`Now`;

  if (props.wide) {
    return (
      <View className="flex-row items-center gap-3">
        <View className="w-40 shrink-0" />
        <View className="min-w-0 flex-1 flex-row items-center justify-between">
          <Text className="text-3xs tabular-nums text-foreground-tertiary">{startLabel}</Text>
          <Text className="text-3xs tabular-nums text-foreground-tertiary">{endLabel}</Text>
        </View>
        <View className="w-36 shrink-0" />
      </View>
    );
  }

  return (
    <View className="flex-row items-center justify-between">
      <Text className="text-3xs tabular-nums text-foreground-tertiary">{startLabel}</Text>
      <Text className="text-3xs tabular-nums text-foreground-tertiary">{endLabel}</Text>
    </View>
  );
}

function CardBarsSkeleton(props: { readonly wide: boolean }) {
  return (
    <View className="gap-2.5">
      <View className="gap-3">
        {[0, 1, 2].map((index) =>
          props.wide ? (
            <View key={index} className="flex-row items-center gap-3">
              <View className="h-4 w-40 shrink-0 rounded-full bg-subtle" />
              <View className="h-4 min-w-0 flex-1 flex-row items-stretch gap-[2px]">
                {BUCKET_SLOTS.map((slot) => (
                  <View key={slot} className="flex-1 rounded-[2px] bg-subtle opacity-60" />
                ))}
              </View>
              <View className="h-3.5 w-36 shrink-0 rounded-full bg-subtle" />
            </View>
          ) : (
            <View key={index} className="gap-1.5">
              <View className="flex-row items-center justify-between">
                <View className="h-4 w-36 rounded-full bg-subtle" />
                <View className="h-3.5 w-24 rounded-full bg-subtle" />
              </View>
              <View className="h-4 w-full flex-row items-stretch gap-[2px]">
                {BUCKET_SLOTS.map((slot) => (
                  <View key={slot} className="flex-1 rounded-[2px] bg-subtle opacity-60" />
                ))}
              </View>
            </View>
          ),
        )}
      </View>
      <View className={props.wide ? "flex-row items-center gap-3" : undefined}>
        {props.wide ? <View className="w-40 shrink-0" /> : null}
        <View className="min-w-0 flex-1 flex-row items-center justify-between">
          <View className="h-3 w-12 rounded-full bg-subtle opacity-60" />
          <View className="h-3 w-8 rounded-full bg-subtle opacity-60" />
        </View>
        {props.wide ? <View className="w-36 shrink-0" /> : null}
      </View>
    </View>
  );
}

function connectionPhaseLabel(
  phase: SystemUsageEnvironment["connection"]["phase"],
  gt: ReturnType<typeof useGT>,
): string {
  if (phase === "reconnecting" || phase === "connecting") {
    return gt({ context: "environment connection status" })`Connecting…`;
  }
  return gt({ context: "environment connection status" })`Offline`;
}
