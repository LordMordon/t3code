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
import { msg, part, plural, type Msg } from "gt-i18n";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import { createListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useSystemUsage } from "../../state/systemUsage.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";

type Blocks = { block: { readonly node: ReactNode } };
const renderers: ListRenderers<Blocks> = { block: ({ item }) => item.data.node };
const BUCKET_SLOTS: readonly number[] = Array.from(
  { length: SYSTEM_USAGE_BUCKET_COUNT },
  (_, slot) => slot,
);

const WINDOW_META: Record<
  SystemUsageWindowKey,
  { readonly label: string | Msg; readonly agoLabel: string | Msg }
> = {
  "30m": {
    label: msg({ context: "short label for the past 30 minutes" })`30m`,
    agoLabel: msg({ context: "time axis start label for the past 30 minutes" })`30m ago`,
  },
  "6h": {
    label: msg({ context: "short label for the past 6 hours" })`6h`,
    agoLabel: msg({ context: "time axis start label for the past 6 hours" })`6h ago`,
  },
  "24h": {
    label: msg({ context: "short label for the past 24 hours" })`24h`,
    agoLabel: msg({ context: "time axis start label for the past 24 hours" })`24h ago`,
  },
};

function useIsFocused(): boolean {
  const navigation = useNavigation();
  return useSyncExternalStore(
    (onChange) => {
      const offFocus = navigation.addListener("focus", onChange);
      const offBlur = navigation.addListener("blur", onChange);
      return () => {
        offFocus();
        offBlur();
      };
    },
    () => navigation.isFocused(),
  );
}

export function SystemUsageScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "bottom");
  const isFocused = useIsFocused();
  const [windowKey, setWindowKey] = useState<SystemUsageWindowKey>("30m");
  const windowOptions = SYSTEM_USAGE_WINDOWS.map((value) => ({
    value,
    label: m(WINDOW_META[value].label),
  }));

  const { environments, aggregated, isPending, refresh } = useSystemUsage(windowKey, isFocused);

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

  const blocks: { key: string; node: ReactNode }[] = [];
  const add = (key: string, node: ReactNode) => blocks.push({ key, node });

  if (environments.length === 0) {
    add(
      "empty",
      <Text
        fontSize={16}
        color={theme.secondary}
        textAlign="center"
        numberOfLines={0}
        layout={{ paddingTop: 64, paddingBottom: 64 }}
      >
        {m(msg("Connect an environment to view system usage."))}
      </Text>,
    );
  } else {
    add(
      "window",
      <View layout={{ paddingBottom: 14 }}>
        <SegmentedControl
          options={windowOptions}
          selected={windowKey}
          onSelect={setWindowKey}
          compact
        />
      </View>,
    );

    add(
      "all-hosts",
      <View layout={{ paddingBottom: 14 }}>
        <AllHostsCard aggregated={aggregated} isPending={isPending} windowKey={windowKey} />
      </View>,
    );

    add(
      "hosts-heading",
      <View layout={{ paddingBottom: 8, paddingLeft: 8 }}>
        <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
          {m(msg({ context: "section heading above host system usage cards" })`Hosts`)}
        </Text>
      </View>,
    );

    for (const environment of environments) {
      add(
        `host:${environment.environmentId}`,
        <View layout={{ paddingBottom: 12 }}>
          <HostUsageCard environment={environment} windowKey={windowKey} />
        </View>,
      );
    }
  }

  const [rows] = useState(() => createListDataSource<Blocks>());
  // The native List owns its rows outside React.
  useEffect(() => {
    rows.replaceData(
      blocks.map((block) => ({ type: "block", key: block.key, data: { node: block.node } })),
    );
  });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg({ context: "screen title, system resource usage" })`System`) }}
        {...(aggregated.connectedEnvironmentCount > 0
          ? {
              actions: {
                items: [
                  {
                    id: "refresh",
                    title: m(msg("Refresh system usage")),
                    systemImage: "arrow.clockwise",
                  },
                ],
                onSelect: (id) => {
                  if (id === "refresh") handleRefresh();
                },
              },
            }
          : {})}
      />
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={220}
        showsVerticalScrollIndicator={false}
        contentPadding={{
          left: insets.left + 20,
          right: insets.right + 20,
          top: 8,
          bottom: Platform.OS === "android" ? insets.bottom + 88 : 18,
        }}
        layout={{ flex: 1 }}
        {...(aggregated.connectedEnvironmentCount > 0
          ? {
              refreshControl: {
                refreshing,
                onRefresh: handleRefresh,
              },
            }
          : {})}
      />
    </View>
  );
}

function AllHostsCard(props: {
  readonly aggregated: AggregatedSystemUsage;
  readonly isPending: boolean;
  readonly windowKey: SystemUsageWindowKey;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { aggregated, isPending, windowKey } = props;

  const connectedSummary =
    aggregated.connectedEnvironmentCount === aggregated.totalEnvironmentCount
      ? m(msg`${{ count: aggregated.connectedEnvironmentCount }} connected`)
      : m(
          msg`${{ connected: aggregated.connectedEnvironmentCount }} of ${{ total: aggregated.totalEnvironmentCount }} connected`,
        );

  return (
    <View
      layout={{ gap: 14, padding: 16 }}
      style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
          {m(msg("All hosts"))}
        </Text>
        <Text fontSize={12} color={theme.secondary}>
          {connectedSummary}
        </Text>
      </View>

      {aggregated.connectedEnvironmentCount === 0 ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg("Live CPU, memory, and disk telemetry appears once connected."))}
        </Text>
      ) : isPending ? (
        <CardBarsSkeleton />
      ) : aggregated.reportingEnvironmentCount === 0 ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg("Could not read system resources."))}
        </Text>
      ) : (
        <MetricBars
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
  readonly windowKey: SystemUsageWindowKey;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environment, windowKey } = props;

  return (
    <View
      layout={{ gap: 14, padding: 16 }}
      style={{
        background: theme.groupedCard,
        cornerRadius: 24,
        cornerCurve: "continuous",
        ...(environment.isConnected ? {} : { opacity: 0.7 }),
      }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            layout={{ width: 8, height: 8 }}
            style={{
              background: environment.isConnected ? theme.online : theme.tertiary,
              cornerRadius: 4,
            }}
          />
          <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {environment.label}
          </Text>
        </View>
        {!environment.isConnected ? (
          <Text fontSize={12} color={theme.secondary}>
            {connectionPhaseLabel(environment.connection.phase, m)}
          </Text>
        ) : environment.isPrimary ? (
          <View
            layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 2, paddingBottom: 2 }}
            style={{ background: theme.subtle, cornerRadius: 999 }}
          >
            <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
              {m(msg({ context: "badge on the primary host card" })`Current`)}
            </Text>
          </View>
        ) : null}
      </View>

      {!environment.isConnected ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {environment.connection.phase === "connecting" ||
          environment.connection.phase === "reconnecting"
            ? m(msg("Connecting to host…"))
            : m(msg("Host is offline."))}
        </Text>
      ) : environment.isPending ? (
        <CardBarsSkeleton />
      ) : environment.metrics !== null ? (
        <HostMetricBars metrics={environment.metrics} windowKey={windowKey} />
      ) : (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg("Could not read system resources."))}
        </Text>
      )}
    </View>
  );
}

function HostMetricBars(props: {
  readonly metrics: DerivedHostMetrics;
  readonly windowKey: SystemUsageWindowKey;
}) {
  const { metrics, windowKey } = props;
  return (
    <MetricBars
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
  const m = useMessages();

  const cpuDetail =
    props.cpuCount > 0
      ? m(
          msg`${plural(
            { count: props.cpuCount },
            {
              one: part`${{ count: props.cpuCount }} core`,
              other: part`${{ count: props.cpuCount }} cores`,
            },
          )}`,
        )
      : m(msg("Unavailable"));

  const memoryDetail =
    props.memoryTotalBytes > 0
      ? `${formatBytes(props.memoryUsedBytes)} / ${formatBytes(props.memoryTotalBytes)}`
      : m(msg("Unavailable"));

  const diskDetail =
    props.diskTotalBytes !== null && props.diskUsedBytes !== null && props.diskTotalBytes > 0
      ? `${formatBytes(props.diskUsedBytes)} / ${formatBytes(props.diskTotalBytes)}`
      : m(msg("Unavailable"));

  return (
    <View layout={{ gap: 10 }}>
      <View layout={{ gap: 12 }}>
        <ResourceBarRow
          label={m(msg({ context: "system resource metric" })`CPU`)}
          currentPercent={props.currentCpuPercent}
          buckets={props.cpuBuckets}
          detail={cpuDetail}
        />
        <ResourceBarRow
          label={m(msg({ context: "system resource metric" })`Memory`)}
          currentPercent={props.currentMemoryUsedPercent}
          buckets={props.memoryBuckets}
          detail={memoryDetail}
        />
        <ResourceBarRow
          label={m(msg({ context: "system resource metric" })`Disk`)}
          currentPercent={props.currentDiskUsedPercent}
          buckets={props.diskBuckets}
          detail={diskDetail}
        />
      </View>
      <TimeAxisFooter windowKey={props.windowKey} />
    </View>
  );
}

function ResourceBarRow(props: {
  readonly label: string;
  readonly currentPercent: number | null;
  readonly buckets: readonly (number | null)[];
  readonly detail: string;
}) {
  const theme = useTheme();
  const clamped =
    props.currentPercent === null ? null : Math.max(0, Math.min(100, props.currentPercent));
  const displayPercent = clamped === null ? "-" : `${Math.round(clamped)}%`;

  return (
    <View layout={{ gap: 6 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ minWidth: 56 }}
          >
            {props.label}
          </Text>
          <MiniUtilizationBar percent={clamped} />
          <Text
            fontSize={14}
            fontWeight="semibold"
            color={theme.foreground}
            textAlign="end"
            layout={{ minWidth: 36 }}
          >
            {displayPercent}
          </Text>
        </View>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flexShrink: 1 }}>
          {props.detail}
        </Text>
      </View>
      <HistoricalTimelineBar buckets={props.buckets} />
    </View>
  );
}

function MiniUtilizationBar(props: { readonly percent: number | null }) {
  const theme = useTheme();
  const fill = props.percent === null ? 0 : Math.max(0, Math.min(100, props.percent)) / 100;
  const fillColor = utilizationBarColor(props.percent);

  return (
    <View
      layout={{ flexDirection: "row", width: 44, height: 6, overflow: "hidden" }}
      style={{ background: theme.subtle, cornerRadius: 3 }}
    >
      {fill > 0 ? (
        <View
          layout={{ flex: fill, minWidth: 3, height: 6 }}
          style={{ background: fillColor, cornerRadius: 3 }}
        />
      ) : null}
      <View layout={{ flex: Math.max(0, 1 - fill) }} />
    </View>
  );
}

function HistoricalTimelineBar(props: { readonly buckets: readonly (number | null)[] }) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "stretch", gap: 2, height: 16 }}>
      {BUCKET_SLOTS.map((slot) => {
        const value = props.buckets[slot] ?? null;
        return (
          <View
            key={slot}
            layout={{ flex: 1, height: 16 }}
            style={
              value === null
                ? { background: theme.subtle, cornerRadius: 2, opacity: 0.6 }
                : { background: utilizationBarColor(value), cornerRadius: 2 }
            }
          />
        );
      })}
    </View>
  );
}

function TimeAxisFooter(props: { readonly windowKey: SystemUsageWindowKey }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      <Text fontSize={11} color={theme.tertiary}>
        {m(WINDOW_META[props.windowKey].agoLabel)}
      </Text>
      <Text fontSize={11} color={theme.tertiary}>
        {m(msg({ context: "time axis end label on system usage chart" })`Now`)}
      </Text>
    </View>
  );
}

function CardBarsSkeleton() {
  const theme = useTheme();
  return (
    <View layout={{ gap: 10 }}>
      <View layout={{ gap: 12 }}>
        {[0, 1, 2].map((index) => (
          <View key={index} layout={{ gap: 6 }}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <View
                layout={{ width: 144, height: 16 }}
                style={{ background: theme.subtle, cornerRadius: 8 }}
              />
              <View
                layout={{ width: 96, height: 14 }}
                style={{ background: theme.subtle, cornerRadius: 7 }}
              />
            </View>
            <View layout={{ flexDirection: "row", alignItems: "stretch", gap: 2, height: 16 }}>
              {BUCKET_SLOTS.map((slot) => (
                <View
                  key={slot}
                  layout={{ flex: 1, height: 16 }}
                  style={{ background: theme.subtle, cornerRadius: 2, opacity: 0.6 }}
                />
              ))}
            </View>
          </View>
        ))}
      </View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <View
          layout={{ width: 48, height: 12 }}
          style={{ background: theme.subtle, cornerRadius: 6, opacity: 0.6 }}
        />
        <View
          layout={{ width: 32, height: 12 }}
          style={{ background: theme.subtle, cornerRadius: 6, opacity: 0.6 }}
        />
      </View>
    </View>
  );
}

function connectionPhaseLabel(
  phase: SystemUsageEnvironment["connection"]["phase"],
  resolve: MessageResolver,
): string {
  if (phase === "reconnecting" || phase === "connecting") {
    return resolve(msg({ context: "environment connection status" })`Connecting…`);
  }
  return resolve(msg({ context: "environment connection status" })`Offline`);
}
