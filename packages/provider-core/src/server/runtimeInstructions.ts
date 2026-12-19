import type { AgentFeedbackMode } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** None while agent feedback is off, so users who never opt in pay no context for it. */
const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Omit model and effort when the harness can change them without resending this text. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  return [linked + feedback, ...(workspace === "" ? [] : [workspace])].join("\n\n");
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}

const GIT_REMOTE_OR_INCLUDE_RE = /^\s*\[(?:remote\s+"[^"]+"|include(?:if\s+"[^"]+")?)\]/im;
const GITDIR_POINTER_RE = /^gitdir:\s*(.+)$/im;

// Shares cwdHasGitRemote's enclosing span so per-folder checks stay untraced.
const directoryHasGitRemote = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  dirPath: string,
) {
  const read = (target: string) => fs.readFileString(target).pipe(Effect.option);
  const stat = yield* fs.stat(dirPath).pipe(Effect.option);
  // Keep PR-linking instructions for missing/synthetic paths (e.g. "/workspace" in unit tests).
  if (Option.isNone(stat) || stat.value.type !== "Directory") return true;

  for (let current = path.resolve(dirPath); ;) {
    const dotGit = path.join(current, ".git");
    const dotGitStat = yield* fs.stat(dotGit).pipe(Effect.option);
    if (Option.isSome(dotGitStat)) {
      let gitDir = dotGit;
      if (dotGitStat.value.type === "File") {
        const pointer = yield* read(dotGit);
        const target = Option.isSome(pointer)
          ? GITDIR_POINTER_RE.exec(pointer.value)?.[1]
          : undefined;
        if (target === undefined) return true;
        gitDir = path.resolve(current, target.trim());
      } else if (dotGitStat.value.type !== "Directory") {
        return true;
      }
      const commonRaw = yield* read(path.join(gitDir, "commondir"));
      const commonDir =
        Option.isSome(commonRaw) && commonRaw.value.trim().length > 0
          ? path.resolve(gitDir, commonRaw.value.trim())
          : gitDir;
      const config = yield* read(path.join(commonDir, "config"));
      if (Option.isNone(config) || GIT_REMOTE_OR_INCLUDE_RE.test(config.value)) return true;
      if (commonDir === gitDir) return false;
      const wtConfig = yield* read(path.join(gitDir, "config.worktree"));
      return Option.isSome(wtConfig) && GIT_REMOTE_OR_INCLUDE_RE.test(wtConfig.value);
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
});

/** Suppresses PR linking only for missing `runtimePolicy`, `cwd === null`, or an existing directory verified to lack Git remotes. */
export const cwdHasGitRemote = Effect.fn("runtimeInstructions.cwdHasGitRemote")(function* (
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace"> | undefined,
) {
  if (runtimePolicy === undefined) return false;
  const fs = yield* FileSystem.FileSystem;
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  const path = Option.isSome(pathOpt)
    ? pathOpt.value
    : yield* Path.Path.pipe(Effect.provide(Path.layer));
  if (runtimePolicy.cwd !== null && (yield* directoryHasGitRemote(fs, path, runtimePolicy.cwd))) {
    return true;
  }
  for (const folder of runtimePolicy.workspace?.folders ?? []) {
    if (folder.isGitRepository && (yield* directoryHasGitRemote(fs, path, folder.path))) {
      return true;
    }
  }
  return false;
});
