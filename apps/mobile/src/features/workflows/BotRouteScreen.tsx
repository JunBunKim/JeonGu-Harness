import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  botChatLock,
  botStateText,
  buildEnforcementPolicyTags,
  checkBotThread,
  hasBotsOn,
} from "@t3tools/client-runtime/bot-team";
import {
  botStatus,
  recentBotRuns,
  usableRuns,
  type BotSection,
  type TeamBot,
} from "@t3tools/client-runtime/state/bot-team";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery, type EnvironmentQueryView } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreads } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentProjectsLoading } from "../threads/use-environment-projects-loading";
import {
  BotInitials,
  BotProfileProblemRow,
  BotSectionFailure,
  BotState,
  QuietLine,
  ReadFailure,
  readBotSection,
  useBotProjects,
  useBotSections,
  useReadAgain,
} from "./BotParts";
import { Card } from "./WorkflowStepCard";
import { RunRow } from "./WorkflowsScreen";
import { useWorkflowSubjectOpener } from "./WorkflowSubject";

export type BotParams = {
  readonly environmentId: string;
  readonly projectId: string;
  readonly botId: string;
};

type ThreadResult = AsyncResult.AsyncResult<EnvironmentThreadState, unknown>;

const NO_THREAD = Atom.make<ThreadResult>(AsyncResult.initial(false));
const threadStateOf = (result: ThreadResult) =>
  AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
const threadFailed = (result: ThreadResult) =>
  AsyncResult.isFailure(result) || Option.isSome(threadStateOf(result).error);

function Part(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View className="gap-2 px-5 pt-6">
      <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground-muted">
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

/** One answer from the bot's computer, with its own loading, error and Retry. */
function Answer<A>(props: {
  readonly query: EnvironmentQueryView<A>;
  readonly connected: boolean;
  readonly loading: string;
  readonly children: (data: A) => ReactNode;
}) {
  const { data, error, isPending, refresh } = props.query;
  useReadAgain(props.connected, () => {
    if (!isPending) refresh();
  });
  return (
    <>
      {error === null ? null : (
        <ReadFailure message={error} retrying={isPending} onRetry={refresh} />
      )}
      {data !== null ? (
        props.children(data)
      ) : error === null ? (
        <QuietLine>{props.loading}</QuietLine>
      ) : null}
    </>
  );
}

function PauseButton(props: {
  readonly section: BotSection;
  readonly bot: TeamBot["bot"];
  readonly botsOn: boolean;
}) {
  const { bot, section } = props;
  const { environmentId, projectId } = section.project;
  const m = useMessages();
  const allowed = useAtomValue(
    serverEnvironment.setWorkflowBotPaused.permissionAtom(environmentId),
  );
  const setPaused = useAtomCommand(serverEnvironment.setWorkflowBotPaused, {
    reportFailure: false,
  });
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const changing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!allowed || bot.id === "coordinator") return null;
  const paused = bot.paused === true;
  const change = async () => {
    if (changing.current) return;
    changing.current = true;
    setBusy(true);
    setError(null);
    const result = await setPaused({
      environmentId,
      input: { projectId, botId: bot.id, paused: !paused },
    });
    changing.current = false;
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(atomCommandFailureMessage(result, m));
    }
    readBotSection(section);
  };
  return (
    <>
      <Button
        label={
          paused
            ? m(msg({ context: "bot lifecycle action, resumes a paused bot" })`Resume`)
            : m(msg({ context: "bot lifecycle action, pauses a bot" })`Pause`)
        }
        size="compact"
        disabled={busy || !props.botsOn}
        onPress={() => void change()}
      />
      {error === null ? null : <ErrorBanner message={error} />}
    </>
  );
}

function RuleList(props: { readonly title: string; readonly rules: ReadonlyArray<string> }) {
  if (props.rules.length === 0) return null;
  return (
    <View className="gap-1">
      <Text className="font-t3-medium text-sm text-foreground">{props.title}</Text>
      {[...new Set(props.rules)].map((rule) => (
        <Text key={rule} className="text-sm text-foreground-secondary">
          {`• ${rule}`}
        </Text>
      ))}
    </View>
  );
}

function BotPage(props: {
  readonly section: BotSection;
  readonly member: TeamBot;
  readonly connected: boolean;
  readonly botsOn: boolean;
  readonly pull: { readonly refreshing: boolean; readonly onRefresh: () => void };
}) {
  const { section, connected, botsOn, pull } = props;
  const { bot, thread, threadState } = props.member;
  const { environmentId, projectId, workspaceRoot } = section.project;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const m = useMessages();
  const subjectOpener = useWorkflowSubjectOpener(environmentId);

  const liveAtom = serverEnvironment.workflowsLive({ environmentId, input: {} });
  const liveResult = useAtomValue(liveAtom);
  const readRuns = useAtomRefresh(liveAtom);
  const live = botsOn ? usableRuns(liveResult) : null;
  const runsFailed = !botsOn || AsyncResult.isFailure(liveResult);
  const status = botStatus(bot, live, workspaceRoot);
  const pendingRunId = status?.pendingRunId;
  const runs = live === null ? null : recentBotRuns(bot, live, workspaceRoot);
  const openRun = (runId: string) => navigation.navigate("WorkflowRun", { environmentId, runId });

  const threadId = thread.current === null ? null : ThreadId.make(thread.current);
  const pointerUnreadable = threadState === "unreadable" || section.failure !== null;
  const threadAtom =
    threadId === null ? NO_THREAD : environmentThreads.stateAtom(environmentId, threadId);
  const check = useAtomValue(threadAtom, (result: ThreadResult) => {
    const state = threadStateOf(result);
    return checkBotThread({
      pointerUnreadable,
      threadId,
      state,
      thread: Option.getOrUndefined(state.data)?.thread,
      projectId,
    });
  });
  const failed = useAtomValue(threadAtom, threadFailed);
  const readThread = useAtomRefresh(threadAtom);
  const lock = botChatLock({ connected, refreshing: section.refreshing, check, failed }, m);
  const canRetryChat =
    connected &&
    section.failure === null &&
    (check === "unreadable" || (check === "checking" && failed));

  const enforcement = useEnvironmentQuery(
    check === "confirmed" && threadId !== null
      ? serverEnvironment.workflowThreadEnforcement({ environmentId, input: { threadId } })
      : null,
  );
  const memory = useEnvironmentQuery(
    projectEnvironment.readFile({
      environmentId,
      input: {
        cwd: workspaceRoot,
        relativePath: `team/${bot.id}/MEMORY.md`,
        allowMissing: true,
      },
    }),
  );
  const readAll = () => {
    pull.onRefresh();
    enforcement.refresh();
    memory.refresh();
  };

  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={readAll} />}
    >
      <BotSectionFailure section={section} />
      <View className="gap-3 px-5 pt-3">
        <View className="flex-row items-center gap-3">
          <BotInitials name={bot.name} />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="font-t3-bold text-lg text-foreground">{bot.name}</Text>
            <Text className="text-xs text-foreground-muted">{bot.model.model}</Text>
          </View>
        </View>
        <Text className="text-sm text-foreground-secondary">{bot.job}</Text>
        <BotState bot={bot} status={status} runsFailed={runsFailed} />
        <PauseButton section={section} bot={bot} botsOn={botsOn} />
        {pendingRunId === undefined ? null : (
          <Card tone="input">
            <Text className="font-t3-medium text-sm text-warning-foreground">
              {m(msg("This bot is waiting on you"))}
            </Text>
            <Button
              label={m(msg("Open question"))}
              tone="primary"
              fullWidth
              onPress={() => openRun(pendingRunId)}
            />
          </Card>
        )}
        <Button
          label={m(msg("Open chat"))}
          accessibilityHint={lock ?? undefined}
          fullWidth
          disabled={lock !== null}
          onPress={() => {
            if (threadId !== null) {
              navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
            }
          }}
        />
        {lock === null ? null : <QuietLine>{lock}</QuietLine>}
        {canRetryChat ? (
          <Button
            label={m(msg("Retry"))}
            size="compact"
            disabled={section.refreshing}
            onPress={() => {
              readBotSection(section);
              readThread();
            }}
          />
        ) : null}
      </View>

      <Part title={m(msg("Recent runs"))}>
        {runs === null ? (
          <QuietLine>{botStateText({ status: null, runsFailed }, m)}</QuietLine>
        ) : runs.length === 0 ? (
          <QuietLine>{m(msg("No runs yet."))}</QuietLine>
        ) : (
          <View className="-mx-5">
            {runs.map((node) => (
              <RunRow
                key={node.run.runId}
                node={node}
                onOpen={() => openRun(node.run.runId)}
                onOpenSubject={
                  node.run.subject === undefined ? null : subjectOpener(node.run.subject)
                }
              />
            ))}
          </View>
        )}
        {botsOn && runsFailed ? (
          <Button label={m(msg("Retry"))} size="compact" onPress={readRuns} />
        ) : null}
      </Part>

      <Part title={m(msg("Guardrails"))}>
        <RuleList
          title={m(msg({ context: "heading over what a Bot is allowed to do" })`May`)}
          rules={bot.may}
        />
        <RuleList
          title={m(msg({ context: "heading over what a Bot is not allowed to do" })`May not`)}
          rules={bot.mayNot}
        />
        {check !== "confirmed" ? (
          <QuietLine>{m(msg("Shown once this bot's chat is confirmed."))}</QuietLine>
        ) : (
          <Answer query={enforcement} connected={connected} loading={m(msg("Checking…"))}>
            {(policy) => (
              <View className="gap-1">
                <Text className="font-t3-medium text-sm text-foreground">{policy.label}</Text>
                <Text className="text-sm text-foreground-secondary">{policy.detail}</Text>
                <View className="flex-row flex-wrap gap-1.5 pt-1">
                  {[...new Set(buildEnforcementPolicyTags(policy, m))].map((tag) => (
                    <View key={tag} className="max-w-full rounded-md bg-subtle px-2 py-1">
                      <Text className="text-xs text-foreground-secondary">{tag}</Text>
                    </View>
                  ))}
                </View>
              </View>
            )}
          </Answer>
        )}
      </Part>

      <Part title={m(msg("Memory"))}>
        <Answer query={memory} connected={connected} loading={m(msg("Loading memory…"))}>
          {(file) =>
            file.exists === false ? (
              <QuietLine>{m(msg("No memory yet."))}</QuietLine>
            ) : file.contents.trim() === "" ? (
              <QuietLine>{m(msg({ context: "file without content" })`(empty)`)}</QuietLine>
            ) : (
              <Card>
                <Text selectable className="text-sm text-foreground">
                  {file.contents}
                </Text>
                {file.truncated ? <QuietLine>{m(msg("Preview truncated."))}</QuietLine> : null}
              </Card>
            )
          }
        </Answer>
      </Part>
    </ScreenScrollView>
  );
}

/** One bot of one project. It stays up while the bot's computer is away. */
export function BotRouteScreen({ route }: StaticScreenProps<BotParams>) {
  const { projectId, botId } = route.params;
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const m = useMessages();
  const environment = useEnvironments().presentationById.get(environmentId);
  const connected = environment?.connection.phase === "connected";
  const projects = useBotProjects(new Set([environmentId])).filter(
    (project) => project.projectId === projectId,
  );
  const projectsLoading = useEnvironmentProjectsLoading(environmentId);
  const { sections, pull } = useBotSections(projects, connected);
  const section = sections[0];
  const member = section?.members.find(
    (each): each is TeamBot => each.kind === "bot" && each.bot.id === botId,
  );
  const file = `team/${botId}/profile.json`;
  const unreadable = section?.members.some((each) => each.kind === "problem" && each.file === file);
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={
          member?.bot.name ??
          m(msg({ context: "page title and button, the bots of every project" })`Bots`)
        }
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {section !== undefined && member !== undefined ? (
        <BotPage
          section={section}
          member={member}
          connected={connected}
          botsOn={environment !== undefined && hasBotsOn(environment)}
          pull={pull}
        />
      ) : (
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
          refreshControl={<RefreshControl {...pull} />}
        >
          {section === undefined ? null : <BotSectionFailure section={section} />}
          {unreadable ? (
            <BotProfileProblemRow file={file} />
          ) : section?.failure ? null : (
            <View className="px-5 py-6">
              <QuietLine>
                {section?.refreshing || projectsLoading
                  ? m(msg("Loading bot…"))
                  : m(msg("This bot is no longer in this project's team."))}
              </QuietLine>
            </View>
          )}
        </ScreenScrollView>
      )}
    </View>
  );
}
