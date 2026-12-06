import type {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { resourceRows, workspaceStarters } from "./workspacePrompts";

const resourceKinds = {
  Skill: msg("Skill"),
  Plugin: msg("Plugin"),
  "T3 tool": msg("T3 tool"),
  "MCP connection": msg("MCP connection"),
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
  const refreshProvider = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const inventory = useEnvironmentQuery(
    serverEnvironment.toolsList({
      environmentId: props.environmentId,
      input: {
        pickerProvider: props.provider,
        ...(props.threadId ? { threadId: props.threadId } : { projectId: props.projectId }),
      },
    }),
    resolve,
  );
  const { refresh } = inventory;
  async function refreshCatalog() {
    if (!props.cwd) return;
    setRefreshing(true);
    try {
      const result = await refreshProvider({
        environmentId: props.environmentId,
        input: { instanceId: props.provider, cwd: props.cwd, fresh: true },
      });
      if (result._tag === "Success") {
        setNotice("");
        refresh();
      } else {
        setNotice(gt`Couldn't refresh this provider's catalog.`);
      }
    } finally {
      setRefreshing(false);
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tool advertisements can change while this popover's RPC result is cached.
  useEffect(() => refresh(), [refresh]);
  const query = search.trim().toLowerCase();
  const words = query.split(/\s+/u);
  const matching = (text: string) => words.every((word) => text.toLowerCase().includes(word));
  const starters = workspaceStarters.filter((row) =>
    matching([resolve(row.title), row.terms, resolve(row.detail), row.prompt].join(" ")),
  );
  const resources =
    (browse || query) && inventory.data && !inventory.error
      ? resourceRows(props.skills, inventory.data, resolve).filter((row) =>
          matching(row.kind + " " + row.title + " " + row.detail),
        )
      : [];
  const rowClass =
    "block w-full rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-2";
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
      <div className="max-h-[min(52vh,28rem)] overflow-y-auto text-sm">
        {starters.map((row) => (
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
        {(browse || query) && (
          <>
            {props.cwd && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={refreshing}
                onClick={refreshCatalog}
              >
                {gt`Refresh catalog`}
              </Button>
            )}
            <p className="px-2 text-xs text-muted-foreground" role="status">
              {(props.scanning || refreshing) && gt`Refreshing workspace skills. `}
              {inventory.error
                ? gt`Inventory unavailable. `
                : inventory.data === null
                  ? gt`Reading inventory. `
                  : ""}
              {inventory.data?.observedT3Tools?.length
                ? gt`T3 tools reflect the last lists advertised to this session. Deferred connections can expose more on request. `
                : gt`Live T3 tool list pending. `}
              {gt`Other plugin and provider tool coverage is unreported.`}
            </p>
            {inventory.data && !inventory.error && !resources.length && !starters.length && (
              <p className="px-2 text-xs">{gt`No matching entries.`}</p>
            )}
            {resources.map((row) => (
              <button
                key={row.kind + row.id}
                type="button"
                className={rowClass}
                onClick={() => insert(row.prompt)}
              >
                <span className="block font-medium">{row.title}</span>{" "}
                <span className="line-clamp-2 text-xs text-muted-foreground">
                  {resolve(resourceKinds[row.kind])} · {row.detail}
                </span>
              </button>
            ))}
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
