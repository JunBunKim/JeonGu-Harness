import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:last-used-threads:v1";
const PROJECT_LIMIT = 200;
/** The thread last opened in each project, most recent first. */
const LastUsedThreads = Schema.Array(
  Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId, threadId: ThreadId }),
);

function readLastUsedThreads(): typeof LastUsedThreads.Type {
  try {
    return getLocalStorageItem(STORAGE_KEY, LastUsedThreads) ?? [];
  } catch {
    return [];
  }
}

const isSameProject = (left: ScopedProjectRef, right: ScopedProjectRef) =>
  left.environmentId === right.environmentId && left.projectId === right.projectId;

export function recordLastUsedThread(ref: ScopedThreadRef, projectId: ProjectId): void {
  const used = { ...ref, projectId };
  const others = readLastUsedThreads().filter((other) => !isSameProject(other, used));
  try {
    setLocalStorageItem(STORAGE_KEY, [used, ...others].slice(0, PROJECT_LIMIT), LastUsedThreads);
  } catch {
    // Without storage, a project opens its most recent thread.
  }
}

/** The thread last opened in any of these projects, or anywhere for null. It can be gone by now. */
export function readLastUsedThread(
  projects: ReadonlyArray<ScopedProjectRef> | null,
): ScopedThreadRef | null {
  const used = readLastUsedThreads().find(
    (each) => projects?.some((project) => isSameProject(project, each)) ?? true,
  );
  return used ? { environmentId: used.environmentId, threadId: used.threadId } : null;
}
