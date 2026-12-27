import type { WorkflowScanWorkspaceForSetupResult } from "@t3tools/contracts/workflow";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { RotateCcwIcon, TriangleAlertIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { BotLifecycleButtons, BotLifecycleNotice } from "./JeonGuBotLifecycle";
import type { BotLifecycle } from "./useBotLifecycle";

const ROW =
  "flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-2.5 py-1.5 text-xs";
const MUTED = "mt-1 text-xs text-muted-foreground";
const LIST = "mt-1 flex flex-col gap-1.5";
const HEAD = "text-xs font-medium text-foreground";

type Scan = { readonly data: WorkflowScanWorkspaceForSetupResult };

/** What to know about the project before changing its team. */
export function SetupScanWarnings({ data }: Scan) {
  const gt = useGT();
  const groups = [
    [gt`Look at this first`, new Set(data.scanWarnings)],
    [gt`The project's decisions may put work on hold`, new Set(data.activeHolds)],
  ] as const;
  return groups.map(
    ([title, lines]) =>
      lines.size > 0 && (
        <Alert key={title} variant="warning" controlAlignment="first-line">
          <TriangleAlertIcon />
          <AlertTitle>{title}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4 wrap-anywhere">
              {[...lines].map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ),
  );
}

/** The project's Bots: pause, resume and retire the active ones, restore the retired ones. */
export function SetupBotsDrawer({
  data: { activeBots, retiredBots },
  lifecycle,
  projectKey,
  place,
}: Scan & {
  readonly lifecycle: BotLifecycle;
  readonly projectKey: string;
  readonly place: { readonly env: string; readonly root: string };
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-2 border-t pt-4 wrap-anywhere">
      <BotLifecycleNotice lifecycle={lifecycle} />
      <details>
        <summary className="cursor-pointer text-xs font-medium">
          {gt`Active Bots (${{ active: activeBots.length }}) · Retired Bots (${{ retired: retiredBots.length }})`}
        </summary>
        <div className="flex flex-col gap-3 pt-3">
          <section aria-label={gt`Active Bots`}>
            <h3 className={HEAD}>
              <T context="heading over the Bots on the team">Active</T>
            </h3>
            {activeBots.length === 0 ? (
              <p className={MUTED}>
                <T context="no active Bots">None yet.</T>
              </p>
            ) : (
              <ul className={LIST}>
                {activeBots.map((bot) => (
                  <li key={bot.id} className={ROW}>
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <Link
                        to="/bots/$projectKey"
                        params={{ projectKey }}
                        search={{ ...place, bot: bot.id }}
                        className="max-w-[60%] shrink-0 truncate font-medium hover:underline"
                      >
                        {bot.name}
                      </Link>
                      {bot.paused && (
                        <Badge variant="warning">
                          <T context="Bot status">Paused</T>
                        </Badge>
                      )}
                      <span className="truncate text-muted-foreground">{bot.job}</span>
                    </span>
                    <span className="flex flex-wrap gap-1.5">
                      <BotLifecycleButtons bot={bot} lifecycle={lifecycle} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label={gt`Retired Bots`}>
            <h3 className={HEAD}>
              <T context="heading over the Bots taken off the team">Retired</T>
            </h3>
            {retiredBots.length === 0 ? (
              <p className={MUTED}>
                <T context="no retired Bots">None.</T>
              </p>
            ) : (
              <ul className={LIST}>
                {retiredBots.map(({ archiveId, botId, name }) => (
                  <li key={archiveId} className={ROW}>
                    <span className="truncate">{name ?? botId}</span>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!lifecycle.canRestore}
                      aria-label={gt`Restore ${{ name: name ?? botId }}`}
                      onClick={() => void lifecycle.restore(archiveId, name ?? botId)}
                    >
                      <RotateCcwIcon />
                      <T context="brings a retired Bot back to the team">Restore</T>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </details>
    </div>
  );
}
