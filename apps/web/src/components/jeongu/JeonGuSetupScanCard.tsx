// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 Setup Architect defers gt-react translations until post-release
import type { WorkflowScanWorkspaceForSetupResult } from "@t3tools/contracts";
import { ArchiveIcon, RotateCcwIcon } from "lucide-react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

const ROW = "flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs";
const MUTED = "mt-1 text-xs text-muted-foreground";
const LIST = "mt-1 flex flex-col gap-1.5";
const HEAD = "text-xs font-medium text-foreground";

export function JeonGuSetupScanCard(p: {
  readonly data: WorkflowScanWorkspaceForSetupResult;
  readonly canRetire: boolean;
  readonly canRestore: boolean;
  readonly busy: string | null;
  readonly onRetire: (botId: string) => void;
  readonly onRestore: (archiveId: string, botId: string, restoreWorkflow: boolean) => void;
}) {
  const { data } = p;
  const gitNote = !data.isGitRepo
    ? "Non-Git workspace: no .gitignore changes."
    : data.missingGitignoreEntries.length > 0
      ? `.gitignore will append: ${data.missingGitignoreEntries.join(", ")} (drafts/ is never ignored)`
      : ".gitignore already covers .jeongu bot runtime paths.";
  const [holds, warns] = [[...new Set(data.activeHolds)], [...new Set(data.scanWarnings)]];
  const noRetire = !p.canRetire || p.busy !== null;
  const noRestore = !p.canRestore || p.busy !== null;
  return (
    <section className="flex flex-col gap-2 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          1. Read-Only Workspace Scan
        </h2>
        <div className="flex flex-wrap gap-1.5">
          <Badge variant="outline">{data.isGitRepo ? "Git repo" : "Non-Git folder"}</Badge>
          <Badge variant="outline">
            {data.hasDecisionsMd ? "decisions.md found" : "No decisions.md"}
          </Badge>
          <Badge variant="outline">{data.workflowFileName}</Badge>
        </div>
      </div>
      {holds.length > 0 && (
        <div className="rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs">
          <div className={HEAD}>Candidate hold/pause notes (verify before changing):</div>
          <ul className="mt-1 list-disc pl-4 text-muted-foreground">
            {holds.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        </div>
      )}
      {warns.length > 0 && (
        <ul role="alert" className="list-disc pl-4 text-xs text-destructive">
          {warns.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {data.decisionsExcerpt && (
        <pre className="max-h-28 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-2.5 font-mono text-2xs text-muted-foreground">
          {data.decisionsExcerpt}
        </pre>
      )}
      <p className="text-xs text-muted-foreground">{gitNote}</p>
      {(data.activeBots.length > 0 || data.retiredBots.length > 0) && (
        <div className="grid gap-3 pt-1 sm:grid-cols-2">
          <div>
            <div className={HEAD}>Active bots</div>
            {data.activeBots.length === 0 ? (
              <p className={MUTED}>None configured yet.</p>
            ) : (
              <ul className={LIST}>
                {data.activeBots.map((b) => (
                  <li key={b.id} className={ROW}>
                    <span className="truncate">{`${b.name} (@${b.id})`}</span>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={noRetire}
                      onClick={() => p.onRetire(b.id)}
                    >
                      <ArchiveIcon className="size-3" />
                      Retire
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <div className={HEAD}>Retired bots (.jeongu/bot-backup/retired-bots/)</div>
            {data.retiredBots.length === 0 ? (
              <p className={MUTED}>No retired bots archived.</p>
            ) : (
              <ul className={LIST}>
                {data.retiredBots.map((r) => (
                  <li key={r.archiveId} className={ROW}>
                    <span className="truncate">{`${r.name ?? r.botId} (${r.botId})`}</span>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={noRestore}
                        onClick={() => p.onRestore(r.archiveId, r.botId, false)}
                      >
                        <RotateCcwIcon className="size-3" />
                        Restore retired bot
                      </Button>
                      {r.hasWorkflowSnapshot && (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={noRestore}
                          onClick={() => p.onRestore(r.archiveId, r.botId, true)}
                        >
                          + workflow
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
