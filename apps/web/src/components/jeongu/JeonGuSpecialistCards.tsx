import { buildEnforcementPolicyTags, type Bot } from "@t3tools/client-runtime/bot-team";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import type { WorkflowEnforcementStatus } from "@t3tools/contracts/workflow";
import { T, useGT, useMessages } from "gt-react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SpecialistCard, SpecialistErrRow, SpecialistMsg } from "./JeonGuSpecialistReadOnlyThread";
import * as Spec from "./jeonguSpecialistView.logic";

const PRE =
  "max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-3 font-mono text-xs text-foreground";

export function SpecialistGuardrailsCard(p: {
  readonly bot: Bot;
  readonly currentTid: ThreadId | null;
  readonly enforcement: {
    readonly data: WorkflowEnforcementStatus | null;
    readonly error: string | null;
    readonly isSuccess?: boolean;
    readonly isPending?: boolean;
    readonly refresh: () => void;
  };
}) {
  const gt = useGT();
  const m = useMessages();
  const enf =
    p.enforcement.error || p.enforcement.isSuccess === false || p.enforcement.isPending
      ? null
      : p.enforcement.data;
  const enfTags = enf ? buildEnforcementPolicyTags(enf, m) : [];
  const enfLabel =
    enf?.label ??
    (p.currentTid ? (p.enforcement.error ? gt`Unavailable` : gt`Checking…`) : gt`No thread yet`);
  const enfDetail =
    enf?.detail ??
    (p.currentTid
      ? p.enforcement.error
        ? gt`Could not load server-computed role policy enforcement for this thread.`
        : gt`Reading server-computed role policy enforcement for this thread…`
      : gt`No active thread yet. Server enforcement tier appears once this bot starts a thread.`);

  return (
    <SpecialistCard
      title={gt`Guardrails & Enforcement`}
      right={
        <Badge variant={enf ? Spec.enforcementBadgeVariant(enf.tier) : "outline"}>{enfLabel}</Badge>
      }
    >
      {p.enforcement.error && (
        <SpecialistErrRow msg={p.enforcement.error} onRetry={() => p.enforcement.refresh()} />
      )}
      <SpecialistMsg text={enfDetail} />
      {enfTags.length > 0 && (
        <div className="flex flex-wrap gap-1.5 text-2xs text-muted-foreground">
          {enfTags.map((tag) => (
            <Badge key={tag} variant="outline">
              {tag}
            </Badge>
          ))}
        </div>
      )}
      <div className="grid gap-2 pt-1 text-xs sm:grid-cols-2">
        {(
          [
            [gt({ context: "heading over what a Bot is allowed to do" })`May`, p.bot.may],
            [
              gt({ context: "heading over what a Bot is not allowed to do" })`May not`,
              p.bot.mayNot,
            ],
          ] as const
        ).map(([heading, items]) => (
          <div key={heading}>
            <div className="font-medium text-foreground">{heading}</div>
            <ul className="mt-1 list-disc pl-4 text-muted-foreground">
              {[...new Set(items)].map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </SpecialistCard>
  );
}

export function SpecialistMemoryCard(p: {
  readonly botId: string;
  readonly memory: {
    readonly data: ProjectReadFileResult | null;
    readonly error: string | null;
    readonly isPending?: boolean;
    readonly refresh: () => void;
  };
}) {
  const gt = useGT();
  const path = `team/${p.botId}/MEMORY.md`;
  return (
    <SpecialistCard
      title={path}
      right={
        <Button size="xs" variant="ghost" onClick={() => p.memory.refresh()}>
          <T>Refresh</T>
        </Button>
      }
    >
      {p.memory.error ? (
        <SpecialistErrRow msg={p.memory.error} />
      ) : p.memory.isPending || !p.memory.data ? (
        <SpecialistMsg text={gt`Loading MEMORY.md…`} />
      ) : p.memory.data.exists === false ? (
        <SpecialistMsg text={gt`No MEMORY.md yet for this bot.`} />
      ) : (
        <>
          <pre className={PRE}>
            {p.memory.data.contents || gt({ context: "file without content" })`(empty)`}
          </pre>
          {p.memory.data.truncated && (
            <p className="text-2xs text-muted-foreground">
              <T>Preview truncated.</T>
            </p>
          )}
        </>
      )}
    </SpecialistCard>
  );
}
