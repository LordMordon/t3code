import { useAtomValue } from "@effect/atom-react";
import {
  advanceSystemUsageTracking,
  compareHostPressureLevel,
  createSystemUsageAtoms,
  deriveSystemUsageView,
  maxHostPressureLevel,
  refreshSystemUsage,
  type SystemUsageWindowKey,
} from "@t3tools/client-runtime/state/system-usage";
import type { HostPressureLevel } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentHostPressureAtom, environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

/** Worst host pressure level across currently connected environments. */
export const connectedWorstHostPressureAtom = Atom.make((get): HostPressureLevel => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const pressures = get(environmentHostPressureAtom);
  let worst: HostPressureLevel = "none";
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    const level = maxHostPressureLevel(pressures.get(environmentId));
    if (compareHostPressureLevel(level, worst) > 0) {
      worst = level;
    }
  }
  return worst;
}).pipe(Atom.withLabel("web-system-usage:worst-host-pressure"));

const systemUsageAtoms = createSystemUsageAtoms({
  server: serverEnvironment,
  presentations: environmentPresentations,
});

export function useSystemUsage(windowKey: SystemUsageWindowKey) {
  const rows = useAtomValue(systemUsageAtoms.liveAtom);
  const [tracking, setTracking] = useState(() => advanceSystemUsageTracking(null, rows));
  let currentTracking = tracking;
  if (tracking.source !== rows) {
    currentTracking = advanceSystemUsageTracking(tracking, rows);
    setTracking(currentTracking);
  }
  const view = deriveSystemUsageView(currentTracking, windowKey);

  const refresh = () =>
    refreshSystemUsage({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentIds: view.environments
        .filter((environment) => environment.isConnected)
        .map(({ environmentId }) => environmentId),
    });

  return { ...view, refresh };
}
