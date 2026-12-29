import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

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
    /** A module whose components draw nothing and whose hooks report nothing. */
    empty: (...names: ReadonlyArray<string>) =>
      Object.fromEntries(names.map((name) => [name, () => null])),
    passThrough: ({ children }: { children?: ReactNode }) => children,
  };
});

function useSnapshot(): Snapshot {
  return useSyncExternalStore(harness.subscribe, () => harness.state.snapshot!);
}

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Keyboard: { dismiss: () => undefined },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: (props: { children: ReactNode; accessibilityLabel: string; onPress: () => void }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => harness.presentation },
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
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
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.checkout }));
vi.mock("../../state/entities", () => ({
  useProjects: () => useSnapshot().projects,
  useChildThreadInputs: () => [],
  useEnvironmentServerConfig: () => null,
  useThreadReportedModelSelection: () => null,
}));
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
  useIsFocused: () => true,
  useFocusEffect: () => undefined,
}));

// ThreadDetailScreen's native bindings, app state and other cards. The screen itself, the host
// that shows it and the untrusted pill stay real.
vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  const useShared = (value: unknown) =>
    useState(() => ({ value, get: () => value, set: () => undefined }))[0];
  const animation = { duration: () => animation };
  return {
    default: { View: harness.passThrough, ScrollView: harness.passThrough },
    Easing: { out: () => undefined, cubic: undefined },
    FadeInDown: animation,
    FadeOut: animation,
    ReduceMotion: {},
    useAnimatedReaction: () => undefined,
    useAnimatedRef: () => null,
    useAnimatedStyle: () => undefined,
    useDerivedValue: () => useShared(0),
    useReducedMotion: () => false,
    useSharedValue: useShared,
  };
});
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: {},
  KeyboardStickyView: harness.passThrough,
  useKeyboardState: (select: (state: object) => unknown) => select({ isVisible: false, height: 0 }),
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
}));
vi.mock("react-native-worklets", () => ({ scheduleOnUI: () => undefined }));
vi.mock("expo-haptics", () => ({}));
vi.mock("@legendapp/list/keyboard", () => ({ useKeyboardScrollToEnd: () => ({}) }));
vi.mock("../../native/NativeLayoutObserver", () => harness.empty("NativeLayoutObserver"));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../../native/native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeColumnLayoutMetrics: () => null,
}));
vi.mock("../../components/ComposerSurface", () => ({ useComposerBottomInset: () => 0 }));
vi.mock("../../components/RenderErrorBoundary", () => ({
  RenderErrorBoundary: harness.passThrough,
}));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: harness.passThrough }));
vi.mock("../../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../lib/appState", () => ({ useAppActive: () => true }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/device", () => ({ useThreadDevicePreviewCount: () => 0 }));
vi.mock("../../state/edit-pending-thread-message", () => ({}));
vi.mock("../../state/acknowledged-thread-messages", () => ({}));
vi.mock("../../state/pending-thread-creation", () => ({}));
vi.mock("../../state/orchestration", async () => {
  const { Atom } = await import("effect/reactivity");
  const denied = Atom.make(false);
  return { orchestrationEnvironment: { forceStopThread: { permissionAtom: () => denied } } };
});
vi.mock("../../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})) };
});
vi.mock("../../state/preview", async () => {
  const { Atom } = await import("effect/reactivity");
  const theme = Atom.make(null);
  return {
    previewEnvironment: { htmlPreviewTheme: () => theme },
    useThreadServerBrowserTabCount: () => 0,
  };
});
vi.mock("../../state/queued-run-edit", () => ({}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const mentions = Atom.make([]);
  return { serverEnvironment: { skillMentionsAtom: () => mentions } };
});
vi.mock("../../state/session", () => ({ useEnvironmentScopeDenied: () => false }));
vi.mock("../../state/thread-composer-error", async () => {
  const { Atom } = await import("effect/reactivity");
  return { threadComposerErrorsAtom: Atom.make({}) };
});
vi.mock("../../state/threadOpens", () => ({ threadOpens: {} }));
vi.mock("@t3tools/client-runtime/state/thread-visits", async () => {
  const { Atom } = await import("effect/reactivity");
  const visit = Atom.make(null);
  return { createThreadVisitTracker: () => () => visit };
});
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const none = Atom.make(null);
  return {
    environmentThreadDetails: { latestForkTargetAtom: () => none },
    environmentThreadShells: {},
    threadEnvironment: {},
  };
});
vi.mock("../../state/use-composer-drafts", () => ({}));
vi.mock("../../state/use-thread-detail", () => ({ useQuietVisibleTurnItemsValue: () => false }));
vi.mock("../app-store/reviewPrompt", () => ({ reviewPrompt: {} }));
vi.mock("../browser/ThreadBrowserFloat", () => harness.empty("ThreadBrowserFloat"));
vi.mock("../layout/workspace/WorkspaceTabsContext", () => harness.empty("useWorkspaceTabs"));
vi.mock("../layout/workspace/useSystemWorkspaceTabBar", () =>
  harness.empty("useSidebarWorkspaceTabs"),
);
vi.mock("../layout/workspace-content-width", async () => {
  const { createContext } = await import("react");
  return {
    WorkspaceSettledContentWidthContext: createContext(null),
    useWorkspaceContentWidth: () => null,
    useWorkspaceSettledContentWidth: () => null,
  };
});
vi.mock("../read-aloud/ReadAloudBar", () => harness.empty("ReadAloudBar"));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light", themeVariables: {} }),
}));
vi.mock("../voice-input/VoiceInputProvider", () => ({ useGlobalVoiceInput: () => ({}) }));
vi.mock("./ChildThreadApprovals", () => harness.empty("ChildThreadApprovals"));
vi.mock("./ComposerErrorNotice", () => harness.empty("ComposerErrorNotice"));
vi.mock("./ComposerFeedback", () => harness.empty("ComposerFeedback"));
vi.mock("./ComposerPopoverHost", () => ({ ComposerPopoverHost: harness.passThrough }));
vi.mock("./ComposerQueuedEdit", () => harness.empty("ComposerQueuedEditBanner"));
vi.mock("./ComposerUsageLimits", () => harness.empty("ComposerUsageLimits"));
vi.mock("./FreshSessionNotice", () => harness.empty("FreshSessionNotice"));
vi.mock("./HtmlRenderWebView", () => harness.empty("useHtmlRenderTheme"));
vi.mock("./ManagedRuntimeModeNotice", () => harness.empty("ManagedRuntimeModeNotice"));
vi.mock("./McpServerIconsContext", () => ({ McpServerIconsProvider: harness.passThrough }));
vi.mock("./PendingApprovalCard", () => harness.empty("PendingApprovalCard"));
vi.mock("./PendingUserInputCard", () => harness.empty("PendingUserInputCard"));
vi.mock("./ProviderSubagentBar", () => harness.empty("ProviderSubagentBar"));
vi.mock("./ThreadAgentsSheet", () => ({
  useThreadHasSubagents: () => false,
  useThreadTurnSubagents: () => [],
}));
vi.mock("./ThreadComposer", () => ({
  COMPOSER_COLLAPSED_CHROME: 0,
  ThreadComposer: () => <textarea />,
}));
vi.mock("./ThreadCreationFailedCard", () => harness.empty("ThreadCreationFailedCard"));
vi.mock("./ThreadFeed", () => harness.empty("ThreadFeed"));
vi.mock("./ThreadGoalSheet", () => harness.empty("ThreadGoalSheet"));
vi.mock("./ThreadGuestShareBar", () => harness.empty("ThreadGuestShareBar"));
vi.mock("./ThreadHandoffCard", () => harness.empty("ThreadHandoffCard"));
vi.mock("./ThreadQueueControl", () => ({ useThreadQueuedCount: () => 0 }));
vi.mock("./ThreadSideChatsRow", () => harness.empty("ThreadSideChatsRow"));
vi.mock("./ThreadWorkspaceSheet", () => harness.empty("MissingWorkspaceCard"));
vi.mock("./UsageLimitRecoveryCard", () => harness.empty("UsageLimitRecoveryCard"));
vi.mock("./WorkspaceMutationIdProvider", () => ({
  WorkspaceMutationIdProvider: harness.passThrough,
}));
vi.mock("./floating-working-control", () => ({
  ...harness.empty("FloatingWorkingControl"),
  FLOATING_WORKING_CONTROL_COVERAGE: 0,
}));
vi.mock("./thread-context-divider", () => harness.empty("ThreadStatusLine"));
vi.mock("./thread-inspector-navigation", () => harness.empty("useOpenThreadInspector"));
vi.mock("./threadForkNavigation", () => ({}));
vi.mock("./threadStreamHaptics", async () => {
  const { Atom } = await import("effect/reactivity");
  const haptics = Atom.make(null);
  return { threadStreamHaptics: () => haptics };
});
vi.mock("./useForkFromRun", () => ({ useForkFromRun: () => ({ busy: false }) }));
vi.mock("./useOpenLinkedThread", () => harness.empty("useOpenLinkedThread"));

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as Dialog from "../../components/ui/Dialog";
import { NewTaskDraftRouteScreen } from "./NewTaskDraftRouteScreen";
import type { ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { draftThreadShell } from "./draft-thread-shell";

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

it("a chat shows its untrusted session without a header, opens its limits, and is unmarked otherwise", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { ThreadScreenBinding, ThreadScreenHost } =
    await vi.importActual<typeof import("./ThreadScreenHost")>("./ThreadScreenHost");
  const environmentId = EnvironmentId.make("env-1");
  const props = {
    environmentId,
    canOperateThread: true,
    selectedThread: draftThreadShell({
      environmentId,
      threadId: ThreadId.make("thread-1"),
      projectId: ProjectId.make("project-1"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    selectedThreadDetailRef: null,
    selectedThreadFeed: [],
    contentPresentation: { kind: "ready" },
    connectionStateLabel: "connected",
    connectionError: null,
    feedbackSubmissions: [],
    activePendingApproval: null,
    activePendingApprovals: [],
    activePendingUserInput: null,
    creationState: null,
    queuedRunEdit: null,
    composerDraftKey: null,
    queuedMessages: [],
    serverConfig: null,
  } as unknown as ThreadDetailScreenProps;
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const show = (phase: string, serverConfig: object) => {
    harness.presentation = Atom.make({ connection: { phase }, serverConfig });
    act(() =>
      root.render(
        <ThreadScreenHost key={`${phase}:${JSON.stringify(serverConfig)}`}>
          <ThreadScreenBinding {...props} header={null} />
        </ThreadScreenHost>,
      ),
    );
    // The chat can be written to, so what it shows is what someone sends with.
    expect(container.querySelector("textarea")).not.toBeNull();
  };
  const untrustedMode = { repositoryPath: "/audited/acme-site", worktreeSubmodulesLocked: "none" };

  show("connected", { untrustedMode });
  expect(container.textContent).toBe("Untrusted");
  const pill = container.querySelector("button")!;
  expect(pill.ariaLabel).toBe("Untrusted session");
  act(() => pill.click());
  const [title, message] = vi.mocked(Dialog.alert).mock.lastCall!;
  expect(title).toBe("Untrusted session");
  expect(message).toContain("accepts connections only from the computer it runs on");
  expect(message).toContain("/audited/acme-site");
  expect(message).toContain("Locked off (none)");

  show("connected", {});
  expect(container.textContent).toBe("");
  show("offline", { untrustedMode });
  expect(container.textContent).toBe("");
});
