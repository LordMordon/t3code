import {
  advanceSystemUsageTracking,
  createSystemUsageAtoms,
  deriveSystemUsageView,
  refreshSystemUsage,
  type SystemUsageWindowKey,
} from "@t3tools/client-runtime/state/system-usage";
import { use, useState } from "react";

import { useAtomValueWhileVisible } from "../features/home/home-route-visibility";
import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

const systemUsageAtoms = createSystemUsageAtoms({
  server: serverEnvironment,
  presentations: environmentPresentations,
});

/** `load` false lists the hosts without the live 5s polling, as for a header-only tab. */
export function useSystemUsage(windowKey: SystemUsageWindowKey, load: boolean) {
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const rows = useAtomValueWhileVisible(
    load && tabActive ? systemUsageAtoms.liveAtom : systemUsageAtoms.passiveAtom,
    tabActive,
  );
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
        .map((environment) => environment.environmentId),
    });

  return { ...view, refresh };
}
