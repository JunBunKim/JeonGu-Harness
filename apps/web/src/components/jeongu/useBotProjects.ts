import { labelProjects } from "@t3tools/client-runtime/state/project-grouping";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";

/**
 * Project groups with a label no two of them share. Its own hook so that live run counts, which
 * the callers also read, never relabel an unchanged project list.
 */
export function useBotProjects() {
  const groups = useSidebarProjectGroups();
  return { groups, labels: labelProjects(groups) };
}
