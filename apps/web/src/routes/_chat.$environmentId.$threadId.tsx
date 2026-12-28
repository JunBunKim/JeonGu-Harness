import { createFileRoute } from "@tanstack/react-router";

import {
  carryProjectScope,
  validateThreadScopeSearch,
} from "../components/jeongu/jeonguScopeRail.logic";

// _chat owns ChatView; omitting component avoids fetching an empty code-split chunk on entry.
export const Route = createFileRoute("/_chat/$environmentId/$threadId")({
  validateSearch: validateThreadScopeSearch,
  search: { middlewares: [carryProjectScope] },
});
