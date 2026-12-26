// oxlint-disable effecttsgo/node-builtin-import -- link-safe folders, launch markers and pointers inside one project.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { BotTeamSettings } from "@t3tools/shared/botTeamSettings";
import * as Effect from "effect/Effect";

import { readLiveTeam } from "./botTeamAcceptanceStore.ts";
import { getFsErrorCode, isRoomDomainError, RoomDomainError } from "./workflowRoomLog.ts";
import { stagingFsInternals as S } from "./workflowStagingFs.ts";
import { parseJsonObject, readFullTextStrict, walkPath } from "./workflowTeamSetupScanFs.ts";

const fs = NodeFS.promises;
const MAX_DRAFT_FILES = 200;
const MAX_POINTER_HISTORY = 20;

/** Below the run's own folder, which holds the delivery log and check markers no Maker may write. */
export const roundDir = (runId: string, round: number) => `${S.STAGING}/${runId}/r${round}`;

const files = <A>(problem: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => (isRoomDomainError(cause) ? cause : new RoomDomainError({ problem, cause })),
  });

type Maker = BotTeamSettings["makers"][number];

/** The makers that may take work right now: still in `team/`, with a readable profile, not paused. */
export const readActiveMakers = (root: string, makers: ReadonlyArray<Maker>) =>
  files("Could not read the project's team folder.", async () => {
    const { bots } = await readLiveTeam(root);
    return makers
      .filter(({ id }) => bots[id] && bots[id].digest !== "unreadable" && !bots[id].paused)
      .map(({ id }) => id);
  });

export const makeRoundFolder = (root: string, runId: string, round: number) =>
  files("Could not make the folder for this draft.", () =>
    S.walk(root, roundDir(runId, round), "dmk"),
  ).pipe(Effect.asVoid);

/** Every file of a round, by its path in the project. A link is listed too, and sealing refuses it. */
export const listDraft = (root: string, runId: string, round: number) =>
  files("Could not read the draft's folder.", async () => {
    const folder = await S.walk(root, roundDir(runId, round), "dreq");
    const paths: Array<string> = [];
    const pending = [""];
    for (let rel = pending.pop(); rel !== undefined; rel = pending.pop())
      for (const entry of await fs.readdir(NodePath.join(folder, rel), { withFileTypes: true })) {
        (entry.isDirectory() ? pending : paths).push(`${rel}${rel && "/"}${entry.name}`);
        if (paths.length > MAX_DRAFT_FILES) return null;
      }
    return paths.toSorted();
  });

/**
 * True for the first caller only. The mark is on disk before the check starts, so a check that a
 * restart cut off is never run again by itself.
 */
export const claimCheckLaunch = (root: string, runId: string, round: number, attempt: number) =>
  files("Could not record that the check is starting.", async () => {
    const folder = await S.walk(root, `${S.STAGING}/${runId}`, "dreq");
    const mark = NodePath.join(folder, `.check-r${round}-a${attempt}`);
    try {
      await fs.writeFile(mark, "", { flag: "wx", flush: true });
      return true;
    } catch (error) {
      if (getFsErrorCode(error) === "EEXIST") return false;
      throw error;
    }
  });

interface BotThreadLink {
  readonly threadId: string;
  readonly environmentId: string;
  readonly runId: string;
  /** When the thread was launched. The newest launch is the bot's current thread. */
  readonly startedAt: string;
  readonly updatedAt: string;
}

const textOf = (value: unknown) => (typeof value === "string" ? value : null);

/**
 * Adds a thread to `team/<bot>/thread.json`. Clients read `current` and `history`. Missions end in
 * any order, so an older thread goes into the history and never takes the place of a newer one.
 */
export const linkBotThread = (projectRoot: string, botId: string, link: BotThreadLink) =>
  // Missions run side by side, and each reads the file before it writes it.
  S.withLockedRoot(
    () => S.safeRoot(projectRoot),
    "LINK_FAILED",
    botId,
    (root) =>
      S.wrapFs(
        async () => {
          const rel = `team/${botId}/thread.json`;
          // Retired meanwhile: its folder must not come back.
          if (!(await walkPath(root, `team/${botId}`, false)).exists) return;
          const { abs } = await walkPath(root, rel, false);
          const old = parseJsonObject(await readFullTextStrict(root, rel).catch(() => null)) ?? {};
          const { threadId, startedAt } = link;
          const [current, currentStart] = [textOf(old.current), textOf(old.startedAt)];
          const history = (Array.isArray(old.history) ? old.history : []).filter(
            (one) => one?.threadId !== threadId,
          );
          const isNewest = current === null || currentStart === null || startedAt >= currentStart;
          const past = isNewest
            ? { threadId: current, from: currentStart ?? textOf(old.updatedAt), to: startedAt }
            : { threadId, from: startedAt, to: currentStart };
          if (past.threadId !== null && current !== threadId)
            history.push({ ...past, reason: "New mission" });
          await S.writePtr(abs, {
            ...(isNewest ? { current: threadId, ...link } : old),
            history: history.slice(-MAX_POINTER_HISTORY),
          });
        },
        "LINK_FAILED",
        botId,
      ),
  );
