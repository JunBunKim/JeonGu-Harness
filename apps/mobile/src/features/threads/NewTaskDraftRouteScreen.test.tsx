import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import type { AppBarProps } from "../../components/ui/AppBar.types";

interface Snapshot {
  readonly projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly id: string;
    readonly workspaceRoot: string;
  }>;
  readonly catalog: {
    readonly isLoadingConnections: boolean;
    readonly hasLoadedShellSnapshot: boolean;
    readonly hasConnectingEnvironment: boolean;
    readonly connectionError: string | null;
  };
}

const harness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state: { snapshot: Snapshot | null } = { snapshot: null };
  return {
    state,
    set(next: Snapshot) {
      state.snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    route: { key: "thread-route", name: "Thread", params: {} as object },
    reset: () => undefined,
    checkout: vi.fn(),
    draftProjectRefs: [] as unknown[],
    // Hook results stay stable across renders, as the real hooks' are. Only
    // main's screen reads these (see the main-comparison mocks below).
    layout: { deferThreadSelectionUntil: () => undefined },
    navigation: { goBack: () => undefined },
    preventContext: { preventedRoutes: {} },
    presentation: null as unknown,
  };
});

function useSnapshot(): Snapshot {
  return useSyncExternalStore(harness.subscribe, () => harness.state.snapshot!);
}

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({ actions = [] }: Pick<AppBarProps, "actions">) =>
    actions.map((action) => (
      <button
        key={action.accessibilityLabel}
        aria-label={action.accessibilityLabel}
        onClick={action.onPress}
      />
    )),
}));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useWorkspaceBackNavigation: () => () => undefined,
}));
vi.mock("./ThreadScreenHost", () => ({
  ThreadScreenFallback: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("./NewTaskDraftScreen", () => ({
  NewTaskDraftScreen: (props: { initialProjectRef: { branch?: string | null } }) => {
    harness.draftProjectRefs.push(props.initialProjectRef);
    return <p>draft on {props.initialProjectRef.branch}</p>;
  },
}));
vi.mock("./new-task-context-presentation", () => ({
  resolveNewTaskBranchWorktreePath: () => null,
}));
vi.mock("./new-task-flow-provider", () => ({
  useNewTaskFlow: () => harness,
}));
vi.mock("./checkout-new-task-branch", () => ({ checkoutNewTaskBranch: harness.checkout }));
// Main-comparison mocks: this screen no longer uses them, but main's screen
// did (deferThreadSelectionUntil, useAtomCommand, useNavigation). They stay so
// this test can run against main's screen and fail there for the right reason
// (a second checkout) instead of on an unmockable import.
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => harness.layout,
  useWorkspacePaneState: () => ({ panes: { auxiliaryPaneVisible: false, contentPaneWidth: 390 } }),
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(null);
  return { serverEnvironment: { configValueAtom: () => config } };
});
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => harness.presentation },
}));
vi.mock("../../state/shell", () => ({ shellEnvironment: { openInEditor: {} } }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../home/useThreadListActions", () => ({ useThreadListActions: () => ({}) }));
vi.mock("./CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("./ThreadGitControls", () => ({
  threadTerminalMenu: () => null,
  useThreadGitMenuDefinition: () => null,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.checkout }));
vi.mock("../../state/entities", () => ({ useProjects: () => useSnapshot().projects }));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({ state: useSnapshot().catalog }),
}));
vi.mock("./use-environment-projects-loading", () => ({
  useEnvironmentProjectsLoading: () => false,
}));
vi.mock("../../state/vcs", () => ({ vcsEnvironment: { readRefs: {}, switchRef: {} } }));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { goBack: () => ({ type: "GO_BACK" }) },
  createNavigationContainerRef: () => ({ current: null }),
  // Main-comparison only, like the mocks above.
  useNavigation: () => harness.navigation,
  useRoute: () => harness.route,
  usePreventRemove: () => undefined,
  usePreventRemoveContext: () => harness.preventContext,
}));

import * as Dialog from "../../components/ui/Dialog";
import { NewTaskDraftRouteScreen } from "./NewTaskDraftRouteScreen";
import { ThreadHeader } from "./ThreadHeader";

const project = { environmentId: "env-1", id: "project-1", workspaceRoot: "/repo" };
const connected: Snapshot["catalog"] = {
  isLoadingConnections: false,
  hasLoadedShellSnapshot: true,
  hasConnectingEnvironment: false,
  connectionError: null,
};

it("hands the draft screen the same project ref across re-renders", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.checkout.mockReset();
  harness.draftProjectRefs.length = 0;
  harness.checkout.mockResolvedValue(
    AsyncResult.success({ name: "other", current: true, isDefault: false, worktreePath: null }),
  );
  harness.set({ projects: [project], catalog: connected });
  const draft = { environmentId: "env-1", projectId: "project-1", branch: "other" };
  harness.route = { key: "stable-route", name: "Thread", params: { draft } };

  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() =>
    root.render(
      <NewTaskDraftRouteScreen
        route={{ key: "stable-route", name: "Thread", params: draft } as never}
      />,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toBe("draft on other"));

  // The draft screen re-applies its route project when this identity changes,
  // and that write re-renders the route; an unstable ref loops forever.
  act(() => harness.set({ projects: [{ ...project }], catalog: { ...connected } }));
  // A stable ref lets the compiled screen skip re-rendering the draft screen at all; an unstable
  // one re-renders it with a second ref.
  expect(new Set(harness.draftProjectRefs).size).toBe(1);
});

it("the chat header explains an untrusted session and stays unmarked otherwise", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const labels = (phase: string, serverConfig: object) => {
    harness.presentation = Atom.make({ connection: { phase }, serverConfig });
    act(() =>
      root.render(
        <ThreadHeader
          key={`${phase}:${JSON.stringify(serverConfig)}`}
          title="Thread"
          subtitle="Project"
          hasThreadCwd
          cwd={null}
          inspectorMode={null}
          onOpenFilesInspector={() => {}}
          gitControls={{ environmentId: "env-1", canOpenFiles: true } as never}
        />,
      ),
    );
    return [...container.querySelectorAll("button")].map((button) => button.ariaLabel);
  };
  const untrustedMode = { repositoryPath: "/audited/acme-site", worktreeSubmodulesLocked: "none" };

  expect(labels("connected", {})).toEqual(["Open files"]);
  expect(labels("offline", { untrustedMode })).toEqual(["Open files"]);
  expect(labels("connected", { untrustedMode })).toEqual(["Untrusted session", "Open files"]);

  act(() => container.querySelector("button")!.click());
  const [title, message] = vi.mocked(Dialog.alert).mock.lastCall!;
  expect(title).toBe("Untrusted session");
  expect(message).toContain("accepts connections only from the computer it runs on");
  expect(message).toContain("/audited/acme-site");
  expect(message).toContain("Locked off (none)");
});
