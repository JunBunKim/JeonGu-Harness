import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  SetupConsultationSummary,
  WorkflowInspectBotTeamResult,
} from "@t3tools/contracts/workflow";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import {
  getDefaultProviderInstanceModel,
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
} from "../../providerInstances";
import { waitForThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

const QUIET = { reportFailure: false };
const AUTOMATIC = "";
const WEAKER = msg(
  "Only Claude is fully held to read-only. Another provider could change a file before it is stopped.",
);
/** The chosen text is what the setup agent receives, in the reader's language. */
const STARTERS = {
  none: [
    msg("Suggest a small team for this project"),
    msg("One writer who drafts into a drafts folder"),
    msg("Which checks does this project already have?"),
  ],
  changed: [msg("Review what changed and propose the team again"), msg("Suggest a simpler team")],
  accepted: [msg("Add another maker"), msg("Review the check and suggest a better one")],
} as const;

type Place = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
};

export const EMPTY_LAUNCH = { text: "", instanceId: AUTOMATIC, agreed: false };
export type LaunchDraft = typeof EMPTY_LAUNCH;

/** Starts a read-only chat that designs the team. Only accepting its proposal saves anything. */
export function SetupPrompt({
  environmentId,
  projectId,
  projectKey,
  status,
  draft,
  onDraft,
}: Place & {
  readonly status: WorkflowInspectBotTeamResult["verification"]["status"];
  readonly draft: LaunchDraft;
  readonly onDraft: (draft: LaunchDraft) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { startSetupConsultation } = serverEnvironment;
  const mayStart = useAtomValue(startSetupConsultation.permissionAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const start = useAtomCommand(startSetupConsultation, QUIET);
  const running = useRef(false);
  const [state, setState] = useState({ starting: false, error: null as string | null });
  const providers = config?.providers ?? [];
  const accounts = config
    ? providerInstanceEntriesFor(providers, config.settings, projectId).filter(
        isProviderInstancePickerReady,
      )
    : [];
  const account = accounts.find(({ instanceId }) => instanceId === draft.instanceId);
  const model = account && getDefaultProviderInstanceModel(providers, account.instanceId);
  const weaker = account !== undefined && account.driverKind !== "claudeAgent";
  const prompt = draft.text.trim();
  const ready = mayStart && !state.starting && prompt !== "" && (!weaker || draft.agreed);

  const submit = async () => {
    if (!ready || running.current) return;
    running.current = true;
    setState({ starting: true, error: null });
    const result = await start({
      environmentId,
      input: {
        projectId,
        prompt,
        ...(account && model ? { modelSelection: { instanceId: account.instanceId, model } } : {}),
        ...(weaker ? { allowAdvisoryReadOnly: true } : {}),
      },
    });
    running.current = false;
    if (result._tag === "Failure")
      return setState({ starting: false, error: atomCommandFailureMessage(result) });
    const ref = scopeThreadRef(environmentId, result.value.threadId);
    // The chat is listed a moment after the server has made it.
    await waitForThreadShell(ref);
    onDraft(EMPTY_LAUNCH);
    setState({ starting: false, error: null });
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
      search: { scope: projectKey },
    });
  };

  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-base font-semibold">
        <T>What should your Bots do?</T>
      </h2>
      <p className="text-xs text-muted-foreground">
        <T>
          This opens a chat that can read the project but not change it. It proposes a team, and
          nothing is saved until you accept.
        </T>
      </p>
      <Textarea
        aria-label={gt`What should your Bots do?`}
        placeholder={gt`Describe the work in your own words…`}
        rows={3}
        disabled={state.starting}
        value={draft.text}
        onChange={(event) => onDraft({ ...draft, text: event.target.value })}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="flex flex-wrap gap-1.5">
        {STARTERS[status].map((starter) => (
          <Button
            key={starter}
            size="xs-multiline"
            variant="outline"
            disabled={state.starting}
            onClick={() =>
              onDraft({ ...draft, text: [prompt, m(starter)].filter(Boolean).join("\n") })
            }
          >
            {m(starter)}
          </Button>
        ))}
      </div>
      {weaker && (
        <Alert variant="warning" size="compact" controlAlignment="first-line">
          <TriangleAlertIcon />
          <AlertTitle>{gt`${{ provider: account.displayName }} has weaker read-only protection`}</AlertTitle>
          <AlertDescription>
            {m(WEAKER)}
            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox
                checked={draft.agreed}
                onCheckedChange={(agreed) => onDraft({ ...draft, agreed })}
              />
              <T>Use it for this chat anyway</T>
            </label>
          </AlertDescription>
        </Alert>
      )}
      {state.error !== null && (
        <p role="alert" className="text-xs text-destructive">
          {state.error}
        </p>
      )}
      {!mayStart && (
        <p className="text-xs text-muted-foreground">
          <T>You don't have permission to start a setup chat on this computer.</T>
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Select
          value={account?.instanceId ?? AUTOMATIC}
          onValueChange={(instanceId) =>
            onDraft({ ...draft, instanceId: instanceId ?? AUTOMATIC, agreed: false })
          }
        >
          <SelectTrigger
            size="sm"
            aria-label={gt({ context: "picker for the account a setup chat uses" })`Runs on`}
            className="w-auto min-w-0"
          >
            <SelectValue>{account?.displayName ?? gt`Claude (automatic)`}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={AUTOMATIC}>{gt`Claude (automatic)`}</SelectItem>
            {accounts.map((entry) => (
              <SelectItem key={entry.instanceId} value={entry.instanceId}>
                {entry.displayName}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button size="sm" disabled={!ready} onClick={() => void submit()}>
          {state.starting ? gt`Starting…` : gt`Start setup chat`}
        </Button>
      </div>
    </section>
  );
}

function ConsultationRow({
  environmentId,
  projectKey,
  chat,
  onAllowed,
}: Omit<Place, "projectId"> & {
  readonly chat: SetupConsultationSummary;
  readonly onAllowed: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(environmentId, chat.threadId);
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(ref));
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { allowSetupAdvisory } = serverEnvironment;
  const mayAllow = useAtomValue(allowSetupAdvisory.permissionAtom(environmentId));
  const allow = useAtomCommand(allowSetupAdvisory, QUIET);
  const [asking, setAsking] = useState(false);
  const [state, setState] = useState({ busy: false, error: null as string | null });
  const confirm = async () => {
    setState({ busy: true, error: null });
    const result = await allow({ environmentId, input: { threadId: chat.threadId } });
    const failed = result._tag === "Failure";
    setState({ busy: false, error: failed ? atomCommandFailureMessage(result) : null });
    setAsking(failed);
    onAllowed();
  };
  return (
    <li className="flex flex-col gap-2 rounded-md border bg-card px-2.5 py-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(ref)}
          search={{ scope: projectKey }}
          className="min-w-0 flex-1 truncate font-medium hover:underline"
        >
          {shell?.title ?? gt`Bot team setup`}
        </Link>
        <span className="text-muted-foreground">
          {formatDayAwareTimestamp(chat.createdAt, timestampFormat)}
        </span>
        {chat.allowAdvisoryReadOnly ? (
          <Badge variant="warning">
            <T>Weaker provider allowed</T>
          </Badge>
        ) : (
          !asking && (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={!mayAllow}
              onClick={() => setAsking(true)}
            >
              <T>Allow another provider…</T>
            </Button>
          )
        )}
      </div>
      {asking && !chat.allowAdvisoryReadOnly && (
        <Alert variant="warning" size="compact" controlAlignment="first-line">
          <TriangleAlertIcon />
          <AlertDescription>
            {m(WEAKER)}
            {state.error !== null && <span className="text-destructive">{state.error}</span>}
            <span className="flex flex-wrap gap-2">
              <Button size="xs" disabled={state.busy} onClick={() => void confirm()}>
                <T>Allow for this chat</T>
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setAsking(false)}>
                <T>Cancel</T>
              </Button>
            </span>
          </AlertDescription>
        </Alert>
      )}
    </li>
  );
}

/** This project's setup chats, newest first, to go on with. */
export function RecentConsultations({ environmentId, projectId, projectKey }: Place) {
  const gt = useGT();
  const { data, error, refresh } = useEnvironmentQuery(
    serverEnvironment.setupConsultations({ environmentId, input: { projectId } }),
  );
  if (error !== null)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
        <span>{error}</span>
        <Button size="xs" variant="outline" onClick={refresh}>
          <T>Retry</T>
        </Button>
      </div>
    );
  if (!data?.length) return null;
  return (
    <section aria-label={gt`Recent setup chats`} className="flex flex-col gap-1.5">
      <h2 className="text-xs font-medium">
        <T>Recent setup chats</T>
      </h2>
      <ul className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
        {data.map((chat) => (
          <ConsultationRow
            key={chat.threadId}
            environmentId={environmentId}
            projectKey={projectKey}
            chat={chat}
            onAllowed={refresh}
          />
        ))}
      </ul>
    </section>
  );
}
