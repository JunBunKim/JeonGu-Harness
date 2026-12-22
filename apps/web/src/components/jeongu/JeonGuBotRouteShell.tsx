// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 shell defers gt-react translations until post-release
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { isElectron } from "../../env";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

export function JeonGuBotRouteShell({
  title,
  parentLink,
  action,
  description,
}: {
  readonly title: string;
  readonly parentLink?: boolean;
  readonly action?: ReactNode;
  readonly description: ReactNode;
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        {parentLink ? (
          <Link to="/bots" className="text-sm text-muted-foreground hover:text-foreground">
            Bots /
          </Link>
        ) : null}
        <h1 className="truncate text-sm font-medium text-foreground">{title}</h1>
        {action}
      </WorkspacePageHeader>
      <p className="p-6 text-sm text-muted-foreground">{description}</p>
    </SidebarInset>
  );
}
