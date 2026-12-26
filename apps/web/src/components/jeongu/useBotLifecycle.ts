/* oxlint-disable t3code/no-untranslated-copy -- JeonGu-only copy deferred per AGENTS.md */
import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const QUIET = { reportFailure: false };
const IDLE = { busy: null, error: null, note: null };
type State = Record<"busy" | "error" | "note", string | null>;

/** Pausing, retiring and restoring a project's Bots, one change at a time. */
export function useBotLifecycle(p: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  /** Reads the team again. A change that failed may still have moved files. */
  readonly onChanged: () => void;
}) {
  const { environmentId, projectId, onChanged } = p;
  const { setWorkflowBotPaused, retireWorkflowBot, restoreRetiredWorkflowBot } = serverEnvironment;
  const mayPause = useAtomValue(setWorkflowBotPaused.permissionAtom(environmentId));
  const mayRetire = useAtomValue(retireWorkflowBot.permissionAtom(environmentId));
  const mayRestore = useAtomValue(restoreRetiredWorkflowBot.permissionAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const pause = useAtomCommand(setWorkflowBotPaused, QUIET);
  const retire = useAtomCommand(retireWorkflowBot, QUIET);
  const restore = useAtomCommand(restoreRetiredWorkflowBot, QUIET);
  const running = useRef(false);
  const [state, setState] = useState<State>(IDLE);

  const change = async <A>(
    busy: string,
    send: () => Promise<AtomCommandResult<A, unknown>>,
    noteOf: (value: A) => string | null,
  ) => {
    if (running.current) return;
    running.current = true;
    setState({ ...IDLE, busy });
    const result = await send();
    running.current = false;
    if (result._tag === "Success") setState({ ...IDLE, note: noteOf(result.value) });
    else if (isAtomCommandInterrupted(result)) setState(IDLE);
    else setState({ ...IDLE, error: atomCommandFailureMessage(result) });
    onChanged();
  };

  const ready = projectId !== null && settings?.botsEnabled === true && state.busy === null;
  return {
    ...state,
    offReason:
      settings?.botsEnabled === false
        ? "Bots are off on this computer, so its team can't be changed. Turn them on in Settings → Labs."
        : null,
    canPause: ready && mayPause,
    canRetire: ready && mayRetire,
    canRestore: ready && mayRestore,
    setPaused: (botId: string, paused: boolean) =>
      projectId &&
      change(
        `pause:${botId}`,
        () => pause({ environmentId, input: { projectId, botId, paused } }),
        () => null,
      ),
    retire: async (botId: string, name: string) => {
      const question = `Retire ${name}?\nIt leaves the team and moves to the project's backup folder. You can restore it in Setup.`;
      if (projectId === null || !(await requestConfirmDialog(question))) return;
      await change(
        `retire:${botId}`,
        () => retire({ environmentId, input: { projectId, botId } }),
        ({ archivePath }) => `Retired ${name}. It is kept in ${archivePath}.`,
      );
    },
    restore: (archiveId: string, name: string) =>
      projectId &&
      change(
        `restore:${archiveId}`,
        () => restore({ environmentId, input: { projectId, archiveId } }),
        () => `Restored ${name}. Review and accept the team before its next mission.`,
      ),
  };
}
export type BotLifecycle = ReturnType<typeof useBotLifecycle>;
