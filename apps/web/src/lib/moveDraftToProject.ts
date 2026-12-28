import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { deriveLogicalProjectKeyFromSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { resolveBotProjectKey } from "../components/jeongu/botCheckout";
import { readGrouping } from "../components/jeongu/projectScope";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content, preparing images, pending keys or active dictation to
 * `project`. For an empty draft with none of these, the caller should open the project's own
 * draft to avoid replacing it and stranding browser tabs on it. With `scope`, the draft stays in
 * a Bot project, so load balancing cannot move it to another computer.
 */
export function moveDraftToProject(
  draftId: DraftId,
  project: EnvironmentProject,
  scope?: string,
): boolean {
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
  carryFanoutSelections(session, project.environmentId);
  store.setLogicalProjectDraftThreadId(
    resolveBotProjectKey(project, grouping, { includeUnlisted: true }) ??
      deriveLogicalProjectKeyFromSettings(project, grouping.settings),
    projectRef,
    draftId,
    scope === undefined ? {} : { environmentSelection: "manual", loadBalancedEnvironmentId: null },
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
