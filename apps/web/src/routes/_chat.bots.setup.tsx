// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { createFileRoute } from "@tanstack/react-router";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";

function BotsSetupPage() {
  return (
    <JeonGuBotRouteShell
      parentLink
      title="Setup Architect"
      description="Guided bot team setup mounts here."
    />
  );
}

export const Route = createFileRoute("/_chat/bots/setup")({ component: BotsSetupPage });
