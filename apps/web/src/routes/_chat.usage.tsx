import { createFileRoute } from "@tanstack/react-router";

import { carryProjectScope } from "../components/jeongu/jeonguScopeRail.logic";
import { UsagePage } from "../components/usage/UsagePage";

export const Route = createFileRoute("/_chat/usage")({
  search: { middlewares: [carryProjectScope] },
  component: UsagePage,
});
