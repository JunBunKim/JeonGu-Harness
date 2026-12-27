import type { WorkflowInspectBotTeamResult } from "@t3tools/contracts/workflow";
import { T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";

import type { EnvironmentQueryView } from "../../state/query";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

/** Whether missions may start with this project's team, and what stands in the way. */
export function BotTeamStatus({
  team: { data, error, refresh },
  action,
}: {
  readonly team: EnvironmentQueryView<WorkflowInspectBotTeamResult>;
  readonly action?: ReactNode;
}) {
  const gt = useGT();
  if (error !== null)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
        <span>{error}</span>
        <Button size="xs" variant="outline" onClick={refresh}>
          <T>Retry</T>
        </Button>
      </div>
    );
  if (data === null)
    return (
      <p className="text-xs text-muted-foreground">
        <T>Checking the team…</T>
      </p>
    );
  const { verification: team, liveSettings } = data;
  const [variant, label, text] =
    team.status === "accepted"
      ? (["success", gt`Accepted`, gt`Missions can start with this team.`] as const)
      : team.status === "changed"
        ? ([
            "warning",
            gt`Changed since you accepted it`,
            gt`New missions wait until you review and accept the team again.`,
          ] as const)
        : liveSettings
          ? ([
              "warning",
              gt`Not accepted yet`,
              gt`This project has team settings, but nobody accepted them on this computer.`,
            ] as const)
          : (["outline", gt`No team yet`, gt`This project doesn't have a Bot team yet.`] as const);
  return (
    <section aria-label={gt`Team status`} className="flex flex-col gap-2 text-xs wrap-anywhere">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={variant}>{label}</Badge>
        <span className="min-w-0 text-muted-foreground">{text}</span>
        {action}
      </div>
      {team.status === "changed" && (
        <ul className="list-disc space-y-0.5 pl-4">
          {team.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
      {team.status === "accepted" && (
        <ul className="space-y-0.5 text-muted-foreground">
          {team.settings.makers.map((maker) => (
            <li key={maker.id}>
              <T>
                <span className="text-foreground">
                  <Var>{maker.name}</Var>
                </span>
                {" · "}
                <Var>{maker.job}</Var>
                {" · writes in "}
                <Var>{maker.writeRoots.join(", ")}</Var>
              </T>
            </li>
          ))}
          <li>
            {gt`Check: ${{ command: [team.settings.check.command, ...team.settings.check.args].join(" ") }}`}
          </li>
          <li>
            {team.settings.reviewer.enabled
              ? gt`Independent reviewer: on`
              : gt`Independent reviewer: off`}
          </li>
        </ul>
      )}
    </section>
  );
}
