import {
  isBotProfileProblem,
  parseBotProfile,
  projectTileMonogram,
  sortTeam,
} from "@t3tools/client-runtime/bot-team";
import { listTeamFolders, type TeamPlace } from "@t3tools/client-runtime/state/bot-team";
import type { ProjectLabel } from "@t3tools/client-runtime/state/project-grouping";
import { awaitAtomResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotQuickDmPin } from "@t3tools/contracts/settings";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { LIVE_TEAM_FILES } from "../team/useProjectTeams";
import { Button } from "../ui/button";
import {
  DialogAction,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import * as Home from "./jeonguBotsHome.logic";
import { scopeAccent } from "./jeonguScopeRail.logic";
import { SpecialistErrRow } from "./JeonGuSpecialistReadOnlyThread";
import { useBotComputers } from "./useBotsEnabled";

type Workspace = TeamPlace & { key: string; project: string; label: string };
type Problem = { unreadable: string } | { failure: string };

/** The profile, its path when it cannot be read, or null when the folder is not a bot's. */
function readProfile({ environmentId, cwd }: TeamPlace, folder: string) {
  const relativePath = `${folder}/profile.json`;
  const query = projectEnvironment.readFile({
    environmentId,
    input: { cwd, relativePath, allowMissing: true },
  });
  return awaitAtomResult(appAtomRegistry, query, { refresh: true }).pipe(
    Effect.map((file) => {
      if (file.exists === false) return null;
      const profile = file.truncated ? null : parseBotProfile(file.contents, relativePath);
      return profile === null || isBotProfileProblem(profile) ? relativePath : profile;
    }),
    Effect.orElseSucceed(() => relativePath),
  );
}

const readTeam = Effect.fn("QuickDmPinDialog.readTeam")(function* (workspace: Workspace) {
  const { environmentId, cwd } = workspace;
  const folders = yield* listTeamFolders(LIVE_TEAM_FILES, workspace);
  const profiles = yield* Effect.forEach(folders, (folder) => readProfile(workspace, folder), {
    concurrency: 2,
  });
  const unreadable = profiles.filter((bot) => typeof bot === "string");
  const problem: Problem | null =
    unreadable.length > 0 ? { unreadable: unreadable.join(", ") } : null;
  const found = profiles.filter((bot) => bot !== null && typeof bot !== "string");
  const bots = sortTeam(found).map(({ id, name, job }) => ({
    pin: { environmentId, workspaceRoot: cwd, botId: id },
    name,
    job,
  }));
  return { ...workspace, bots, problem };
});

function teamScan(
  groups: readonly SidebarProjectSnapshot[],
  labels: ReadonlyMap<string, ProjectLabel>,
  environments: ReturnType<typeof useEnvironments>["presentationById"],
) {
  const workspaces = new Map<string, Workspace>();
  for (const group of groups) {
    if (group.archived || group.isScratch) continue;
    for (const member of group.memberProjects) {
      const { environmentId, workspaceRoot: cwd } = member;
      const env = environments.get(environmentId);
      if (member.archivedAt != null || member.isScratch || env?.connection.phase !== "connected")
        continue;
      const key = JSON.stringify([environmentId, normalizeProjectPathForComparison(cwd)]);
      const label = labels.get(group.projectKey);
      const name = Home.checkoutName(label, environmentId, cwd, env.entry.target.label);
      workspaces.set(key, {
        key,
        project: group.displayName,
        label: `${name} · ${cwd}`,
        environmentId,
        cwd,
      });
    }
  }
  // One read per project, so a project that failed is retried alone.
  const permits = Semaphore.makeUnsafe(4);
  const reads = [...workspaces.values()].map((workspace) => {
    const read = readTeam(workspace).pipe(
      Effect.catch(({ message }) =>
        Effect.succeed({ ...workspace, bots: [], problem: { failure: message } }),
      ),
    );
    return Atom.make(permits.withPermit(read)).pipe(Atom.setIdleTTL(0));
  });
  return Atom.make((get) =>
    reads.map((read) => ({ result: get(read), retry: () => appAtomRegistry.refresh(read) })),
  );
}

function PinRow({
  pin,
  name,
  detail,
  pinned,
  context,
}: {
  pin: BotQuickDmPin;
  name: string;
  detail: string;
  pinned: boolean;
  context: string;
}) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const toggle = async () => {
    setSaving(true);
    setFailed(false);
    await persistClientSettingsUpdate((s) => ({
      ...s,
      botQuickDmPins: Home.toggleBotQuickDmPin(s.botQuickDmPins, pin),
    })).catch(() => setFailed(true));
    setSaving(false);
  };
  return (
    <div className="flex items-center gap-2.5 rounded-lg bg-muted/60 px-2.5 py-2">
      <span
        aria-hidden
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-md text-xs font-bold",
          scopeAccent(pin.botId),
        )}
      >
        {projectTileMonogram(name)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="wrap-anywhere text-sm font-medium">{name}</div>
        <div className="wrap-anywhere text-xs text-muted-foreground">{detail}</div>
        {failed && (
          <p role="alert" className="text-xs text-destructive">
            <T>Could not save. Try again.</T>
          </p>
        )}
      </div>
      <Button
        size="xs"
        variant={pinned ? "default" : "outline"}
        aria-pressed={pinned}
        aria-label={
          pinned
            ? gt`Unpin ${{ name }} · ${{ place: context }}`
            : gt`Pin ${{ name }} · ${{ place: context }}`
        }
        disabled={saving}
        onClick={toggle}
      >
        {pinned ? gt`★ Pinned` : gt`☆ Pin`}
      </Button>
    </div>
  );
}

export function JeonGuQuickDmPinDialog({
  groups,
  labels,
}: {
  groups: readonly SidebarProjectSnapshot[];
  labels: ReadonlyMap<string, ProjectLabel>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { presentationById } = useEnvironments();
  const pins = useClientSettings((s) => s.botQuickDmPins);
  // Snapshot connected workspaces once per opening so sidebar updates never restart the scan.
  const [scan] = useState(() => teamScan(groups, labels, presentationById));
  const reads = useAtomValue(scan);
  const teams = reads.flatMap(({ result, retry }) =>
    result._tag === "Success" && (result.value.bots.length > 0 || result.value.problem)
      ? [{ ...result.value, retry }]
      : [],
  );
  const computers = useBotComputers();
  const discovered = teams.flatMap((team) => team.bots.map((bot) => bot.pin));
  const unavailable = pins.filter((pin) => !Home.isBotQuickDmPinned(discovered, pin));
  const envLabel = (id: EnvironmentId) => presentationById.get(id)?.entry.target.label ?? id;
  const loading = reads.some(({ result }) => result._tag === "Initial");
  return (
    <DialogPopup>
      <DialogHeader>
        <DialogTitle>
          <T>Edit Quick DMs</T>
        </DialogTitle>
        <DialogDescription>
          <T>Star bots to keep them in All Projects. Changes save automatically.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {loading && (
          <p role="status" className="text-sm text-muted-foreground">
            <T>Scanning active project teams…</T>
          </p>
        )}
        {!loading && teams.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {reads.length > 0
              ? gt`No bot teams found on the connected computers. Open Setup to create a team.`
              : (Home.computersNotice(computers, m) ??
                (computers.projects === "loading"
                  ? gt`Loading your projects…`
                  : gt`No projects were open when this list was made. Close it and open it again.`))}
          </p>
        )}
        {teams.map((team) => (
          <section key={team.key} className="space-y-1.5">
            <h3 className="wrap-anywhere text-sm font-semibold">{team.project}</h3>
            <p className="wrap-anywhere text-xs text-muted-foreground">{team.label}</p>
            {team.problem && (
              <SpecialistErrRow
                msg={
                  "unreadable" in team.problem
                    ? gt`Profile unreadable: ${{ files: team.problem.unreadable }}`
                    : gt`Could not read this project’s bot team. ${{ reason: team.problem.failure }}`
                }
                onRetry={team.retry}
                cls="wrap-anywhere"
              />
            )}
            {team.bots.map(({ pin, name, job }) => (
              <PinRow
                key={pin.botId}
                pin={pin}
                name={name}
                detail={job}
                pinned={Home.isBotQuickDmPinned(pins, pin)}
                context={`${team.project} · ${team.label}`}
              />
            ))}
          </section>
        ))}
        {unavailable.length > 0 && (
          <section className="space-y-1.5">
            <h3 className="text-sm font-semibold">
              {loading
                ? gt({ context: "heading over pinned Quick DM Bots" })`Pinned`
                : gt`Offline or unavailable`}
            </h3>
            {Home.describePins(unavailable, groups, labels, envLabel).map(({ pin, detail }) => (
              <PinRow
                key={JSON.stringify([pin.environmentId, pin.workspaceRoot, pin.botId])}
                pin={pin}
                name={pin.botId}
                detail={detail}
                context={detail}
                pinned
              />
            ))}
          </section>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<DialogAction size="sm" />}>
          <T context="closes the dialog">Done</T>
        </DialogClose>
      </DialogFooter>
    </DialogPopup>
  );
}
