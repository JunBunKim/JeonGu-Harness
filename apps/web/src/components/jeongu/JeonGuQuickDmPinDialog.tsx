// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 defers gt-react translations until post-release
import type { ProjectLabel } from "@t3tools/client-runtime/state/project-grouping";
import { awaitAtomResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotQuickDmPin } from "@t3tools/contracts/settings";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { isBotProfileProblem, parseBotProfile, sortTeam } from "../team/team.logic";
import type { TeamPlace } from "../team/useProjectTeams";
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
import { projectTileMonogram, scopeAccent } from "./jeonguScopeRail.logic";

type Workspace = TeamPlace & { key: string; project: string; label: string };

function readProfile({ environmentId, cwd }: TeamPlace, folder: string) {
  const relativePath = `${folder}/profile.json`;
  const query = projectEnvironment.readFile({
    environmentId,
    input: { cwd, relativePath, allowMissing: true },
  });
  return awaitAtomResult(appAtomRegistry, query, { refresh: true }).pipe(
    Effect.map((file) => {
      if (file.exists === false || file.truncated) return null;
      const profile = parseBotProfile(file.contents, relativePath);
      return isBotProfileProblem(profile) ? null : profile;
    }),
    Effect.orElseSucceed(() => null),
  );
}

const readTeam = Effect.fn("QuickDmPinDialog.readTeam")(function* (workspace: Workspace) {
  const { environmentId, cwd } = workspace;
  const query = projectEnvironment.listEntries({
    environmentId,
    input: { cwd, directoryPath: "team" },
  });
  const listing = yield* awaitAtomResult(appAtomRegistry, query, { refresh: true }).pipe(
    Effect.orElseSucceed(() => null),
  );
  const folders = listing?.entries.filter((e) => e.kind === "directory" && !e.ignored) ?? [];
  const profiles = yield* Effect.forEach(folders, (folder) => readProfile(workspace, folder.path), {
    concurrency: 2,
  });
  const bots = sortTeam(profiles.filter((bot) => bot !== null)).map(({ id, name, job }) => ({
    pin: { environmentId, workspaceRoot: cwd, botId: id },
    name,
    job,
  }));
  return { ...workspace, bots };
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
  return Atom.make(Effect.forEach([...workspaces.values()], readTeam, { concurrency: 4 })).pipe(
    Atom.setIdleTTL(0),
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
            Could not save. Try again.
          </p>
        )}
      </div>
      <Button
        size="xs"
        variant={pinned ? "default" : "outline"}
        aria-pressed={pinned}
        aria-label={`${pinned ? "Unpin" : "Pin"} ${name} · ${context}`}
        disabled={saving}
        onClick={toggle}
      >
        {pinned ? "★ Pinned" : "☆ Pin"}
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
  const { presentationById } = useEnvironments();
  const pins = useClientSettings((s) => s.botQuickDmPins);
  // Snapshot connected workspaces once per opening so sidebar updates never restart the scan.
  const [scan] = useState(() => teamScan(groups, labels, presentationById));
  const { data, error } = useEnvironmentQuery(scan);
  const teams = data?.filter((team) => team.bots.length > 0) ?? [];
  const discovered = teams.flatMap((team) => team.bots.map((bot) => bot.pin));
  const unavailable = pins.filter((pin) => !Home.isBotQuickDmPinned(discovered, pin));
  const envLabel = (id: EnvironmentId) => presentationById.get(id)?.entry.target.label ?? id;
  const loading = !data && !error;
  return (
    <DialogPopup>
      <DialogHeader>
        <DialogTitle>Edit Quick DMs</DialogTitle>
        <DialogDescription>
          Star bots to keep them in All Projects. Changes save automatically.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {loading && (
          <p role="status" className="text-sm text-muted-foreground">
            Scanning active project teams…
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {data && teams.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No configured bot teams found. Open Setup to create a team.
          </p>
        )}
        {teams.map((team) => (
          <section key={team.key} className="space-y-1.5">
            <h3 className="wrap-anywhere text-sm font-semibold">{team.project}</h3>
            <p className="wrap-anywhere text-xs text-muted-foreground">{team.label}</p>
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
              {loading ? "Pinned" : "Offline or unavailable"}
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
        <DialogClose render={<DialogAction size="sm" />}>Done</DialogClose>
      </DialogFooter>
    </DialogPopup>
  );
}
