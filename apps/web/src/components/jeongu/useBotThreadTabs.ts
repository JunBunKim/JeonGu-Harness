import type { VcsStatusResult } from "@t3tools/contracts/git";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  filterNonRolledBackSubagentShells,
  hasAnyThreadSubagents,
  partitionProjectionSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  useDescendantSubagentShells,
  useQuietThreadShell,
  useReopenedRemoteTasks,
  useSubagentChildShellsComplete,
  useThreadOutline,
} from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { hasActiveFamilySubagents } from "../chat/threadSubagentsPanel.logic";
import { useSideChat } from "../chat/useSideChat";
import { threadPullRequestPanelTarget } from "../pullRequest/pullRequestDetail.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function reportBotWorkspaceError(message: string | null) {
  if (message !== null) toastManager.add(stackedThreadToast({ type: "error", title: message }));
}

/**
 * What the right panel offers beyond the folder's own tools. Linked items, subagents and side
 * chats belong to a thread, so a page that shows only a project folder has none of them.
 */
export function useBotThreadTabs(
  threadRef: ScopedThreadRef | null,
  project: EnvironmentProject | null,
  gitStatus: Pick<VcsStatusResult, "pr"> | null,
) {
  const shell = useQuietThreadShell(threadRef);
  const projection = useThreadOutline(threadRef)?.projection ?? null;
  const serverConfig = useEnvironment(threadRef?.environmentId ?? null)?.serverConfig ?? null;
  const canOperateThread = useEnvironmentScope(
    threadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const pullRequests = visibleThreadPullRequests(shell?.pullRequests ?? []);
  const repository = sourceControlClients.repositorySelector(project?.repositoryIdentity);
  const detected = gitStatus?.pr;
  const branchPullRequest =
    shell?.branchPullRequest ??
    (project !== null && repository !== null && detected?.state === "open"
      ? {
          projectId: project.id,
          repository,
          number: detected.number,
          url: detected.url,
        }
      : null);
  const linkedPullRequest = shell?.linkedPullRequest ?? null;

  const { eligible, rolledBackOnlyChildThreadIds } = partitionProjectionSubagents(projection);
  const childShells = filterNonRolledBackSubagentShells(
    useDescendantSubagentShells(threadRef),
    rolledBackOnlyChildThreadIds,
  );
  const childShellsComplete = useSubagentChildShellsComplete(threadRef);
  const reopenedRemoteTaskIds = useReopenedRemoteTasks(threadRef);
  const pendingSubagentTasks = (shell?.pendingBackgroundTasks ?? []).flatMap((task) =>
    task.kind === "subagent" ? [task] : [],
  );
  const runningSubagentCount = shell?.runningSubagentCount ?? 0;
  const requests = childShells.map(subagentRequest);

  const isSideChat = shell?.lineage.sideChat === true;
  const isSubagent =
    shell?.lineage.relationshipToParent === "subagent" || (shell?.delegatedFrom ?? null) !== null;
  const sideChatsOffered =
    shell !== null &&
    canOperateThread &&
    !isSideChat &&
    !isSubagent &&
    serverConfig?.environment.capabilities.sideChats === true;
  const sideChat = useSideChat({
    threadRef: sideChatsOffered ? threadRef : null,
    readSettings: () => ({
      runtimeMode: shell?.runtimeMode ?? "approval-required",
      modelSelection: shell?.modelSelection,
    }),
    onError: reportBotWorkspaceError,
  });

  return {
    pullRequests,
    linkedPullRequest,
    branchPullRequest,
    pullRequestTarget:
      project === null
        ? null
        : threadPullRequestPanelTarget({
            projectId: project.id,
            pullRequests,
            linkedPullRequest,
            branchPullRequest,
          }),
    linkedItemsAvailable: pullRequests.length > 0 || (shell?.issues?.length ?? 0) > 0,
    subagentsAvailable:
      threadRef !== null &&
      (pendingSubagentTasks.length > 0 ||
        runningSubagentCount > 0 ||
        hasAnyThreadSubagents({
          currentThreadId: threadRef.threadId,
          projection,
          shells: childShells,
          childShellsComplete,
        })),
    subagentsStatus: requests.includes("approval")
      ? ("approval" as const)
      : requests.includes("user_input")
        ? ("user_input" as const)
        : hasActiveFamilySubagents({
              projectedSubagents: eligible,
              pendingSubagentTasks,
              runningSubagentCount,
              childSubagentShells: childShells,
              reopenedRemoteTaskIds,
            })
          ? ("running" as const)
          : null,
    openSideChat: useStableCallback(() => void sideChat.open()),
    sideChatsOffered,
    sideChatWaitsForWorktree: orchestrationV2WorktreePending(
      shell?.worktreePath ?? null,
      projection?.runs ?? [],
    ),
  };
}
