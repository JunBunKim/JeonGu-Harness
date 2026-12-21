import { createFileRoute } from "@tanstack/react-router";

import { JeonGuSetupArchitectView } from "../components/jeongu/JeonGuSetupArchitectView";
import { parseScopeSearchParam as opt } from "../components/jeongu/jeonguScopeRail.logic";

function BotsSetupPage() {
  const s = Route.useSearch();
  return (
    <JeonGuSetupArchitectView
      initialProjectKey={s.project}
      initialEnv={s.env}
      initialRoot={s.root}
    />
  );
}

type BotsSetupSearch = Partial<Record<"project" | "env" | "root", string | undefined>>;

export const Route = createFileRoute("/_chat/bots/setup")({
  validateSearch: (s: Record<string, unknown>): BotsSetupSearch => ({
    project: opt(s.project),
    env: opt(s.env),
    root: opt(s.root),
  }),
  component: BotsSetupPage,
});
