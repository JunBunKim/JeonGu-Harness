import {
  ProviderInstanceId,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import { resolveProviderInstanceEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";

export interface DuplicateClaudeHomeWarning {
  readonly resolvedHomePath: string;
  readonly instanceIds: ReadonlyArray<string>;
  readonly message: string;
}

const DEFAULT_CLAUDE_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");

function readConfiguredHomePath(config: unknown): string {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return "";
  const raw = (config as { readonly homePath?: unknown }).homePath;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Flags enabled `claudeAgent` instances that resolve to the same effective Claude config home
 * (for example, an additional instance omitting `homePath` and aliasing default `~/.claude`).
 * Per-profile `systemPromptFile` differences are intentionally ignored.
 */
export const findDuplicateClaudeHomeWarnings = Effect.fn(
  "claudeHomeSanity.findDuplicateClaudeHomeWarnings",
)(function* (settings: Pick<ServerSettings, "providerInstances">, environment?: NodeJS.ProcessEnv) {
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = environment ?? (yield* HostProcess.Environment);
  const isWin = platform === "win32";
  const resolvedGroups = new Map<
    string,
    {
      readonly displayPath: string;
      readonly members: Array<{
        readonly id: string;
        readonly label: string;
        readonly unset: boolean;
      }>;
    }
  >();

  const candidates: Array<{
    readonly id: string;
    readonly label: string;
    readonly homePath: string;
    readonly environment: ProviderInstanceEnvironment | undefined;
  }> = [];
  let hasExplicitDefault = false;

  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    if (instanceId === DEFAULT_CLAUDE_INSTANCE_ID) hasExplicitDefault = true;
    if (instance.driver !== "claudeAgent" || !resolveProviderInstanceEnabled(instance)) continue;
    candidates.push({
      id: instanceId,
      label: instance.displayName?.trim() || instanceId,
      homePath: readConfiguredHomePath(instance.config),
      environment: instance.environment,
    });
  }

  if (!hasExplicitDefault) {
    candidates.push({
      id: DEFAULT_CLAUDE_INSTANCE_ID,
      label: DEFAULT_CLAUDE_INSTANCE_ID,
      homePath: "",
      environment: undefined,
    });
  }

  for (const candidate of candidates) {
    const instanceEnv = yield* mergeProviderInstanceEnvironment(
      candidate.environment,
      hostEnvironment,
    );
    const resolved = yield* resolveClaudeHomePath({ homePath: candidate.homePath }, instanceEnv);
    const key = isWin ? resolved.toLowerCase() : resolved;
    const existing = resolvedGroups.get(key);
    const member = {
      id: candidate.id,
      label: candidate.label,
      unset: candidate.homePath.length === 0 && !instanceEnv.CLAUDE_CONFIG_DIR?.trim(),
    };
    if (existing) existing.members.push(member);
    else resolvedGroups.set(key, { displayPath: resolved, members: [member] });
  }

  const warnings: Array<DuplicateClaudeHomeWarning> = [];
  for (const group of resolvedGroups.values()) {
    if (group.members.length < 2) continue;
    const formattedMembers = group.members
      .map((member) => {
        const name = member.label === member.id ? member.id : `${member.label} (${member.id})`;
        return member.unset ? `${name} [unset homePath]` : name;
      })
      .join(", ");
    warnings.push({
      resolvedHomePath: group.displayPath,
      instanceIds: group.members.map((member) => member.id),
      message: `Warning: Claude homePath collision: enabled instances ${formattedMembers} all resolve to ${group.displayPath}. Set a distinct homePath on secondary Claude instances to avoid silent account aliasing.`,
    });
  }
  return warnings;
});
