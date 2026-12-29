import type { ServerConfig, ServerUntrustedModeState } from "@t3tools/contracts/server";
import { normalizeProjectPathForDispatch } from "@t3tools/shared/path";
import { msg, type M } from "gt-i18n";

import {
  documentsWorkFolderHeadingLabel,
  type DocumentsWorkFolderScopeEnvironment,
} from "./documentsWorkFolder.ts";

export const UNTRUSTED_MODE_COPY = {
  title: msg("Untrusted session"),
  badge: msg({ context: "badge on a session opened for one untrusted repository" })`Untrusted`,
  description: msg(
    "This session opens only the repository shown here and accepts connections only from the computer it runs on. It is not a sandbox: agents still run with your account's access.",
  ),
  repositoryLabel: msg("Repository"),
  submodulesLabel: msg("Worktree submodules"),
  submodulesLocked: msg({ context: "value of the worktree submodules setting" })`Locked off (none)`,
  submodulesExplanation: msg(
    "In this session, new worktrees never fetch or check out git submodules, and no setting or t3.json can turn them back on.",
  ),
} as const;

type UntrustedConfig = Pick<ServerConfig, "untrustedMode">;

export function isUntrustedMode<Config extends UntrustedConfig>(
  config: Config | null | undefined,
): config is Config & { readonly untrustedMode: ServerUntrustedModeState } {
  return config?.untrustedMode !== undefined;
}

export function getUntrustedModeState(
  config: UntrustedConfig | null | undefined,
): ServerUntrustedModeState | null {
  return isUntrustedMode(config) ? config.untrustedMode : null;
}

/** Null while the environment is offline, when its cached config may be out of date. */
export function connectedUntrustedModeState(
  presentation: {
    readonly connection: { readonly phase: string };
    readonly serverConfig: UntrustedConfig | null;
  } | null,
): ServerUntrustedModeState | null {
  return presentation?.connection.phase === "connected"
    ? getUntrustedModeState(presentation.serverConfig)
    : null;
}

/** The session's limits as one alert, for a chat header with no room for a section. */
export function untrustedModeAlert(state: ServerUntrustedModeState, resolve: M) {
  return {
    title: resolve(UNTRUSTED_MODE_COPY.title),
    message: [
      resolve(UNTRUSTED_MODE_COPY.description),
      `${resolve(UNTRUSTED_MODE_COPY.repositoryLabel)}\n${state.repositoryPath}`,
      `${resolve(UNTRUSTED_MODE_COPY.submodulesLabel)}\n${resolve(UNTRUSTED_MODE_COPY.submodulesLocked)}`,
    ].join("\n\n"),
  };
}

/** The audited folder's own name; a drive or filesystem root keeps its whole path. */
export function untrustedModeRepositoryName({
  repositoryPath,
}: Pick<ServerUntrustedModeState, "repositoryPath">): string {
  const path = normalizeProjectPathForDispatch(repositoryPath);
  return path.split(/[\\/]/).at(-1) || path;
}

/** The connected untrusted environments in a settings scope, labelled when the scope is ambiguous. */
export function untrustedModeSections<
  Environment extends DocumentsWorkFolderScopeEnvironment & {
    readonly connection: { readonly phase: string };
    readonly serverConfig: UntrustedConfig | null;
  },
>(
  environments: ReadonlyArray<Environment>,
  knownEnvironments: ReadonlyArray<DocumentsWorkFolderScopeEnvironment> = environments,
) {
  return environments.flatMap((environment) =>
    environment.connection.phase === "connected" && isUntrustedMode(environment.serverConfig)
      ? [
          {
            environmentId: environment.environmentId,
            headingLabel: documentsWorkFolderHeadingLabel(
              environment,
              environments,
              knownEnvironments,
            ),
            state: environment.serverConfig.untrustedMode,
          },
        ]
      : [],
  );
}
