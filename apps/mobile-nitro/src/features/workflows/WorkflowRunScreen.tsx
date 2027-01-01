import { useAtomValue } from "@effect/atom-react";
import { askedAgo, workflowStartedAgo } from "@t3tools/client-runtime/relative-time";
import { describeCheckout, labelledProjects } from "@t3tools/client-runtime/state/project-grouping";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  parseWorkflowReviewCardData,
  readWorkflowQuestion,
  workflowAnswer,
  workflowLooseQuestions,
  workflowPausedBeat,
  workflowResultLines,
  workflowRunProjectFolder,
  workflowRunState,
  type WorkflowBeat,
  type WorkflowQuestionChoice,
  type WorkflowRunNode,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowOpenQuestion } from "@t3tools/contracts/workflow";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { projectGroupsAtom } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { useWorkflowAnswers } from "./useWorkflowAnswers.ts";
import * as Answers from "./workflowAnswers.ts";
import {
  Card,
  Facts,
  plain,
  reportFailure,
  useWorkflowSessionId,
  useWorkflowThreadTarget,
  workflowQueryError,
  workflowRunFeedOf,
  workflowToneColor,
  WorkflowChip,
} from "./WorkflowStepCard.tsx";
import {
  useOpenWorkflowThread,
  useWorkflowSubjectOpener,
  workflowSubjectLine,
} from "./WorkflowSubject.tsx";
import { WorkflowReviewChecks } from "./WorkflowReviewChecks.tsx";
import { WorkflowTimeline } from "./WorkflowTimeline.tsx";

// Module-level, so the field is focused when it mounts and not again on each render.
function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

type RunAnswers = ReturnType<typeof useWorkflowAnswers>;
const answerStatus = {
  not_open: msg("Your answer wasn’t recorded"),
  unconfirmed: msg("Answer unconfirmed"),
  failed: msg("Could not send the answer"),
};

function AnswerNotes(props: {
  readonly answers: RunAnswers;
  readonly note: Answers.Note;
  readonly editable?: boolean;
}) {
  const { answers, note } = props;
  const theme = useTheme();
  const m = useMessages();
  const unsent = props.editable ? null : Answers.unsentText(note);
  const copy = (text: string) => (
    <Button tone="text" label={m(msg("Copy note"))} onPress={() => copyText(text)} />
  );
  return (
    <>
      {note.held.map((attempt) => {
        const { choice, reason } = attempt.input;
        const label = Answers.choiceLabel(attempt.question, choice);
        return (
          <View key={JSON.stringify([choice, reason])} layout={{ gap: 4 }}>
            <Text fontSize={12} fontWeight="medium" color={theme.warningForeground}>
              {m(answerStatus[attempt.outcome])}
            </Text>
            <Text fontSize={14} color={theme.foreground}>
              {reason ? `${label}: ${reason}` : label}
            </Text>
            {reason ? copy(reason) : null}
            {attempt.notice ? (
              <Text fontSize={14} color={theme.secondary}>
                {attempt.notice === "revision_changed"
                  ? m(msg("The question changed. Review the updated version before answering."))
                  : props.editable && answers.canAnswer
                    ? m(msg("This question is still open. Choose an answer above."))
                    : m(msg("This question is still open."))}
              </Text>
            ) : null}
            {Answers.canRetry(attempt) ? (
              <Button
                label={m(msg("Retry confirmation"))}
                disabled={!answers.canAnswer || note.busy || note.checking}
                onPress={() => void answers.retryConfirmation(attempt)}
              />
            ) : null}
          </View>
        );
      })}
      {unsent ? (
        <View layout={{ gap: 4 }}>
          <Text fontSize={14} color={theme.foreground}>
            {unsent}
          </Text>
          {copy(unsent)}
        </View>
      ) : null}
    </>
  );
}

/** Which project and computer a Bot review is for. */
function ReviewProject(props: { readonly environmentId: EnvironmentId; readonly folder: string }) {
  const { environmentId, folder } = props;
  const theme = useTheme();
  const m = useMessages();
  const groups = useAtomValue(projectGroupsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const labelOf = (id: EnvironmentId) => presentations.get(id)?.entry.target.label;
  const known = labelledProjects(groups, labelOf);
  const project = describeCheckout(known, environmentId, folder, labelOf(environmentId));
  return (
    <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
      {m(msg`Project: ${{ project }}`)}
    </Text>
  );
}

function QuestionCard(props: {
  readonly environmentId: EnvironmentId;
  /** The folder of the Bot project that asks. Null for an ordinary workflow. */
  readonly projectFolder: string | null;
  readonly question: WorkflowOpenQuestion;
  readonly answers: RunAnswers;
  /** Null where this device cannot open the question's thread. */
  readonly onOpenThread: (() => void) | null;
  /** Under its step in the timeline, which already says that it asks. */
  readonly inline?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { question, answers } = props;
  const note = answers.notes.get(Answers.questionKey(question));
  const reason = note?.draft ?? null;
  const editable = answers.canEdit && !note?.closed;
  const canAnswer = answers.canAnswer && !note?.closed && !note?.busy && !note?.checking;
  const view = readWorkflowQuestion(question);
  const review = parseWorkflowReviewCardData(question.request);
  const choose = async (picked: WorkflowQuestionChoice) => {
    const { value: choice, requireReason, disabledReason } = picked;
    if (!canAnswer || disabledReason || !answers.accepts(question)) return;
    if (requireReason && !reason?.text.trim()) {
      answers.writeDraft(question, { for: choice, text: reason?.text ?? "" });
      return;
    }
    const sent = await answers.sendAnswer(question, choice);
    if (sent && sent.outcome !== "recorded" && sent.outcome !== "blocked")
      reportFailure(mNow(answerStatus[sent.outcome]), sent.result);
  };
  return (
    <Card tone="input">
      {props.inline === true ? null : (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text fontSize={12} fontWeight="medium" color={theme.warningForeground}>
            {m(msg({ context: "workflow run status: it waits on a person" })`Needs you`)}
          </Text>
          <RelativeTimeText
            timestamp={question.askedAt}
            sentence={askedAgo}
            fontSize={12}
            color={theme.muted}
          />
        </View>
      )}
      <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
        {view.title}
      </Text>
      {review !== null ? (
        <View layout={{ gap: 6 }}>
          {props.projectFolder === null ? null : (
            <ReviewProject environmentId={props.environmentId} folder={props.projectFolder} />
          )}
          <Text fontSize={14} color={theme.secondary}>
            {review.summary}
          </Text>
          {review.items.map((item) => (
            <Text key={item.id} fontSize={12} color={theme.foreground}>
              {item.pathSafe ? item.path : m(msg`[Unsafe path] ${{ path: item.path }}`)}
              {item.targetPath === undefined
                ? ""
                : item.targetPathSafe
                  ? ` -> ${item.targetPath}`
                  : m(msg` -> [Unsafe target] ${{ path: item.targetPath }}`)}
            </Text>
          ))}
          <WorkflowReviewChecks checks={review.checks} revisionHash={view.revisionHash} />
          <Text fontSize={12} fontWeight="medium" color={theme.warningForeground}>
            {m(msg("Inspect media on desktop before approving"))}
          </Text>
        </View>
      ) : view.body === null ? null : (
        <Text fontSize={14} color={theme.secondary}>
          {plain(view.body)}
        </Text>
      )}
      {view.links.map((link) => (
        <Button
          key={`${link.label}:${link.url}`}
          tone="text"
          label={link.label}
          onPress={() => openUrl(link.url)}
        />
      ))}
      <View layout={{ gap: 8, paddingTop: 4 }}>
        {view.choices.map((choice, index) => (
          <View key={choice.value} layout={{ gap: 4 }}>
            <Button
              label={choice.label ?? choice.value}
              tone={index === 0 ? "primary" : "secondary"}
              fullWidth
              disabled={!canAnswer || Boolean(choice.disabledReason)}
              onPress={() => void choose(choice)}
            />
            {choice.disabledReason ? (
              <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                {choice.disabledReason}
              </Text>
            ) : null}
            {choice.description === null ? null : (
              <Text fontSize={12} color={theme.muted}>
                {choice.description}
              </Text>
            )}
          </View>
        ))}
        {reason === null || !editable ? null : (
          <View layout={{ gap: 4 }}>
            <View
              layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
              style={{
                background: theme.inputBackground,
                borderColor: theme.inputBorder,
                cornerRadius: 12,
              }}
            >
              <TextInput
                key={answers.scope}
                ref={focusOnMount}
                defaultValue={reason.text}
                placeholder={m(msg("Why, in a sentence. It goes with whichever answer you pick."))}
                onTextChanged={(change) =>
                  answers.writeDraft(question, { for: reason.for, text: change.text })
                }
                layout={{ height: 44 }}
              />
            </View>
            {reason.text.trim() !== "" ? null : (
              <Text fontSize={12} color={theme.muted}>
                {m(msg`${{ choice: Answers.choiceLabel(question, reason.for) }} needs a reason.`)}
              </Text>
            )}
          </View>
        )}
        {note ? <AnswerNotes answers={answers} note={note} editable={editable} /> : null}
        {props.onOpenThread === null ? null : (
          <Button tone="text" label={m(msg("Ask the agent first"))} onPress={props.onOpenThread} />
        )}
      </View>
      {answers.canAnswer ? null : (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("This connection can read runs but not answer them."))}
        </Text>
      )}
    </Card>
  );
}

function ClosedNotes(props: {
  readonly answers: RunAnswers;
  readonly closed: readonly Answers.Note[];
  readonly collapsed: boolean;
  readonly onToggle: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ gap: 8 }}>
      <Button
        tone="text"
        label={props.collapsed ? m(msg("Show notes")) : m(msg("Hide notes"))}
        onPress={props.onToggle}
      />
      {props.collapsed
        ? null
        : props.closed.map((note) => (
            <Card key={Answers.questionKey(note.question)}>
              <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                {readWorkflowQuestion(note.question).title}
              </Text>
              <AnswerNotes answers={props.answers} note={note} />
            </Card>
          ))}
    </View>
  );
}

function RunBody(props: {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
  readonly answers: RunAnswers;
  readonly retained: ReactNode;
}) {
  const { environmentId, node, answers } = props;
  const { run } = node;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const sessionId = useWorkflowSessionId(environmentId);
  const subjectOpener = useWorkflowSubjectOpener(environmentId);
  const threadTarget = useWorkflowThreadTarget(environmentId);
  const openThread = useOpenWorkflowThread();
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  );
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const detailError =
    detailResult._tag === "Failure" ? workflowQueryError(detailResult.cause, m) : null;
  const canOperate = useAtomValue(
    serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const act = async (work: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    await work();
    acting.current = false;
    setBusy(false);
  };
  const target = { environmentId, input: { runId: run.runId } };
  const resumeRun = () =>
    act(async () =>
      reportFailure(
        mNow(msg("Could not resume the run")),
        await runAtomCommand(appAtomRegistry, serverEnvironment.resumeWorkflowRun, target, {
          reportFailure: false,
        }),
      ),
    );
  const cancelRun = () =>
    act(async () => {
      const choice = await showAlert(
        mNow(msg("Cancel this run?")),
        mNow(msg("Its agents stop and the run cannot be resumed.")),
        [
          { title: mNow(msg("Keep it")), style: "cancel" },
          { title: mNow(msg("Cancel run")), style: "destructive" },
        ],
      );
      if (choice !== 1) return;
      reportFailure(
        mNow(msg("Could not cancel the run")),
        await runAtomCommand(appAtomRegistry, serverEnvironment.cancelWorkflowRun, target, {
          reportFailure: false,
        }),
      );
    });
  const openSubject = run.subject === undefined ? null : subjectOpener(run.subject);
  const openStep = (step: string, title: string) =>
    navigation.push("WorkflowStep", { environmentId, runId: run.runId, step, title });

  const state = workflowRunState(node, m);
  const feed = detail === null ? null : workflowRunFeedOf(node, detail);
  const beats = (feed ?? []).flatMap((row) =>
    row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row],
  );
  const questionOf = (beat: WorkflowBeat) =>
    beat.kind === "ask" && beat.status === "running"
      ? (node.questions.find((question) => question.name === beat.name) ?? null)
      : null;
  const loose = workflowLooseQuestions(feed ?? [], node.questions);
  const question = (asked: WorkflowOpenQuestion, inline = false) => {
    const thread = asked.thread === null ? null : threadTarget(asked.thread);
    return (
      <QuestionCard
        inline={inline}
        key={Answers.questionKey(asked)}
        environmentId={environmentId}
        projectFolder={workflowRunProjectFolder(run)}
        question={asked}
        answers={answers}
        onOpenThread={
          thread === null ? null : () => openThread(thread, readWorkflowQuestion(asked).title)
        }
      />
    );
  };
  const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status);
  const pause = (
    <Card key="pause" tone="failed">
      <Text fontSize={14} fontWeight="medium" color={theme.danger}>
        {m(msg({ context: "workflow run status" })`Paused`)}
      </Text>
      <Text fontSize={14} color={theme.foreground}>
        {run.detail ?? m(msg("A step failed."))}
      </Text>
      <Text fontSize={12} color={theme.muted}>
        {run.retired
          ? m(msg("It cannot go on until its workflow version is registered again."))
          : run.resumesAt === null
            ? m(msg("It waits for you to resume it."))
            : m(msg("It tries again by itself, or resume it now."))}
      </Text>
      <Button
        label={m(msg("Resume now"))}
        tone="primary"
        disabled={busy || !canOperate || run.retired}
        onPress={() => void resumeRun()}
      />
    </Card>
  );
  const ended = run.endedAt !== null;
  // A list sends a large result cut short; the run itself has all of it.
  const resultLines = workflowResultLines(detail?.run.result ?? run.result);
  // A result worth showing says more than the last answer it may only repeat.
  const lastAnswer = beats.findLast((beat) => beat.kind === "ask" && beat.status === "completed");
  const answered = lastAnswer === undefined ? null : workflowAnswer(lastAnswer.result);
  const resultSaysMore =
    resultLines.length > 0 &&
    !(resultLines.length === 1 && answered !== null && resultLines[0]?.value === answered.choice);

  return (
    <ScrollPage lazy gap={12} paddingTop={12} paddingBottom={24} paddingHorizontal={16}>
      <View key="header" layout={{ gap: 4, paddingLeft: 4, paddingRight: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
          <Text fontSize={18} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
            {run.title}
          </Text>
          <Text fontSize={14} fontWeight="medium" color={workflowToneColor(theme, state.tone)}>
            {state.word}
          </Text>
        </View>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <WorkflowChip name={run.workflow} />
          <RelativeTimeText
            timestamp={run.startedAt}
            sentence={workflowStartedAgo(run.workflow)}
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          />
        </View>
        {run.subject === undefined ? null : (
          <Pressable
            onPress={() => openSubject?.()}
            layout={{ alignSelf: "flex-start", paddingTop: 4 }}
          >
            <Text
              fontSize={14}
              color={openSubject === null ? theme.secondary : theme.primaryText}
              numberOfLines={1}
              iosRenderer="label"
            >
              {workflowSubjectLine(run.subject)}
            </Text>
          </Pressable>
        )}
      </View>
      {feed === null ? (
        <>
          <Text key="loading" fontSize={14} color={theme.muted} layout={{ paddingLeft: 4 }}>
            {detailError ?? m(msg("Loading the run's steps…"))}
          </Text>
          {/* What waits on a person comes with the run, not its steps, so it stays answerable. */}
          {run.status === "paused" ? pause : null}
          {node.questions.map((asked) => question(asked))}
        </>
      ) : feed.length === 0 && run.status === "paused" && loose.length === 0 ? (
        // Paused before any step: the pause is all there is to say.
        pause
      ) : (
        <View key="timeline" layout={{ gap: 16 }}>
          <WorkflowTimeline
            rows={feed}
            node={node}
            sessionId={sessionId}
            question={questionOf}
            loose={loose}
            renderQuestion={(asked) => question(asked, true)}
            pausedAt={pausedAt}
            pause={pause}
            onOpenStep={openStep}
          />
          {ended && run.status === "completed" && resultSaysMore ? (
            <View layout={{ gap: 8 }}>
              <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
              <Facts
                facts={resultLines.flatMap((line) =>
                  line.label === null ? [] : [{ label: line.label, value: line.value }],
                )}
              />
              {resultLines
                .filter((line) => line.label === null)
                .map((line) => (
                  <Text key={line.value} fontSize={14} color={theme.foreground}>
                    {line.value}
                  </Text>
                ))}
            </View>
          ) : null}
        </View>
      )}
      {props.retained}
      {!ended && canOperate ? (
        <View key="cancel" layout={{ alignItems: "center" }}>
          <View>
            <Button
              tone="text"
              label={m(msg("Cancel run"))}
              disabled={busy}
              onPress={() => void cancelRun()}
            />
          </View>
        </View>
      ) : null}
    </ScrollPage>
  );
}

function CenteredMessage(props: { readonly children: ReactNode }) {
  const insets = useSafeArea("left", "right");
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingTop: 24,
        paddingBottom: 24,
        paddingLeft: insets.left + 24,
        paddingRight: insets.right + 24,
      }}
    >
      {props.children}
    </View>
  );
}

/** apps/mobile's WorkflowRunRouteScreen: one run, read from top to bottom. */
export function WorkflowRunScreen() {
  const theme = useTheme();
  const { environmentId, runId } = useRoute().params as DetailRoutes["WorkflowRun"];
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <RunContent key={`${environmentId}:${runId}`} environmentId={environmentId} runId={runId} />
    </View>
  );
}

function RunContent({
  environmentId,
  runId,
}: Pick<DetailRoutes["WorkflowRun"], "environmentId" | "runId">) {
  const theme = useTheme();
  const m = useMessages();
  const answers = useWorkflowAnswers(environmentId, runId);
  const [hidden, setHidden] = useState<readonly Answers.Note[]>([]);
  const liveResult = useAtomValue(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  // A run the list leaves out is read on its own: the list holds only the newest runs.
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const live = AsyncResult.getOrElse(liveResult, () => null);
  const lookingUp =
    live !== null &&
    !live.runs.some((run) => run.runId === runId) &&
    detailResult._tag === "Initial";
  const snapshot =
    live === null || lookingUp
      ? null
      : withWorkflowRun(
          live,
          AsyncResult.getOrElse(detailResult, () => null),
        );
  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
        ).find((candidate) => candidate.run.runId === runId);
  useLayoutEffect(() => {
    if (node !== undefined) answers.shown(node.questions);
  });
  const { closed, collapsed } = Answers.closedNotes(
    answers.notes,
    runId,
    node?.questions ?? [],
    hidden,
  );
  const retained =
    closed.length === 0 ? null : (
      <ClosedNotes
        key="notes"
        answers={answers}
        closed={closed}
        collapsed={collapsed}
        onToggle={() => setHidden(collapsed ? [] : closed)}
      />
    );
  if (node !== undefined) {
    return (
      <RunBody
        key={`${environmentId}:${runId}`}
        environmentId={environmentId}
        node={node}
        answers={answers}
        retained={retained}
      />
    );
  }

  const result = snapshot === null ? liveResult : detailResult;
  const error = result._tag === "Failure" ? workflowQueryError(result.cause, m) : null;
  const status = (
    <>
      <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
        {snapshot !== null
          ? m(msg("This run is not in the list"))
          : error === null
            ? m(msg("Loading the run…"))
            : m(msg("Could not load the run"))}
      </Text>
      <Text fontSize={14} color={theme.muted} textAlign="center">
        {error ??
          (snapshot === null
            ? m(msg("One moment."))
            : m(msg("It may be older than the runs this server still lists.")))}
      </Text>
    </>
  );
  if (!retained) return <CenteredMessage>{status}</CenteredMessage>;
  return (
    <ScrollPage lazy gap={12} paddingTop={12} paddingBottom={24} paddingHorizontal={16}>
      <Card key="status">{status}</Card>
      {retained}
    </ScrollPage>
  );
}
