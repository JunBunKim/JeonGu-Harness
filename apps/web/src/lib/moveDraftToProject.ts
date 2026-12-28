import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { readGrouping } from "../components/jeongu/projectScope";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { buildPhysicalToLogicalProjectKeyMap } from "../sidebarProjectGrouping";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/** Whether `draftId` still exists and is still in the project `ref` names. */
export function isDraftInProject(draftId: DraftId, ref: ScopedProjectRef): boolean {
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  return session?.environmentId === ref.environmentId && session.projectId === ref.projectId;
}

/**
 * Moves an unsent draft with content, preparing images, pending keys or active dictation to
 * `project`. For an empty draft with none of these, the caller should open the project's own
 * draft to avoid replacing it and stranding browser tabs on it.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (session.environmentId !== project.environmentId &&
      pastedSecretReferenceFiles(draft?.prompt ?? "").length > 0) ||
    (!composerDraftHasUserContent(draft) &&
      countPreparingComposerImages(composerTargetKey(draftId)) === 0 &&
      !hasPendingKeys(composerTargetKey(draftId)) &&
      !hasActiveVoiceInput(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  const grouping = readGrouping(appAtomRegistry);
  // A project just added is not in the list yet.
  const isListed = grouping.projects.some(
    (p) => p.environmentId === project.environmentId && p.id === project.id,
  );
  const logicalKeys = buildPhysicalToLogicalProjectKeyMap({
    ...grouping,
    projects: isListed ? grouping.projects : [...grouping.projects, project],
  });
  carryFanoutSelections(session, project.environmentId);
  store.setLogicalProjectDraftThreadId(
    logicalKeys.get(derivePhysicalProjectKey(project)) ??
      deriveLogicalProjectKeyFromSettings(project, grouping.settings),
    projectRef,
    draftId,
  );
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
