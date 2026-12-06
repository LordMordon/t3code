import { createFileRoute } from "@tanstack/react-router";

import { SystemUsagePage } from "../components/system/SystemUsagePage";

export const Route = createFileRoute("/_chat/system")({
  component: SystemUsagePage,
});
