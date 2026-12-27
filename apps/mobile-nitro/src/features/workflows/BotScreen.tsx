import { useAtomValue } from "@effect/atom-react";
import {
  botChatLock,
  botStateText,
  buildEnforcementPolicyTags,
  checkBotThread,
} from "@t3tools/client-runtime/bot-team";
import {
  type BotProject,
  type BotSection,
  botSectionsAtom,
  botStatus,
  recentBotRuns,
  refreshBotSections,
  type TeamBot,
  usableRuns,
} from "@t3tools/client-runtime/state/bot-team";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreads } from "../../state/threads.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { Note } from "../settings/controls.tsx";
import { botEnvironmentsAtom, computerBotProjectsAtom, teamFiles } from "./botMission.ts";
import { BotSummary, ReadFailure, TeamFailure, useReadAgain } from "./BotParts.tsx";
import { RunRow } from "./WorkflowsScreen.tsx";
import { Card, workflowQueryError, workflowRunTitle } from "./WorkflowStepCard.tsx";
import { useOpenWorkflowThread, useWorkflowSubjectOpener } from "./WorkflowSubject.tsx";

/** Quiet text in a card, level with the card's other lines. */
function CardText({ children }: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
      {children}
    </Text>
  );
}

function Part(props: { readonly title: string; readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 8, paddingLeft: 16, paddingRight: 16 }}>
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.muted}
        layout={{ paddingLeft: 4, paddingRight: 4 }}
      >
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

const useConnected = (environmentId: EnvironmentId) =>
  useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";

/** The page's scroller. The spinner follows the reads a pull started. */
function BotPage(props: {
  readonly environmentId: EnvironmentId;
  readonly reading: boolean;
  readonly onRefresh: () => void;
  readonly children: ReactNode;
}) {
  const [pulled, setPulled] = useState(false);
  const paddingBottom = useListBottomPadding(24);
  const connected = useConnected(props.environmentId);
  // Reads wait for a computer that dropped, and the spinner should not.
  if (pulled && !(connected && props.reading)) setPulled(false);
  useReadAgain(connected, props.onRefresh);
  return (
    <ScrollPage
      gap={20}
      paddingTop={16}
      paddingBottom={paddingBottom}
      refreshControl={{
        refreshing: pulled,
        onRefresh: () => {
          setPulled(true);
          props.onRefresh();
        },
      }}
    >
      {props.children}
    </ScrollPage>
  );
}

function Rules(props: { readonly title: string; readonly items: ReadonlyArray<string> }) {
  const theme = useTheme();
  if (props.items.length === 0) return null;
  return (
    <View layout={{ gap: 4 }}>
      <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
        {props.title}
      </Text>
      {[...new Set(props.items)].map((item) => (
        <Text key={item} fontSize={14} color={theme.secondary} numberOfLines={0}>
          {`• ${item}`}
        </Text>
      ))}
    </View>
  );
}

function usePauseBot(project: BotProject, botId: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const running = useRef(false);
  const setPaused = async (paused: boolean) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    const { environmentId, projectId } = project;
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.setWorkflowBotPaused,
      { environmentId, input: { projectId, botId, paused } },
      { reportFailure: false },
    );
    running.current = false;
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(atomCommandFailureMessage(result, mNow));
    refreshBotSections(teamFiles, [project]);
  };
  return { busy, error, setPaused };
}

function BotDetails(props: { readonly section: BotSection; readonly member: TeamBot }) {
  const { section, member } = props;
  const { bot } = member;
  const { environmentId, projectId, workspaceRoot } = section.project;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openThread = useOpenWorkflowThread();
  const subjectOpener = useWorkflowSubjectOpener(environmentId);
  const botsOn = useAtomValue(botEnvironmentsAtom).has(environmentId);
  const connected = useConnected(environmentId);
  const mayPause = useAtomValue(
    serverEnvironment.setWorkflowBotPaused.permissionAtom(environmentId),
  );
  const pause = usePauseBot(section.project, bot.id);

  const live = useOptionalAtomValue(
    botsOn ? serverEnvironment.workflowsLive({ environmentId, input: {} }) : null,
  );
  const runs = usableRuns(live ?? undefined);
  const runsFailed = !botsOn || live?._tag === "Failure";
  const status = botStatus(bot, runs, workspaceRoot);
  const pendingRunId = status?.pendingRunId;
  const recent = runs === null ? [] : recentBotRuns(bot, runs, workspaceRoot);
  const openRun = (runId: string) =>
    navigation.push("WorkflowRun", {
      environmentId,
      runId,
      title: workflowRunTitle(runs?.runs.find((run) => run.runId === runId)?.workflow, m),
    });

  const { current } = member.thread;
  const threadId = current === null ? null : ThreadId.make(current);
  const threadAtom =
    threadId === null ? null : environmentThreads.stateAtom(environmentId, threadId);
  const threadResult = useOptionalAtomValue(threadAtom);
  const threadState =
    threadResult?._tag === "Success" ? threadResult.value : EMPTY_ENVIRONMENT_THREAD_STATE;
  const thread = Option.getOrUndefined(threadState.data)?.thread;
  const threadFailed = threadResult?._tag === "Failure" || Option.isSome(threadState.error);
  const check = checkBotThread({
    pointerUnreadable: member.threadState === "unreadable" || section.failure !== null,
    threadId,
    state: threadState,
    thread,
    projectId,
  });
  const lock = botChatLock(
    { connected, refreshing: section.refreshing, check, failed: threadFailed },
    m,
  );

  const enforcementAtom =
    check === "confirmed" && threadId !== null
      ? serverEnvironment.workflowThreadEnforcement({ environmentId, input: { threadId } })
      : null;
  const enforcementResult = useOptionalAtomValue(enforcementAtom);
  const enforcement = enforcementResult?._tag === "Success" ? enforcementResult.value : null;
  const policyTags = enforcement === null ? [] : buildEnforcementPolicyTags(enforcement, m);
  const memoryAtom = projectEnvironment.readFile({
    environmentId,
    input: { cwd: workspaceRoot, relativePath: `team/${bot.id}/MEMORY.md`, allowMissing: true },
  });
  const memoryResult = useAtomValue(memoryAtom);
  const memory = AsyncResult.getOrElse(memoryResult, () => null);

  const readTeam = () => refreshBotSections(teamFiles, [section.project]);
  const retryChat =
    section.failure !== null
      ? null
      : check === "unreadable"
        ? readTeam
        : check === "checking" && threadFailed && threadAtom !== null
          ? () => appAtomRegistry.refresh(threadAtom)
          : null;
  return (
    <BotPage
      environmentId={environmentId}
      reading={section.refreshing || memoryResult.waiting || enforcementResult?.waiting === true}
      onRefresh={() => {
        // The first read of each is already under way when the page opens.
        if (!section.refreshing) readTeam();
        if (!memoryResult.waiting) appAtomRegistry.refresh(memoryAtom);
        if (enforcementAtom !== null && enforcementResult?.waiting === false)
          appAtomRegistry.refresh(enforcementAtom);
      }}
    >
      <View key="header" layout={{ gap: 12, paddingLeft: 20, paddingRight: 20 }}>
        <TeamFailure section={section} />
        <BotSummary full bot={bot} status={status} runsFailed={runsFailed} />
        {mayPause && bot.id !== "coordinator" ? (
          <Button
            compact
            label={
              bot.paused === true
                ? m(msg({ context: "bot lifecycle action, resumes a paused bot" })`Resume`)
                : m(msg({ context: "bot lifecycle action, pauses a bot" })`Pause`)
            }
            disabled={pause.busy || !botsOn}
            onPress={() => void pause.setPaused(bot.paused !== true)}
          />
        ) : null}
        {pause.error === null ? null : <Note tone="danger">{pause.error}</Note>}
      </View>
      {pendingRunId === undefined ? null : (
        <View key="waiting" layout={{ paddingLeft: 16, paddingRight: 16 }}>
          <Card tone="input">
            <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {m(msg("This bot is waiting on you"))}
            </Text>
            <Button
              tone="primary"
              fullWidth
              label={m(msg("Open question"))}
              onPress={() => openRun(pendingRunId)}
            />
          </Card>
        </View>
      )}
      <View key="chat" layout={{ gap: 8, paddingLeft: 16, paddingRight: 16 }}>
        <Button
          fullWidth
          label={m(msg("Open chat"))}
          disabled={lock !== null}
          onPress={() => {
            if (threadId === null || thread === undefined) return;
            openThread({ kind: "direct", ref: { environmentId, threadId } }, thread.title);
          }}
        />
        {lock === null ? null : <Note>{lock}</Note>}
        {connected && retryChat !== null ? (
          <Button tone="text" label={m(msg("Retry"))} onPress={retryChat} />
        ) : null}
      </View>
      <View key="runs" layout={{ gap: 4 }}>
        <Part title={m(msg("Recent runs"))}>
          {live?._tag === "Failure" ? (
            <ReadFailure
              message={workflowQueryError(live.cause, m)}
              onRetry={() =>
                appAtomRegistry.refresh(
                  serverEnvironment.workflowsLive({ environmentId, input: {} }),
                )
              }
            />
          ) : runs === null ? (
            <Note>{botStateText({ status, runsFailed }, m)}</Note>
          ) : recent.length === 0 ? (
            <Note>{m(msg("No runs yet."))}</Note>
          ) : null}
        </Part>
        {recent.map((node) => (
          <RunRow
            key={node.run.runId}
            node={node}
            onOpen={() => openRun(node.run.runId)}
            onOpenSubject={node.run.subject === undefined ? null : subjectOpener(node.run.subject)}
          />
        ))}
      </View>
      <Part key="guardrails" title={m(msg("Guardrails"))}>
        <Card>
          <Rules
            title={m(msg({ context: "heading over what a Bot is allowed to do" })`May`)}
            items={bot.may}
          />
          <Rules
            title={m(msg({ context: "heading over what a Bot is not allowed to do" })`May not`)}
            items={bot.mayNot}
          />
          {enforcementAtom === null ? (
            <CardText>
              {m(msg("How these rules are enforced appears once this bot's chat is confirmed."))}
            </CardText>
          ) : enforcementResult?._tag === "Failure" ? (
            <ReadFailure
              message={workflowQueryError(enforcementResult.cause, m)}
              onRetry={() => appAtomRegistry.refresh(enforcementAtom)}
            />
          ) : enforcement === null ? (
            <CardText>{m(msg("Checking…"))}</CardText>
          ) : (
            <>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
                {enforcement.label}
              </Text>
              <CardText>{enforcement.detail}</CardText>
              {policyTags.length === 0 ? null : (
                <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                  {policyTags.join(" · ")}
                </Text>
              )}
            </>
          )}
        </Card>
      </Part>
      <Part key="memory" title={m(msg("Memory"))}>
        <Card>
          {memoryResult._tag === "Failure" && connected ? (
            <ReadFailure
              message={workflowQueryError(memoryResult.cause, m)}
              onRetry={() => appAtomRegistry.refresh(memoryAtom)}
            />
          ) : null}
          {memory === null ? (
            !connected ? (
              <CardText>{m(msg("This computer is offline."))}</CardText>
            ) : memoryResult._tag === "Failure" ? null : (
              <CardText>{m(msg("Loading memory…"))}</CardText>
            )
          ) : memory.exists === false ? (
            <CardText>{m(msg("No memory yet."))}</CardText>
          ) : memory.contents.trim() === "" ? (
            <CardText>{m(msg({ context: "file without content" })`(empty)`)}</CardText>
          ) : (
            <Markdown text={memory.contents} />
          )}
          {memory?.truncated === true ? <CardText>{m(msg("Preview truncated."))}</CardText> : null}
        </Card>
      </Part>
    </BotPage>
  );
}

/** Why the page has no bot to show. */
function MissingBot(props: {
  readonly section: BotSection | undefined;
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}) {
  const { section, environmentId, botId } = props;
  const m = useMessages();
  const file = `team/${botId}/profile.json`;
  const unreadable = section?.members.some((each) => each.kind === "problem" && each.file === file);
  const read = () => {
    if (section?.refreshing === false) refreshBotSections(teamFiles, [section.project]);
  };
  return (
    <BotPage environmentId={environmentId} reading={section?.refreshing === true} onRefresh={read}>
      <View key="missing" layout={{ gap: 8, paddingLeft: 20, paddingRight: 20 }}>
        {section !== undefined && section.failure !== null ? (
          <TeamFailure section={section} />
        ) : unreadable === true ? (
          <>
            <Note>{file}</Note>
            <ReadFailure message={m(msg("Could not read this bot's profile."))} onRetry={read} />
          </>
        ) : (
          <Note>
            {section?.refreshing === true
              ? m(msg("Loading bot…"))
              : m(msg("This bot is no longer in this project's team."))}
          </Note>
        )}
      </View>
    </BotPage>
  );
}

/** One bot: what it is doing, its chat, its runs, what it may do and what it remembers. */
export function BotScreen() {
  const theme = useTheme();
  const { environmentId, projectId, botId } = useRoute().params as DetailRoutes["Bot"];
  const projects = useAtomValue(computerBotProjectsAtom(environmentId));
  const section = useAtomValue(
    botSectionsAtom(
      teamFiles,
      projects.filter((project) => project.projectId === projectId),
    ),
  )[0];
  const member = section?.members.find(
    (each): each is TeamBot => each.kind === "bot" && each.bot.id === botId,
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {section === undefined || member === undefined ? (
        <MissingBot section={section} environmentId={environmentId} botId={botId} />
      ) : (
        <BotDetails section={section} member={member} />
      )}
    </View>
  );
}
