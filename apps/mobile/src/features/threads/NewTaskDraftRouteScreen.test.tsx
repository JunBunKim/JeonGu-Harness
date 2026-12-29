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
    measure: () => null,
    ReduceMotion: {},
    useAnimatedReaction: () => undefined,
    useAnimatedRef: () => null,
    useAnimatedStyle: () => undefined,
    useDerivedValue: () => useShared(0),
    useReducedMotion: () => false,
    useSharedValue: useShared,
    withTiming: (value: unknown) => value,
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
vi.mock("../../components/ComposerSurface", () => ({ useComposerBottomInset: () => 0 }));
vi.mock("../../components/RenderErrorBoundary", () => ({
  RenderErrorBoundary: harness.passThrough,
}));
vi.mock("../../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../lib/appState", () => ({ useAppActive: () => true }));
vi.mock("../../state/device", () => ({ useThreadDevicePreviewCount: () => 0 }));
vi.mock("../../state/edit-pending-thread-message", () => ({}));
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
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const mentions = Atom.make([]);
  return { serverEnvironment: { skillMentionsAtom: () => mentions } };
});
vi.mock("../../state/session", () => ({ useEnvironmentScopeDenied: () => false }));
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
vi.mock("../../state/use-thread-detail", () => ({ useQuietVisibleTurnItemsValue: () => false }));
vi.mock("../app-store/reviewPrompt", () => ({ reviewPrompt: {} }));
vi.mock("../browser/ThreadBrowserFloat", () => harness.empty("ThreadBrowserFloat"));
vi.mock("../layout/workspace/useSystemWorkspaceTabBar", () =>
  harness.empty("useSidebarWorkspaceTabs"),
);
vi.mock("../read-aloud/ReadAloudBar", () => harness.empty("ReadAloudBar"));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light", themeVariables: {} }),
}));
vi.mock("../voice-input/VoiceInputProvider", () => ({ useGlobalVoiceInput: () => ({}) }));
vi.mock("./ChildThreadApprovals", () => harness.empty("ChildThreadApprovals"));
vi.mock("./ComposerErrorNotice", () => harness.empty("ComposerErrorNotice"));
vi.mock("./ComposerFeedback", () => harness.empty("ComposerFeedback"));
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
vi.mock("./floating-working-control", () => ({
  ...harness.empty("FloatingWorkingControl"),
  FLOATING_WORKING_CONTROL_COVERAGE: 0,
}));
vi.mock("./thread-context-divider", () => harness.empty("ThreadStatusLine"));
vi.mock("./thread-inspector-navigation", () => harness.empty("useOpenThreadInspector"));
vi.mock("./useForkFromRun", () => ({ useForkFromRun: () => ({ busy: false }) }));
vi.mock("./useOpenLinkedThread", () => harness.empty("useOpenLinkedThread"));

import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerConfig } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";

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

const decodeServerConfig = Schema.decodeSync(ServerConfig);
const serverConfig = (untrustedMode?: ServerConfig["untrustedMode"]) =>
  decodeServerConfig({
    environment: {
      environmentId: "env-1",
      label: "Desk",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/audited/acme-site",
    keybindingsConfigPath: "/tmp/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      },
    ],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/tmp/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
    ...(untrustedMode ? { untrustedMode } : {}),
  });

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
    connectionError: null,
    feedbackSubmissions: [],
    activePendingApproval: null,
    activePendingApprovals: [],
    activePendingUserInput: null,
    creationState: null,
    queuedRunEdit: null,
    composerDraftKey: null,
    queuedMessages: [],
  } as unknown as ThreadDetailScreenProps;
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  // The screen's props and the environment's presentation describe the same server, as in the app.
  const show = (
    phase: EnvironmentConnectionPhase,
    untrustedMode?: ServerConfig["untrustedMode"],
  ) => {
    const config = serverConfig(untrustedMode);
    harness.presentation = Atom.make({ connection: { phase }, serverConfig: config });
    act(() =>
      root.render(
        <ThreadScreenHost key={`${phase}:${untrustedMode !== undefined}`}>
          <ThreadScreenBinding
            {...props}
            connectionStateLabel={phase}
            serverConfig={config}
            header={null}
          />
        </ThreadScreenHost>,
      ),
    );
    // The chat can be written to, so what it shows is what someone sends with.
    expect(container.querySelector("textarea")).not.toBeNull();
    return container.querySelector<HTMLButtonElement>('button[aria-label="Untrusted session"]');
  };
  const untrustedMode = {
    repositoryPath: "/audited/acme-site",
    worktreeSubmodulesLocked: "none",
  } as const;

  const warning = show("connected", untrustedMode);
  expect(warning, "the chat shows its untrusted warning").not.toBeNull();
  expect(warning!.textContent).toContain("Untrusted");
  act(() => warning!.click());
  const [title, message] = vi.mocked(Dialog.alert).mock.lastCall!;
  expect(title).toBe("Untrusted session");
  expect(message).toContain("accepts connections only from the computer it runs on");
  expect(message).toContain("/audited/acme-site");
  expect(message).toContain("Locked off (none)");

  expect(show("connected")).toBeNull();
  expect(show("offline", untrustedMode)).toBeNull();
});
