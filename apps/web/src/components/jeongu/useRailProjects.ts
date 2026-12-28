import { labelProjects } from "@t3tools/client-runtime/state/project-grouping";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";

/**
 * Project groups with a label no two of them share. Its own hook so that a thread starting or
 * asking something, which the bar also reads, never relabels an unchanged project list.
 */
export function useRailProjects() {
  const groups = useSidebarProjectGroups();
  return { groups, labels: labelProjects(groups) };
}
