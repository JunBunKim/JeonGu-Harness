import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState, type ComponentProps } from "react";
import { isElectron } from "../../env";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment as server } from "../../state/server";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { checkoutName } from "./jeonguBotsHome.logic";
import { BotTeamStatus } from "./JeonGuBotTeamStatus";
import { EMPTY_LAUNCH, RecentConsultations, SetupPrompt } from "./JeonGuSetupLaunchpad";
import { SetupBotsDrawer, SetupScanWarnings } from "./JeonGuSetupScanCard";
import { checkoutKey, resolveSpecialistCheckout } from "./jeonguSpecialistView.logic";
import { useBotLifecycle } from "./useBotLifecycle";
import { useBotProjects } from "./useBotProjects";
import { useBotComputers } from "./useBotsEnabled";

type Target = { projectKey: string; member: SidebarProjectGroupMember };

function Workspace({ target, empty }: { target: Target | undefined; empty: string }) {
  // Kept here, so what was typed outlives a computer that drops off for a moment.
  const [draft, setDraft] = useState(EMPTY_LAUNCH);
  return target ? (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <Launchpad target={target} draft={draft} onDraft={setDraft} />
    </div>
  ) : (
    <p className="p-4 text-xs text-muted-foreground">{empty}</p>
  );
}

function Launchpad({
  target: { member, projectKey },
  ...prompt
}: { target: Target } & Pick<ComponentProps<typeof SetupPrompt>, "draft" | "onDraft">) {
  const { environmentId, id: projectId, workspaceRoot } = member;
  const place = { environmentId, projectId, projectKey };
  const team = useEnvironmentQuery(server.botTeam({ environmentId, input: { projectId } }));
  const scan = useEnvironmentQuery(
    server.workflowSetupScan({ environmentId, input: { projectId } }),
  );
  const onChanged = () => {
    scan.refresh();
    team.refresh();
  };
  const lifecycle = useBotLifecycle({ environmentId, projectId, onChanged });
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 py-4">
      <BotTeamStatus team={team} />
      {scan.data && <SetupScanWarnings data={scan.data} />}
      <SetupPrompt {...place} {...prompt} status={team.data?.verification.status ?? "none"} />
      <RecentConsultations {...place} />
      {scan.data ? (
        <SetupBotsDrawer
          data={scan.data}
          lifecycle={lifecycle}
          projectKey={projectKey}
          place={{ env: environmentId, root: workspaceRoot }}
        />
      ) : scan.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
          <span>{scan.error}</span>
          <Button size="xs" variant="outline" onClick={scan.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Reading the project (read-only)…</T>
        </p>
      )}
    </div>
  );
}

export function JeonGuSetupArchitectView(p: {
  readonly initialProjectKey?: string | undefined;
  readonly initialEnv?: string | undefined;
  readonly initialRoot?: string | undefined;
}) {
  const gt = useGT();
  const sidebar = useSidebar();
  const { groups, labels } = useBotProjects();
  const loading = useBotComputers().projects === "loading";
  const targets = groups
    .filter((g) => !g.archived && !g.isScratch)
    .flatMap((g) =>
      g.memberProjects
        .filter((m) => m.archivedAt == null && !m.isScratch)
        .map((member) => ({
          member,
          projectKey: g.projectKey,
          key: checkoutKey(member),
          label: `${g.displayName} · ${checkoutName(
            labels.get(g.projectKey),
            member.environmentId,
            member.workspaceRoot,
            member.environmentId,
          )} · ${member.workspaceRoot}`,
        })),
    );
  const { initialEnv, initialRoot, initialProjectKey: project } = p;
  const base = JSON.stringify([project, initialEnv, initialRoot]);
  const [picked, setPicked] = useState({ base, env: initialEnv, root: initialRoot });
  if (picked.base !== base) setPicked({ base, env: initialEnv, root: initialRoot });
  const { env, root } = picked;
  const pool =
    project && !(env && root) ? targets.filter((t) => t.projectKey === project) : targets;
  const { status, member } = resolveSpecialistCheckout(
    pool.map((t) => t.member),
    env,
    root,
  );
  const target = pool.find((t) => t.member === member);
  // The draft stays with its checkout while that computer is away or waiting to be chosen.
  const key = env && root ? checkoutKey({ environmentId: env, workspaceRoot: root }) : target?.key;
  const [draftKey, setDraftKey] = useState(key);
  if (key && key !== draftKey) setDraftKey(key);
  const choose = project ? gt`Choose a computer` : gt`Choose a workspace`;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader
        electron={isElectron}
        className="h-auto! max-h-none! flex-wrap gap-2 border-b py-1.5"
      >
        {!sidebar.open && !sidebar.isMobile && (
          <Button size="xs" variant="ghost" onClick={() => sidebar.setOpen(true)}>
            <ChevronRightIcon className="size-3.5" />
            <T context="button that opens the sidebar">Sidebar</T>
          </Button>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">
            <T>Bot setup</T>
          </h1>
          <p className="truncate text-xs text-muted-foreground">
            <T>Talk through the team you want. Nothing is saved until you accept it.</T>
          </p>
        </div>
        {targets.length > 0 && (
          <Select
            value={target?.key ?? ""}
            onValueChange={(v) => {
              const next = targets.find((t) => t.key === v)?.member;
              if (next) setPicked({ base, env: next.environmentId, root: next.workspaceRoot });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto max-w-full min-w-0 max-sm:order-last sm:max-w-1/2"
              aria-label={gt({ context: "picker for a project folder on a computer" })`Workspace`}
            >
              <SelectValue>
                <span className="block whitespace-normal wrap-anywhere">
                  {target?.label ?? (status === "choose" ? choose : gt`Workspace unavailable`)}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {(status === "choose" ? pool : targets).map((t) => (
                <SelectItem key={t.key} value={t.key}>
                  <span className="block max-w-[80vw] wrap-anywhere">{t.label}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <Button size="xs" variant="ghost" render={<Link to="/bots" />}>
          <T context="link to the overview of every Bot">All Bots</T>
        </Button>
      </WorkspacePageHeader>
      {draftKey || project || targets.length > 0 ? (
        <Workspace
          key={draftKey}
          target={target}
          empty={
            status === "choose"
              ? project
                ? gt`Choose a computer to set up its Bot team.`
                : gt`Choose a workspace to set up its Bot team.`
              : loading
                ? gt`Loading your projects…`
                : gt`The selected workspace is disconnected or unavailable.`
          }
        />
      ) : (
        <p className="p-4 text-xs text-muted-foreground">
          {loading
            ? gt`Loading your projects…`
            : gt`Add or connect a project workspace first to set up a Bot team.`}
        </p>
      )}
    </SidebarInset>
  );
}
