import { useAtomValue } from "@effect/atom-react";
import {
  advanceSystemUsageTracking,
  createSystemUsageAtoms,
  deriveSystemUsageView,
  refreshSystemUsage,
  type SystemUsageWindowKey,
} from "@t3tools/client-runtime/state/system-usage";
import { useCallback, useMemo, useState } from "react";

import { environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";

const systemUsageAtoms = createSystemUsageAtoms({
  server: serverEnvironment,
  presentations: environmentPresentations,
});

/** `active` false lists the hosts without the live 5s polling, as for an unfocused screen. */
export function useSystemUsage(windowKey: SystemUsageWindowKey, active: boolean) {
  const rows = useAtomValue(active ? systemUsageAtoms.liveAtom : systemUsageAtoms.passiveAtom);
  const [tracking, setTracking] = useState(() => advanceSystemUsageTracking(null, rows));
  let currentTracking = tracking;
  if (tracking.source !== rows) {
    currentTracking = advanceSystemUsageTracking(tracking, rows);
    setTracking(currentTracking);
  }
  const view = useMemo(
    () => deriveSystemUsageView(currentTracking, windowKey),
    [currentTracking, windowKey],
  );

  const refresh = useCallback(
    () =>
      refreshSystemUsage({
        registry: appAtomRegistry,
        server: serverEnvironment,
        presentations: environmentPresentations,
        environmentIds: view.environments
          .filter((environment) => environment.isConnected)
          .map((environment) => environment.environmentId),
      }),
    [view],
  );

  return { ...view, refresh };
}
