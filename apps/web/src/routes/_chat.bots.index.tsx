// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { Link, createFileRoute } from "@tanstack/react-router";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";
import { Button } from "../components/ui/button";

function BotsIndexPage() {
  return (
    <JeonGuBotRouteShell
      title="All Bot Workspaces"
      action={
        <Button className="ms-auto" render={<Link to="/bots/setup" />} size="sm" variant="outline">
          Setup Architect
        </Button>
      }
      description="Select a project tile from the scope rail to open its bot workspace, or set up a new team."
    />
  );
}

export const Route = createFileRoute("/_chat/bots/")({ component: BotsIndexPage });
