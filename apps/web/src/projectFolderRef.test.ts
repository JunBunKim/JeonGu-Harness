import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  projectFolderProjectId,
  projectFolderRef,
  projectFolderWorkspace,
} from "./projectFolderRef";

const project = { id: ProjectId.make("project:a"), workspaceRoot: "C:/work/a", archivedAt: null };
const ref = projectFolderRef(
  { environmentId: EnvironmentId.make("env"), projectId: project.id },
  project.workspaceRoot,
);

it("gives a project folder's sessions a workspace only while the project uses that folder", () => {
  expect(projectFolderProjectId(ref)).toBe(project.id);
  expect(projectFolderWorkspace(ref, project, true)).toEqual({
    projectId: project.id,
    worktreePath: null,
  });
  expect(projectFolderWorkspace(ref, { ...project, workspaceRoot: "C:/work/b" }, true)).toBeNull();
  expect(projectFolderWorkspace(ref, project, false)).toBeNull();
  expect(projectFolderWorkspace(ref, { ...project, archivedAt: "2026-01-01" }, true)).toBeNull();
  expect(projectFolderWorkspace(ref, null, true)).toBeNull();
});
