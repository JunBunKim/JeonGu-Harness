import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SafetyFloorSettingsError,
  type SafetyFloorDocumentsState,
  type ServerUntrustedModeState,
} from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode } from "react";
import { act, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { WorktreeTexts } from "./useWorktreeTexts";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    worktree: { texts: null as WorktreeTexts | null },
    selects: new Map<string, (id: string) => void>(),
    updateSettings: vi.fn(),
    setDocumentsWorkFolder: vi.fn(),
    alert: vi.fn(),
    // Re-renders the screen with changed targets, as a server config update does.
    targetsChanged: () => {},
    targets: [] as ReturnType<typeof environment>[],
    selectedEnvironments: null as ReturnType<typeof environment>[] | null,
    allEnvironments: null as ReturnType<typeof environment>[] | null,
    readOnly: new Set<string>(),
    projectSelected: false,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { canWrite?: () => boolean }) =>
    atom.canWrite?.() ?? AsyncResult.success({}),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerList", () => ({ IssueTrackerList: () => null }));
vi.mock("./components/SourceControlAccounts", () => ({ ProjectAccountSection: () => null }));
vi.mock("./components/VersionControlSection", () => ({ VersionControlSection: () => null }));
vi.mock("./components/SourceControlProviderList", () => ({
  SourceControlProviderList: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: {},
    settingsValueAtom: () => null,
    setDocumentsWorkFolder: {
      run: mocks.setDocumentsWorkFolder,
      permissionAtom: (environmentId: string) => ({
        canWrite: () => !mocks.readOnly.has(environmentId),
      }),
    },
  },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { run?: typeof mocks.setDocumentsWorkFolder }) =>
    command.run ?? mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Notice", () => ({
  Notice: ({ message }: { message: string }) => message,
}));
vi.mock("../../components/ui/ListInputRow", () => ({
  ListInputRow: (props: {
    label: string;
    value: string;
    disabled?: boolean;
    onChangeText: (text: string) => void;
  }) => (
    <input
      aria-label={props.label}
      value={props.value}
      disabled={props.disabled}
      onChange={(event) => props.onChangeText(event.target.value)}
    />
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button aria-label={props.label} disabled={props.disabled} onClick={props.onPress} />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/SourceControlWritingSections", () => ({
  SourceControlWritingSections: () => null,
}));
vi.mock("./components/SettingSwitch", () => ({ SettingSwitch: () => null }));
vi.mock("./components/SettingsSelectRow", () => ({ SettingsSelectRow: () => null }));
vi.mock("./InstructionsSheet", () => ({ InstructionsSheet: () => null }));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./components/StaleProposalCardsSection", () => ({
  StaleProposalCardsSection: () => null,
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: (props: {
    title?: string;
    footer?: string;
    problem?: string;
    children?: ReactNode;
  }) => (
    <section aria-label={props.title}>
      {props.children}
      {props.problem ? <p role="alert">{props.problem}</p> : null}
      <footer>{props.footer}</footer>
    </section>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ScopedSwitchRow", () => ({
  ScopedSwitchRow: (props: { label: string; state: { disabled: boolean } }) => (
    <button role="switch" disabled={props.state.disabled}>
      {props.label}
    </button>
  ),
}));
vi.mock("./ModelSetting", () => ({ ModelSettingRow: () => null }));
vi.mock("./TextSetting", () => ({ TextSettingRow: () => null, TextSettingSheet: () => null }));
vi.mock("./WorktreeSettings", () => ({
  BRANCH_NAMING_CHOICES: [{ mode: "custom", label: "Custom", description: "" }],
  BranchNamesSection: (props: { children: ReactNode; texts: WorktreeTexts }) => {
    mocks.worktree.texts = props.texts;
    return props.children;
  },
  WorktreeCleanupSection: () => null,
  WorktreeLocationRow: () => null,
}));
vi.mock("./components/SettingsSelectRow", () => ({
  SettingsSelectRow: (props: { label: string; onSelect: (id: string) => void }) => {
    mocks.selects.set(props.label, props.onSelect);
    return null;
  },
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => {
    [, mocks.targetsChanged] = useReducer((count: number) => count + 1, 0);
    return {
      allEnvironments: mocks.allEnvironments ?? mocks.selectedEnvironments ?? mocks.targets,
      selectedTargets: mocks.targets,
      selectedEnvironments: mocks.selectedEnvironments ?? mocks.targets,
      projectGroups: [
        {
          key: "project",
          label: "Project",
          members: mocks.targets.flatMap(({ environmentId }) =>
            ["project", "second-checkout"].map((id) => ({
              project: { environmentId, id, workspaceRoot: `/work/${id}` },
            })),
          ),
        },
      ],
      selectedProjectKey: mocks.projectSelected ? "project" : null,
    };
  },
}));

import {
  SettingsEnvironmentMaintenanceRouteScreen,
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string, displayUrl: string | null = null) {
  const documents: {
    documentsWorkFolder?: SafetyFloorDocumentsState;
    managedPolicy?: ManagedPolicySummary;
    untrustedMode?: ServerUntrustedModeState;
  } = {};
  return {
    environmentId,
    label,
    displayUrl,
    connection: { phase: "connected" },
    serverConfig: {
      ...documents,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        platform: {},
        capabilities: { projectSettingsOverrides: true, threadAutoSettlement: true },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.selectedEnvironments = null;
  mocks.allEnvironments = null;
  mocks.targetsChanged = () => {};
  mocks.projectSelected = false;
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
  mocks.setDocumentsWorkFolder.mockReset();
  mocks.setDocumentsWorkFolder.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("sends text saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    await act(async () => mocks.selects.get("Naming")!("custom"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("Use issue IDs."));
    act(() => mocks.worktree.texts!.save());
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  // regression: #18381 branch naming text saves when you leave the screen
  it("saves everything typed in one patch when the screen closes", async () => {
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    act(() => mocks.worktree.texts!.field("branchNamePrefix").setText("feat/"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("New rules."));
    await act(async () => root.unmount());
    root = createRoot(container);

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { branchNamePrefix: "feat/", branchNameInstructions: "New rules." } },
    });
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("distinguishes approvals for the same tool in two checkouts on one environment", async () => {
    const remote = environment("remote", "Remote");
    const approval = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const second = { ...approval, projectId: ProjectId.make("second-checkout") };
    remote.serverConfig.settings.codexMcpToolApprovals = [approval, second];
    mocks.targets = [environment("local", "Local"), remote];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="JeonGu tools, 2 always allowed"]',
    )!;
    expect(container.textContent).not.toContain("delegate_task");
    act(() => header.click());
    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke approval for delegate_task · /work/second-checkout · Codex · Remote"]',
    )!;
    await act(async () => revoke.click());

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [second] } },
    });
  });

  it("resets only visible approvals in one write per environment", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const delegate = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const schedule = { ...delegate, server: "t3-code", tool: "schedule_task" } as const;
    local.serverConfig.settings.codexMcpToolApprovals = [
      delegate,
      schedule,
      { ...delegate, projectId: ProjectId.make("another-project") },
    ];
    remote.serverConfig.settings.codexMcpToolApprovals = [schedule];
    mocks.targets = [local, remote];
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="JeonGu tools, 3 always allowed"]',
    )!;
    act(() => header.click());
    const reset = container.querySelector<HTMLButtonElement>('button[aria-label="Reset all"]')!;
    await act(async () => reset.click());
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { revokeCodexMcpToolApprovals: [delegate, schedule] } },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [schedule] } },
    });
  });
});

describe("Documents work folder", () => {
  // Beside an older server without the control, so its title has to say which server it changes.
  function show(
    documentsWorkFolder: string,
    status: SafetyFloorDocumentsState["status"] = "ok",
    managedPolicy?: ManagedPolicySummary,
  ) {
    const desk = environment("desk", "Desk");
    desk.serverConfig.documentsWorkFolder = { documentsWorkFolder, status };
    if (managedPolicy) desk.serverConfig.managedPolicy = managedPolicy;
    mocks.targets = [desk, environment("old", "Old server")];
    act(() => {
      root.render(<SettingsEnvironmentMaintenanceRouteScreen />);
      mocks.targetsChanged();
    });
  }
  const section = () =>
    container.querySelector('section[aria-label="Documents work folder · Desk"]')!;
  const field = () => section().querySelector("input")!;
  const button = (label: string) =>
    section().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const alertText = () => section().querySelector('[role="alert"]')?.textContent ?? null;
  const type = (text: string) =>
    act(() => {
      const input = field();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const press = (label: string) => act(async () => button(label).click());

  it("saves an edited folder once and turns the rule off", async () => {
    show("Work");
    expect(container.querySelectorAll('section[aria-label^="Documents work folder"]')).toHaveLength(
      1,
    );
    expect(field().value).toBe("Work");
    expect(button("Save").disabled).toBe(true);

    type("a/b");
    expect(alertText()).toMatch(/^Enter the name of one folder/);
    expect(button("Save").disabled).toBe(true);

    type(" Agents ");
    expect(alertText()).toBeNull();
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.setDocumentsWorkFolder.mockReturnValueOnce(pending.promise);
    act(() => {
      button("Save").click();
      button("Turn off").click();
    });
    expect(mocks.setDocumentsWorkFolder).toHaveBeenCalledExactlyOnceWith({
      environmentId: "desk",
      input: { documentsWorkFolder: "Agents" },
    });
    await act(async () => pending.resolve(AsyncResult.success(undefined)));
    show("Agents");
    expect(field().value).toBe("Agents");

    await press("Turn off");
    expect(mocks.setDocumentsWorkFolder).toHaveBeenLastCalledWith({
      environmentId: "desk",
      input: { documentsWorkFolder: "" },
    });
    show("");
    expect(button("Turn off").disabled).toBe(true);
  });

  it("shows why turning off failed beside an invalid draft", async () => {
    const failure = new SafetyFloorSettingsError({ reason: "not-saved" });
    mocks.setDocumentsWorkFolder.mockResolvedValue(AsyncResult.failure(Cause.fail(failure)));
    show("Work");
    type("a/b");
    await press("Turn off");
    expect(alertText()).toContain(failure.message);
    expect(alertText()).toContain("Enter the name of one folder");
    expect(field().value).toBe("a/b");
  });

  it("locks every control when managed or read-only", () => {
    const expectLocked = (reason: string) => {
      expect(section().textContent).toContain(reason);
      for (const control of [field(), button("Save"), button("Turn off")]) {
        expect(control.disabled).toBe(true);
      }
    };
    show("Work", "unconfirmed", {
      organization: "Acme",
      lockedSettings: [],
      limits: { documentsWorkFolderLocked: true },
    });
    expectLocked("Managed by Acme.");
    mocks.readOnly = new Set(["desk"]);
    show("Work", "unconfirmed");
    expectLocked("This connection can't change");
  });

  it("warns while unconfirmed and lets the same folder be saved again", async () => {
    show("Work", "unconfirmed");
    expect(section().textContent).toContain("protection fails closed");
    await press("Save");
    expect(mocks.setDocumentsWorkFolder).toHaveBeenCalledExactlyOnceWith({
      environmentId: "desk",
      input: { documentsWorkFolder: "Work" },
    });
    show("Work");
    expect(section().textContent).not.toContain("protection fails closed");
  });

  it("disambiguates duplicate names, labels partial online scopes, and hides for a project", () => {
    const devA = environment("env-a", "devbox", "https://a.example:3773");
    const devB = environment("env-b", "devbox", "https://b.example:3773");
    devA.serverConfig.documentsWorkFolder = { documentsWorkFolder: "WorkA", status: "ok" };
    devB.serverConfig.documentsWorkFolder = { documentsWorkFolder: "WorkB", status: "ok" };
    mocks.targets = [devA, devB];
    mocks.selectedEnvironments = [devA, devB];
    act(() => {
      root.render(<SettingsEnvironmentMaintenanceRouteScreen />);
      mocks.targetsChanged();
    });
    expect(
      container.querySelector(
        'section[aria-label="Documents work folder · devbox · a.example:3773"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        'section[aria-label="Documents work folder · devbox · b.example:3773"]',
      ),
    ).not.toBeNull();

    mocks.targets = [devA];
    mocks.selectedEnvironments = [devA];
    mocks.allEnvironments = [devA, devB];
    act(() => {
      root.render(<SettingsEnvironmentMaintenanceRouteScreen />);
      mocks.targetsChanged();
    });
    expect(
      container.querySelector(
        'section[aria-label="Documents work folder · devbox · a.example:3773"]',
      ),
    ).not.toBeNull();

    const desk = environment("desk", "Desk", "https://desk.example:3773");
    const laptop = environment("laptop", "Laptop", "https://laptop.example:3773");
    desk.serverConfig.documentsWorkFolder = { documentsWorkFolder: "DeskWork", status: "ok" };
    laptop.serverConfig.documentsWorkFolder = { documentsWorkFolder: "LaptopWork", status: "ok" };
    laptop.connection.phase = "offline";
    mocks.targets = [desk];
    mocks.selectedEnvironments = [desk, laptop];
    mocks.allEnvironments = [desk, laptop];
    act(() => {
      root.render(<SettingsEnvironmentMaintenanceRouteScreen />);
      mocks.targetsChanged();
    });
    expect(
      container.querySelector('section[aria-label="Documents work folder · Desk"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="Documents work folder · Laptop"]'),
    ).toBeNull();

    mocks.projectSelected = true;
    act(() => {
      root.render(<SettingsEnvironmentMaintenanceRouteScreen />);
      mocks.targetsChanged();
    });
    expect(container.querySelectorAll('section[aria-label^="Documents work folder"]')).toHaveLength(
      0,
    );
  });
});

describe("Untrusted session", () => {
  const sections = () => [
    ...container.querySelectorAll('section[aria-label^="Untrusted session"]'),
  ];
  const show = () =>
    act(() => {
      root.render(<SettingsEnvironmentMaintenanceRouteScreen />);
      mocks.targetsChanged();
    });

  it("names the audited repository and the submodule lock only for an untrusted server", () => {
    const desk = environment("desk", "Desk");
    mocks.targets = [desk, environment("normal", "Normal")];
    show();
    expect(sections()).toHaveLength(0);

    desk.serverConfig.untrustedMode = {
      repositoryPath: "/home/me/acme-site",
      worktreeSubmodulesLocked: "none",
    };
    show();
    expect(sections().map((section) => section.getAttribute("aria-label"))).toEqual([
      "Untrusted session · Desk",
    ]);
    expect(sections()[0]!.textContent).toContain("/home/me/acme-site");
    expect(sections()[0]!.textContent).toContain("Locked off (none)");
    expect(sections()[0]!.querySelector("button, input")).toBeNull();
  });
});
