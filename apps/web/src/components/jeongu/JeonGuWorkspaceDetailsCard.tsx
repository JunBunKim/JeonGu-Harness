import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import {
  trimAsciiWhitespace,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsRef } from "@t3tools/contracts/git";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import {
  FolderGit2Icon,
  FolderIcon,
  GitBranchIcon,
  InfoIcon,
  MonitorIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { useEnvironmentSettings, useClientSettings } from "../../hooks/useSettings";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { useProject } from "../../state/entities";
import { useEnvironmentConnection, useEnvironmentPresentation } from "../../state/presentation";
import { usePaginatedBranches } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { BranchPicker, BranchPickerRefItem } from "../BranchPicker";
import {
  deriveLocalBranchNameFromRemoteRef,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
  toBranchActionErrorMessage,
} from "../BranchToolbar.logic";
import { OpenInPicker } from "../chat/OpenInPicker";
import { ThreadDetailsBlocks } from "../chat/ThreadDetailsBlocks";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsItemsMenuItems } from "../chat/ThreadDetailsItemsMenu";
import { ThreadDetailsMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { ThreadDetailsContext, ThreadDetailsUsage, UsageRow } from "../chat/ThreadDetailsUsage";
import {
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  type ThreadDetailsBlockId,
} from "../chat/threadDetailsItems";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { useProjectScriptEditing } from "../chat/useProjectScriptEditing";
import {
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LastInvokedScriptByProjectSchema,
} from "../ChatView.logic";
import GitActionsControl from "../GitActionsControl";
import ProjectScriptsControl from "../ProjectScriptsControl";
import { Button } from "../ui/button";
import { ComboboxTrigger } from "../ui/combobox";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { useJeonGuPanel } from "./jeonguPanelCoordination";
import {
  resolveQuotaAccount,
  workspaceLocks,
  type QuotaPreference,
  type WorkspaceAccess,
} from "./jeonguWorkspaceDetails.logic";

const NO_SOURCES: UsageLimitSourceSnapshots = [];
const NO_PREFERENCES: readonly QuotaPreference[] = [];
const DOCK_MIN_STAGE_WIDTH = 960;

function InfoRow({ icon: Icon, text }: { icon: typeof MonitorIcon; text: string }) {
  return (
    <SharedTooltipTrigger
      render={<div className={cn("flex items-center", THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS)} />}
      label={text}
      side="left"
    >
      <Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className="min-w-0 truncate">{text}</span>
    </SharedTooltipTrigger>
  );
}

function WorkspaceBranch(p: {
  environmentId: EnvironmentId;
  cwd: string;
  current: string | null;
  threadRef: ScopedThreadRef | null;
  lock: string | null;
}) {
  const { environmentId, cwd, current, threadRef, lock } = p;
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [switching, setSwitching] = useState(false);
  if (lock !== null && open) setOpen(false);
  const refresh = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  const switchRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const updateThread = useAtomCommand(threadEnvironment.updateMetadata, "thread metadata update");
  const branches = usePaginatedBranches(
    { environmentId, cwd: open ? cwd : null, query: sanitizeNewRefName(query) },
    messages,
  );
  const byName = new Map(branches.refs.map((ref) => [ref.name, ref]));
  const items = [...byName.keys()];
  const normalizedQuery = trimAsciiWhitespace(query).toLowerCase();
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) void refresh({ environmentId, input: { cwd } });
    else setQuery("");
  };
  // Git refuses a branch that another worktree has checked out.
  const isElsewhere = (ref: VcsRef) => !ref.current && Boolean(ref.worktreePath);
  const select = async (ref: VcsRef | undefined) => {
    if (!ref || lock !== null || switching || isElsewhere(ref)) return;
    onOpenChange(false);
    if (ref.current) return;
    setSwitching(true);
    const result = await switchRef({ environmentId, input: { cwd, refName: ref.name } });
    setSwitching(false);
    if (result._tag === "Success") {
      // The server follows branch changes only in worktrees, never in the project folder.
      if (threadRef)
        void updateThread({
          environmentId,
          input: {
            threadId: threadRef.threadId,
            branch: ref.isRemote
              ? (result.value.refName ??
                deriveLocalBranchNameFromRemoteRef(ref.name, ref.remoteName))
              : ref.name,
          },
        });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not switch to ${{ branch: ref.name }}`,
        description: toBranchActionErrorMessage(squashAtomCommandFailure(result), messages),
      }),
    );
  };
  const label = current ?? gt`Detached HEAD`;
  return (
    <BranchPicker
      items={items}
      filteredItems={items.filter((itemValue) =>
        shouldIncludeBranchPickerItem({
          itemValue,
          normalizedQuery,
          createBranchItemValue: null,
          checkoutPullRequestItemValue: null,
        }),
      )}
      value={current}
      query={query}
      onQueryChange={setQuery}
      open={open}
      onOpenChange={onOpenChange}
      onSelectItem={(name) => void select(byName.get(name))}
      hasNextPage={branches.data?.nextCursor != null}
      isFetchingNextPage={branches.isFetchingNextPage}
      onLoadNext={branches.loadNext}
      statusText={branches.error}
      isLoadingRefs={branches.isLoadingFirstPage}
      popupProps={{ align: "start", side: "bottom", className: "flex w-(--anchor-width) flex-col" }}
      renderItem={(name, index) => {
        const ref = byName.get(name);
        return ref ? (
          <BranchPickerRefItem
            branch={ref}
            projectCwd={cwd}
            index={index}
            disabled={isElsewhere(ref)}
            onClick={() => void select(ref)}
          />
        ) : null;
      }}
    >
      <ComboboxTrigger
        render={<ThreadDetailsControl part="select" />}
        className="max-w-full min-w-0"
        disabled={lock !== null || switching}
        aria-label={gt`Branch: ${{ branch: label }}`}
      >
        <GitBranchIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <MiddleTruncate value={label} className="flex-1" aria-hidden />
      </ComboboxTrigger>
    </BranchPicker>
  );
}

function WorkspaceScripts(p: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  cwd: string;
  locks: ReturnType<typeof workspaceLocks>;
  onRunScript: ((script: ProjectScript) => void) | undefined;
}) {
  const { environmentId, locks, onRunScript } = p;
  const gt = useGT();
  const m = useMessages();
  // As in thread details, a connection that cannot change scripts can still run them.
  const inert = (onRunScript ? locks.tools : locks.scripts) !== null;
  const [lastInvoked] = useLocalStorage(
    LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
    {},
    LastInvokedScriptByProjectSchema,
  );
  const project = useProject(scopeProjectRef(environmentId, p.projectId));
  const settings = useEnvironmentSettings(environmentId);
  const editing = useProjectScriptEditing({ environmentId, project, settings });
  const file = useT3ProjectFileState(environmentId, p.cwd);
  if (!project) return null;
  // A menu or editor opened before the lock stays open, so its actions have to check again.
  const unlessLocked =
    <A extends readonly unknown[], R>(run: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      if (locks.scripts === null) return run(...args);
      const title = m(locks.scripts);
      toastManager.add({ type: "error", title });
      return AsyncResult.failure<never, Error>(Cause.fail(new Error(title)));
    };
  const runScript = (script: ProjectScript) => {
    if (locks.tools === null) onRunScript?.(script);
    else toastManager.add({ type: "error", title: m(locks.tools) });
  };
  return (
    <div inert={inert} className={cn(inert && "opacity-64")}>
      <ProjectScriptsControl
        environmentId={environmentId}
        displayMode="panel"
        scripts={resolveProjectScripts(settings, project)}
        fileScripts={file.scripts}
        onActionsMenuOpen={file.refresh}
        preferredScriptId={lastInvoked[p.projectId] ?? null}
        onRunScript={onRunScript && runScript}
        runDisabledLabel={gt`Open a Code thread to run scripts.`}
        onAddScript={unlessLocked(editing.saveProjectScript)}
        onUpdateScript={unlessLocked(editing.updateProjectScript)}
        onDeleteScript={unlessLocked(editing.deleteProjectScript)}
      />
    </div>
  );
}

function WorkspaceUsage(p: {
  environmentId: EnvironmentId;
  connected: boolean;
  preferred: readonly QuotaPreference[];
  cwd: string | null;
}) {
  const gt = useGT();
  const { environmentId } = p;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const sources =
    useAtomValue(
      serverEnvironment.configValueAtom(environmentId),
      (config) => config?.usageLimitSources,
    ) ?? NO_SOURCES;
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const [picked, setPicked] = useState<string | null>(null);
  const { accounts, selected } = resolveQuotaAccount({
    providers: p.connected ? providers : EMPTY_SERVER_PROVIDERS,
    sources,
    now,
    preferred: p.preferred,
    picked,
  });
  if (!selected) {
    const reason = p.connected
      ? gt`No connected account on this computer reports usage limits.`
      : gt`This computer is offline.`;
    return (
      <ThreadDetailsSection
        headingId="jeongu-details-usage-heading"
        title={gt`Usage limits`}
        showHeading={false}
        data-thread-details-compact-rows
      >
        <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
          <UsageRow
            label={gt({ context: "usage limits row label" })`Limits`}
            fill={null}
            tone={null}
            value={gt`Unavailable`}
            description={[reason]}
            tooltip={<span className="text-foreground">{reason}</span>}
            opensUsage
          />
        </div>
      </ThreadDetailsSection>
    );
  }
  const { provider, model } = selected;
  return (
    <>
      {accounts.length > 1 && (
        <div className="px-2 pt-2">
          <Select value={provider.instanceId} onValueChange={setPicked}>
            <SelectTrigger size="xs" aria-label={gt`Usage account`}>
              <SelectValue>{resolveProviderInstanceDisplayName(provider)}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {accounts.map((account) => (
                <SelectItem key={account.instanceId} value={account.instanceId}>
                  {resolveProviderInstanceDisplayName(account)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      )}
      <ThreadDetailsUsage
        environmentId={environmentId}
        providerInstanceId={provider.instanceId}
        model={model}
        sources={sources}
        cwd={p.cwd}
      />
    </>
  );
}

function CheckoutBlocks(p: {
  environmentId: EnvironmentId;
  project: { id: ProjectId; root: string };
  cwd: string;
  connected: boolean;
  threadRef: ScopedThreadRef | null;
  locks: ReturnType<typeof workspaceLocks>;
  onRunScript: JeonGuWorkspaceDetails["onRunScript"];
  onOpenChanges: JeonGuWorkspaceDetails["onOpenChanges"];
  children: (blocks: Partial<Record<ThreadDetailsBlockId, ReactNode>>) => ReactNode;
}) {
  const { environmentId, cwd, locks } = p;
  const gt = useGT();
  const m = useMessages();
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const project = useProject(scopeProjectRef(environmentId, p.project.id));
  // The server may pull a checkout whose remote it reads, so a locked one shows local status only.
  const status = useEnvironmentQuery(
    vcsEnvironment.status({
      environmentId,
      input: { cwd, includeRemote: locks.sourceControl === null },
    }),
  );
  const editors = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.availableEditors,
  );
  const keybindings =
    useAtomValue(
      serverEnvironment.configValueAtom(environmentId),
      (config) => config?.keybindings,
    ) ?? DEFAULT_RESOLVED_KEYBINDINGS;
  const isRepo = status.data?.isRepo ?? true;
  // As in thread details, a plain folder that tracks repositories is not asked to become one.
  const offersGit = isRepo || !project?.trackedFolders?.length;
  return p.children({
    workspace: visible.workspace && (
      <InfoRow
        icon={cwd === p.project.root ? FolderIcon : FolderGit2Icon}
        text={
          cwd === p.project.root
            ? gt`Local checkout`
            : gt({ context: "checkout in its own git worktree" })`Worktree`
        }
      />
    ),
    openIn: visible.openIn && p.connected && (
      <OpenInPicker
        openFavoriteEditorShortcutLabel={shortcutLabelForCommand(
          keybindings,
          "editor.openFavorite",
        )}
        environmentId={environmentId}
        availableEditors={editors ?? []}
        openInCwd={cwd}
        displayMode="panel"
      />
    ),
    scripts: visible.scripts && (
      <WorkspaceScripts
        environmentId={environmentId}
        projectId={p.project.id}
        cwd={cwd}
        locks={locks}
        onRunScript={p.onRunScript}
      />
    ),
    branch: visible.branch && status.data?.isRepo && (
      <WorkspaceBranch
        environmentId={environmentId}
        cwd={cwd}
        current={status.data.refName}
        threadRef={p.threadRef}
        lock={locks.branch}
      />
    ),
    git: offersGit && (visible.gitActions || visible.changes) && (
      <GitActionsControl
        gitCwd={cwd}
        name={project?.title ?? cwd}
        activeThreadRef={p.threadRef}
        environmentId={environmentId}
        readOnlyReason={locks.sourceControl === null ? null : m(locks.sourceControl)}
        showActions={visible.gitActions}
        showChanges={visible.changes}
        {...(p.onOpenChanges && locks.tools === null ? { onOpenChanges: p.onOpenChanges } : {})}
      />
    ),
  });
}

export interface JeonGuWorkspaceDetails {
  readonly status: WorkspaceAccess["status"];
  readonly environmentId: EnvironmentId | null;
  /** Absent where no project checkout is open, which leaves the computer and its accounts. */
  readonly project?: { readonly id: ProjectId; readonly root: string };
  /** The folder work happens in; null until the inspected thread says which. */
  readonly cwd?: string | null;
  /** The bot's current thread, which Git actions then belong to. */
  readonly threadRef?: ScopedThreadRef | null;
  readonly historical?: boolean;
  /** Why `cwd` is unknown although the bot has a thread. */
  readonly checkoutLock?: string | null;
  readonly preferred?: readonly QuotaPreference[];
  /** Only for an inspected live thread. */
  readonly context?:
    | {
        readonly usage: ContextWindowSnapshot;
        readonly providerInstanceId: ProviderInstanceId;
      }
    | null
    | undefined;
  /** Runs a script in the page's terminal drawer; without it scripts can only be edited. */
  readonly onRunScript?: ((script: ProjectScript) => void) | undefined;
  /** Opens the checkout's diff. */
  readonly onOpenChanges?: (() => void) | undefined;
}

/** Thread details for a Bot page, which may have a checkout but no thread. */
export function JeonGuWorkspaceDetailsCard(p: JeonGuWorkspaceDetails) {
  const { status, environmentId, project, cwd = null, preferred = NO_PREFERENCES } = p;
  const gt = useGT();
  const m = useMessages();
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const host = useEnvironmentPresentation(environmentId).presentation?.entry.target.label;
  const connected =
    useEnvironmentConnection(environmentId).connection?.phase === "connected" &&
    environmentId !== null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const locks = workspaceLocks({
    status,
    connected,
    historical: p.historical ?? false,
    checkoutLock: p.checkoutLock ?? null,
    canOperateThread: !p.threadRef || canOperate,
    canWriteSourceControl: useEnvironmentScope(environmentId, AuthSourceControlWriteScope),
    canWriteSettings: useEnvironmentScope(environmentId, AuthSettingsWriteScope),
  });
  const hostText =
    status === "choose"
      ? gt`Choose a computer`
      : environmentId === null
        ? gt({ context: "status of a bot's computer" })`Disconnected`
        : connected
          ? (host ?? environmentId)
          : gt`${{ computer: host ?? environmentId }} · Disconnected`;
  const render = (checkout: Partial<Record<ThreadDetailsBlockId, ReactNode>>) => {
    const own: typeof checkout = {
      environment: visible.environment && <InfoRow icon={MonitorIcon} text={hostText} />,
      usage: environmentId !== null && visible.usage && (
        <WorkspaceUsage
          key={environmentId}
          environmentId={environmentId}
          connected={connected}
          preferred={preferred}
          cwd={cwd}
        />
      ),
      context: environmentId !== null && p.context && visible.context && (
        <ThreadDetailsContext environmentId={environmentId} {...p.context} />
      ),
      machineLoad: environmentId !== null && visible.machineLoad && (
        <ThreadDetailsMachineLoad environmentId={environmentId} />
      ),
    };
    const blocks = Object.fromEntries(
      order.map((id) => [id, own[id] || checkout[id] || null]),
    ) as Record<ThreadDetailsBlockId, ReactNode>;
    if (order.every((id) => blocks[id] === null))
      return (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          <T>Nothing is set to show here. Turn items on under “Choose what to show”.</T>
        </p>
      );
    return <ThreadDetailsBlocks order={order} blocks={blocks} />;
  };
  const hints = project
    ? [...new Set([locks.sourceControl, locks.branch, locks.scripts])].filter(
        (hint) => hint !== null,
      )
    : [];
  return (
    <div
      data-jeongu-workspace-details
      className="dropdown-glass isolate max-h-full overflow-y-auto rounded-2xl"
    >
      {hints.map((hint) => (
        <p key={hint} role="note" className="flex gap-2 px-4 pt-3 text-xs text-muted-foreground">
          <InfoIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          {m(hint)}
        </p>
      ))}
      {project && environmentId !== null && cwd !== null ? (
        <CheckoutBlocks
          key={`${environmentId}:${cwd}`}
          environmentId={environmentId}
          project={project}
          cwd={cwd}
          connected={connected}
          threadRef={p.threadRef ?? null}
          locks={locks}
          onRunScript={p.onRunScript}
          onOpenChanges={p.onOpenChanges}
        >
          {render}
        </CheckoutBlocks>
      ) : (
        render({})
      )}
      <div className="border-t border-border/65 p-2">
        <Menu>
          <MenuTrigger render={<ThreadDetailsControl part="row" tone="muted" />}>
            <SlidersHorizontalIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
              <T>Choose what to show</T>
            </span>
          </MenuTrigger>
          <MenuPopup align="start" side="bottom">
            <ThreadDetailsItemsMenuItems />
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}

/** Docks the card beside the page while there is room and the panel is closed. */
export function useJeonGuDetails(
  panel: Pick<ReturnType<typeof useJeonGuPanel>, "open" | "containerWidth">,
  canDock: boolean,
) {
  const [wanted, setWanted] = useLocalStorage("t3code:jeongu-details-docked", true, Schema.Boolean);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const fits = canDock && !panel.open && panel.containerWidth >= DOCK_MIN_STAGE_WIDTH;
  return {
    anchor,
    setAnchor,
    fits,
    docked: fits && wanted,
    panelOpen: panel.open,
    setDocked: setWanted,
  };
}

/** The full-width line the popover hangs from, above the content it may cover. */
export function JeonGuDetailsAnchor({
  onChange,
}: {
  readonly onChange: (anchor: HTMLDivElement | null) => void;
}) {
  return <div ref={onChange} />;
}

/** Shows and hides the docked card, or opens it as a popover under `anchor` when it can't dock. */
export function JeonGuDetailsButton(p: {
  readonly anchor: HTMLDivElement | null;
  readonly fits: boolean;
  readonly docked: boolean;
  readonly panelOpen: boolean;
  readonly setDocked: (docked: boolean) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const label = gt({ context: "button that shows workspace details" })`Details`;
  if (p.fits)
    return (
      <Button
        size="xs"
        variant="outline"
        aria-pressed={p.docked}
        onClick={() => p.setDocked(!p.docked)}
      >
        {label}
      </Button>
    );
  return (
    // Remounted when the panel opens or closes, so an open popover never ends up over the panel.
    <Popover key={String(p.panelOpen)}>
      <PopoverTrigger render={<Button size="xs" variant="outline" />}>{label}</PopoverTrigger>
      <PopoverPopup
        anchor={p.anchor}
        side="bottom"
        align="end"
        collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
        variant="panel"
        padding="none"
        aria-label={gt`Workspace details`}
      >
        <div className="max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))] overflow-y-auto rounded-2xl">
          {p.children}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function JeonGuDetailsDock({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <aside
      aria-label={gt`Workspace details`}
      className="min-h-0 w-(--thread-details-panel-width) shrink-0 py-3 pe-3"
    >
      {children}
    </aside>
  );
}
