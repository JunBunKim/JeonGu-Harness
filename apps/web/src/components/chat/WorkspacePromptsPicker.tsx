import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  AgentToolsList,
  AgentToolsListInput,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import type { AsyncResult, Atom } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { findWorkspaceStarters, matchesSearch, resourceRows } from "./workspacePrompts";

const resourceKinds = {
  Skill: msg("Skill"),
  Plugin: msg("Plugin"),
  "T3 tool": msg("T3 tool"),
  "MCP connection": msg("MCP connection"),
  "Project script": msg("Project script"),
};

type CommandOf<C> = C extends AtomCommand<infer W, infer A, infer E> ? AtomCommand<W, A, E> : never;

/** What the picker asks the environment: its tools catalog, and a provider rescan. */
export interface WorkspacePromptsServer {
  readonly toolsList: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: AgentToolsListInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<AgentToolsList, unknown>>;
  readonly refreshProviders: CommandOf<typeof serverEnvironment.refreshProviders>;
}

const LIVE_WORKSPACE_PROMPTS_SERVER: WorkspacePromptsServer = {
  toolsList: serverEnvironment.toolsList,
  refreshProviders: serverEnvironment.refreshProviders,
};

interface PickerProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  projectName: string;
  cwd: string | null;
  checkWorkspaceSkills: () => void;
  provider: ProviderInstanceId;
  providerName: string;
  threadId: ThreadId | null;
  skills: readonly ServerProviderSkill[];
  scanning: boolean;
  onInsert: (text: string) => boolean;
  /** Defaults to the environment's own; tests pass their own. */
  server?: WorkspacePromptsServer;
}

export function WorkspacePromptsPicker(props: PickerProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const inserted = useRef(false);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          inserted.current = false;
          props.checkWorkspaceSkills();
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        aria-label={gt`Workspace prompts`}
        render={<Button type="button" size="sm" variant="ghost" />}
      >
        <SearchIcon aria-hidden className="size-4 sm:hidden" />
        <span className="hidden sm:inline">{gt`Workspace prompts`}</span>
      </PopoverTrigger>
      {open && (
        <PopoverPopup
          align="start"
          side="top"
          className="w-[min(26rem,90vw)]"
          finalFocus={() => !inserted.current}
        >
          <PickerContents
            {...props}
            onClose={() => {
              inserted.current = true;
              setOpen(false);
            }}
          />
        </PopoverPopup>
      )}
    </Popover>
  );
}

function PickerContents(props: PickerProps & { onClose: () => void }) {
  const gt = useGT();
  const resolve = useMessages();
  const [search, setSearch] = useState("");
  const [browse, setBrowse] = useState(false);
  const [notice, setNotice] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  // Set by Refresh only: an ordinary open reads cached reports and starts nothing.
  const [rereadRoots, setRereadRoots] = useState(false);
  const server = props.server ?? LIVE_WORKSPACE_PROMPTS_SERVER;
  const refreshProvider = useAtomCommand(server.refreshProviders, {
    reportFailure: false,
  });
  const input = {
    pickerProvider: props.provider,
    ...(props.threadId ? { threadId: props.threadId } : { projectId: props.projectId }),
    acrossProjects: true,
  };
  const inventory = useEnvironmentQuery(
    server.toolsList({ environmentId: props.environmentId, input }),
    resolve,
  );
  const reread = useEnvironmentQuery(
    rereadRoots
      ? server.toolsList({
          environmentId: props.environmentId,
          input: { ...input, refresh: true },
        })
      : null,
    resolve,
  );
  const { refresh } = inventory;
  async function refreshCatalog() {
    setRefreshing(true);
    try {
      // The selected provider rescans this folder; no other provider starts.
      if (props.cwd) {
        const result = await refreshProvider({
          environmentId: props.environmentId,
          input: {
            instanceId: props.provider,
            cwd: props.cwd,
            fresh: true,
            preservePeerSnapshots: true,
          },
        });
        setNotice(result._tag === "Success" ? "" : gt`Couldn't refresh this provider's catalog.`);
      }
      refresh();
      if (rereadRoots) reread.refresh();
      else setRereadRoots(true);
    } finally {
      setRefreshing(false);
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tool advertisements can change while this popover's RPC result is cached.
  useEffect(() => refresh(), [refresh]);
  const data = reread.data ?? inventory.data;
  const catalog = data?.catalog;
  const query = search.trim();
  const starters = findWorkspaceStarters(query, resolve);
  const resources =
    (browse || query) && data
      ? resourceRows(props.skills, data, resolve, {
          projectId: props.projectId,
          provider: props.provider,
          scanning: props.scanning,
        }).filter((row) =>
          matchesSearch(
            query,
            [resolve(resourceKinds[row.kind]), row.title, row.origin, row.detail, row.terms].join(
              " ",
            ),
          ),
        )
      : [];
  const gaps = catalog?.unreported ?? [];
  const gapText = [
    ...gaps.slice(0, 3).map((gap) => `${gap.projectName} (${gap.providerName ?? gap.providerId})`),
    ...(gaps.length > 3 ? [gt`${{ count: gaps.length - 3 }} more`] : []),
  ].join(", ");
  const firstElsewhere = resources.findIndex(
    (row) => row.route === "routed" || row.route === "read-only",
  );
  const rowClass =
    "block w-full rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-2";
  const routes = {
    direct: gt`Ready here`,
    routed: gt`Reference · inserts a routing request`,
    checking: gt`Checking…`,
    "read-only": gt`Reference · read-only`,
  };
  function insert(text: string) {
    if (props.onInsert(text)) props.onClose();
    else setNotice(gt`The draft changed. Open Workspace prompts again.`);
  }
  return (
    <div className="flex flex-col gap-2 p-2">
      <PopoverTitle>{gt`Workspace prompts`}</PopoverTitle>
      <div className="text-xs text-muted-foreground">
        {props.projectName} · {gt`Provider`}: {props.providerName}
      </div>
      <input
        aria-label={gt`Search workspace prompts and resources`}
        placeholder={gt`Search by task or name`}
        className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.preventDefault();
        }}
      />
      {!query && (
        <button
          type="button"
          className={rowClass}
          aria-expanded={browse}
          onClick={() => setBrowse(!browse)}
        >
          {gt`Browse skills, plugins and tools`}
        </button>
      )}
      <div className="max-h-[min(52vh,28rem)] overflow-y-auto text-sm">
        {(!browse || query) &&
          starters.map((row) => (
            <button
              key={row.title}
              className={rowClass}
              type="button"
              onClick={() => insert(row.prompt)}
            >
              <span className="block font-medium">{resolve(row.title)}</span>{" "}
              <span className="block text-xs text-muted-foreground">{resolve(row.detail)}</span>
            </button>
          ))}
        {(browse || query) && (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={refreshing || reread.isPending}
              onClick={refreshCatalog}
            >
              {gt`Refresh catalog`}
            </Button>
            <p className="px-2 text-xs text-muted-foreground" role="status">
              {props.scanning && gt`Refreshing workspace skills. `}
              {refreshing && gt`Refreshing the selected provider. `}
              {reread.isPending && gt`Re-reading registered project folders. `}
              {reread.error && gt`Couldn't re-read registered project folders. `}
              {data === null
                ? inventory.error
                  ? gt`Inventory unavailable. `
                  : gt`Reading inventory. `
                : inventory.isPending && !reread.isPending
                  ? gt`Updating catalog. `
                  : ""}
              {data !== null &&
                (catalog
                  ? gt`Every registered project on this environment. Only entries marked Ready here run in this thread. `
                  : gt`This server lists only this project's resources. `)}
              {catalog?.partial &&
                (gapText
                  ? gt`Incomplete, not reported yet: ${{ gaps: gapText }}. `
                  : gt`Catalog coverage is incomplete. `)}
              {data?.observedT3Tools?.length
                ? gt`T3 tools reflect the last lists advertised to this session. Deferred connections can expose more on request. `
                : gt`Live T3 tool list pending. `}
              {gt`Other plugin and provider tool coverage is unreported.`}
            </p>
            {data && !resources.length && !starters.length && (
              <p className="px-2 text-xs">{gt`No matching entries.`}</p>
            )}
            {resources.map((row, index) => {
              const prompt = row.prompt;
              const label = (
                <>
                  <span className="block font-medium">{row.title}</span>{" "}
                  <span className="block text-xs">
                    {resolve(resourceKinds[row.kind])} · {routes[row.route]}
                    {row.origin && ` · ${row.origin}`}
                  </span>{" "}
                  {row.detail && (
                    <span className="line-clamp-2 text-xs text-muted-foreground">{row.detail}</span>
                  )}
                </>
              );
              return (
                <div key={row.kind + row.id}>
                  {index === firstElsewhere && (
                    <p className="mt-2 px-2 text-xs font-medium text-muted-foreground">
                      {gt`Elsewhere on this environment`}
                    </p>
                  )}
                  {prompt === undefined ? (
                    <div className={`${rowClass} opacity-75 hover:bg-transparent`}>{label}</div>
                  ) : (
                    <button type="button" className={rowClass} onClick={() => insert(prompt)}>
                      {label}
                    </button>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>
      {notice && (
        <p className="text-xs" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
