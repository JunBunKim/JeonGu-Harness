import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArchiveIcon, PauseIcon, PlayIcon } from "lucide-react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import type { BotLifecycle } from "./useBotLifecycle";

/** Pause or Resume, and Retire. The coordinator has neither: a team can't run without it. */
export function BotLifecycleButtons({
  bot: { id, name, paused = false },
  lifecycle,
}: {
  readonly bot: { readonly id: string; readonly name: string; readonly paused?: boolean };
  readonly lifecycle: BotLifecycle;
}) {
  const gt = useGT();
  if (id === "coordinator") return null;
  return (
    <>
      <Button
        size="xs"
        variant={paused ? "default" : "outline"}
        disabled={!lifecycle.canPause}
        aria-label={paused ? gt`Resume ${{ name }}` : gt`Pause ${{ name }}`}
        onClick={() => void lifecycle.setPaused(id, !paused)}
      >
        {paused ? <PlayIcon /> : <PauseIcon />}
        {paused
          ? gt({ context: "bot lifecycle action, resumes a paused bot" })`Resume`
          : gt({ context: "bot lifecycle action, pauses a bot" })`Pause`}
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={!lifecycle.canRetire}
        aria-label={gt`Retire ${{ name }}`}
        onClick={() => void lifecycle.retire(id, name)}
      >
        <ArchiveIcon />
        <T context="bot lifecycle action, retires a bot from the team">Retire</T>
      </Button>
    </>
  );
}

/** How the last change went, or why none can be made. */
export function BotLifecycleNotice({ lifecycle }: { readonly lifecycle: BotLifecycle }) {
  const { error, note, offReason } = lifecycle;
  if (error !== null)
    return (
      <p role="alert" className="text-xs text-destructive wrap-anywhere">
        {error}
      </p>
    );
  const text = note ?? offReason;
  return text === null ? null : (
    <p role="status" className="text-xs text-muted-foreground wrap-anywhere">
      {text}
    </p>
  );
}

/** The way from a Bot to the thread its `team/<bot>/thread.json` names. */
export function BotThreadLink(p: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectKey?: string | undefined;
}) {
  const params = buildThreadRouteParams(scopeThreadRef(p.environmentId, p.threadId));
  const search = p.projectKey === undefined ? {} : { scope: p.projectKey };
  return (
    <Button
      size="xs"
      variant="outline"
      render={<Link to="/$environmentId/$threadId" params={params} search={search} />}
    >
      <T>Open thread</T>
    </Button>
  );
}
