import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";

const PREFIX = "project-folder:";

/**
 * The panel, terminal and browser key of a project folder shown without a thread. A project keeps
 * its id when it moves, so the key names the folder too: sessions of the old one never carry over.
 */
export const projectFolderRef = (
  { environmentId, projectId }: ScopedProjectRef,
  workspaceRoot: string,
): ScopedThreadRef =>
  scopeThreadRef(
    environmentId,
    ThreadId.make(
      `${PREFIX}${encodeURIComponent(projectId)}:${encodeURIComponent(normalizeProjectPathForComparison(workspaceRoot))}`,
    ),
  );

/** Whether the ref is a project folder's key, so no thread stands behind it to load or reopen. */
export const isProjectFolderRef = (ref: ScopedThreadRef) => ref.threadId.startsWith(PREFIX);

export const projectFolderProjectId = (ref: ScopedThreadRef) =>
  decodeURIComponent(ref.threadId.slice(PREFIX.length).split(":", 1)[0] ?? "") as ProjectId;

/** Null unless the project is reachable and still uses the folder, so nothing launches elsewhere. */
export const projectFolderWorkspace = (
  ref: ScopedThreadRef,
  project: Pick<EnvironmentProject, "id" | "workspaceRoot" | "archivedAt"> | null,
  connected: boolean,
) =>
  connected &&
  project !== null &&
  !project.archivedAt &&
  projectFolderRef(
    { environmentId: ref.environmentId, projectId: project.id },
    project.workspaceRoot,
  ).threadId === ref.threadId
    ? { projectId: project.id, worktreePath: null }
    : null;
