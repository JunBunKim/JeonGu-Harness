// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 Setup Architect defers gt-react translations until post-release
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowApplyTeamBlueprintResult } from "@t3tools/contracts/workflow";
import type {
  RenderedTeamBlueprint,
  SetupTeamBlueprint,
  UnifiedDiffLine,
} from "@t3tools/shared/teamBlueprint";
import { Link } from "@tanstack/react-router";
import { Button } from "../ui/button";

export const sha256Hex = async (text: string): Promise<string | null> => {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

const DIFF_CLS = {
  add: "bg-diff-addition/15 text-diff-addition",
  remove: "bg-diff-deletion/15 text-diff-deletion",
  same: "text-foreground",
} as const;
const DIFF_PFX = { add: "+", remove: "-", same: " " } as const;

export const setupCommandError = (
  res: { readonly _tag: "Failure"; readonly cause: unknown },
  fallback: string,
) => (squashAtomCommandFailure(res as never) as Error | undefined)?.message || fallback;

export function JeonGuSetupApprovalCard(p: {
  readonly workflowFileName: string;
  readonly projectKey: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly validationProblem: string | null;
  readonly canApply: boolean;
  readonly busy: string | null;
  readonly error: string | null;
  readonly note: string | null;
  readonly applied: WorkflowApplyTeamBlueprintResult | null;
  readonly blueprint: SetupTeamBlueprint | null;
  readonly rendered: RenderedTeamBlueprint | null;
  readonly diffLines: ReadonlyArray<UnifiedDiffLine>;
  readonly onApprove: () => void;
}) {
  const canApprove =
    p.validationProblem === null &&
    p.rendered !== null &&
    p.diffLines.length > 0 &&
    p.canApply &&
    p.busy === null;
  return (
    <section className="flex flex-col gap-3 rounded-xl border bg-card p-4 wrap-anywhere">
      <h2 className="text-sm font-semibold">Blueprint Roster</h2>
      {p.blueprint && (
        <ul className="flex flex-wrap gap-2 text-xs font-medium">
          <li className="rounded-2xl bg-primary/10 px-3 py-1">★ Coordinator</li>
          {p.blueprint.makers.map(({ id, name, writeRoots }) => (
            <li key={id} className="rounded-2xl bg-muted px-3 py-1">
              {name} <span className="text-muted-foreground">· {writeRoots.join(", ")}</span>
            </li>
          ))}
          {p.blueprint.blindCriticEnabled && (
            <li className="rounded-2xl bg-success/10 px-3 py-1 text-success-foreground">
              C Blind Critic (read-only)
            </li>
          )}
        </ul>
      )}
      {p.rendered && (
        <>
          <h3 className="text-xs font-semibold">Permissions</h3>
          <ul className="list-disc space-y-1 ps-4 text-xs text-muted-foreground">
            {p.rendered.permissionSummary.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <h3 className="text-xs font-semibold">Full script diff · {p.workflowFileName}</h3>
          <pre className="max-h-96 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed">
            {p.diffLines.map((line, i) => (
              <div
                key={`${i + 1}:${line.kind}:${line.text.slice(0, 24)}`}
                className={DIFF_CLS[line.kind]}
              >
                {`${DIFF_PFX[line.kind]} ${line.text}`}
              </div>
            ))}
          </pre>
        </>
      )}
      {p.validationProblem && (
        <p role="alert" className="text-xs text-destructive">
          {p.validationProblem}
        </p>
      )}
      {p.error && (
        <p role="alert" className="text-xs text-destructive">
          {p.error}
        </p>
      )}
      {p.note && <p className="text-xs text-foreground">{p.note}</p>}
      <div className="flex justify-end">
        <Button disabled={!canApprove} onClick={() => canApprove && p.onApprove()}>
          {p.busy === "apply" ? "Saving…" : "Approve & Save Blueprint"}
        </Button>
      </div>
      {p.applied && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/30 bg-success/10 p-3 text-xs"
        >
          <span>{`Saved ${p.applied.workflowFileName} and ${p.applied.writtenFiles.join(", ")}.`}</span>
          <Button
            size="xs"
            variant="outline"
            render={
              <Link
                to="/bots/$projectKey"
                params={{ projectKey: p.projectKey }}
                search={{ env: p.environmentId, root: p.workspaceRoot }}
              />
            }
          >
            Open Team Room
          </Button>
        </div>
      )}
    </section>
  );
}
