import type {
  ServerProvider,
  ServerProviderPlugin,
  ServerProviderSkill,
  ServerProviderSkillPlugin,
} from "@t3tools/contracts/server";
import { providerPluginList } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexSchema from "effect-codex-app-server/schema";

/** What one folder's scan found: its skills, and its installed plugins when Codex listed them. */
export interface CodexWorkspaceCatalog {
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly plugins?: ReadonlyArray<ServerProviderPlugin>;
}

/**
 * A machine snapshot narrowed to one folder. The machine's plugin list covers home marketplaces
 * only, so a folder whose plugin read failed reports none rather than a list missing repo plugins.
 */
export function withWorkspaceCatalog<T extends Pick<ServerProvider, "skills" | "plugins">>(
  machineSnapshot: T,
  catalog: CodexWorkspaceCatalog,
): T {
  const { plugins: _machinePlugins, ...rest } = machineSnapshot;
  // Only `skills` and `plugins` change, and both keep T's own types.
  return {
    ...rest,
    skills: catalog.skills,
    ...(catalog.plugins === undefined ? {} : { plugins: catalog.plugins }),
  } as unknown as T;
}

/**
 * Codex's owning `pluginId`, named by its cache folder only when that folder and the id agree
 * (`plugins/cache/<marketplace>/<plugin>/<version>/` holds `<plugin>@<marketplace>`).
 */
export function codexSkillPlugin(
  pluginId: string | null | undefined,
  skillPath: string,
): ServerProviderSkillPlugin | undefined {
  const id = pluginId?.trim();
  if (!id) return undefined;
  const cache = /\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+\//u.exec(
    skillPath.replaceAll("\\", "/"),
  );
  return cache && id === `${cache[2]}@${cache[1]}` ? { id, name: cache[2]! } : { id };
}

/** Installed plugins only; marketplace listings of plugins nobody installed are left out. */
export function parseCodexPluginListResponse(
  response: CodexSchema.V2PluginListResponse,
): ReadonlyArray<ServerProviderPlugin> {
  return providerPluginList(
    response.marketplaces.flatMap((marketplace) =>
      marketplace.plugins.flatMap((plugin) =>
        plugin.installed ? [{ id: plugin.id, name: plugin.name, enabled: plugin.enabled }] : [],
      ),
    ),
  );
}

/**
 * Codex's own installed-plugin list. Asks only for local marketplaces, so no remote catalog is
 * fetched; a `cwd` adds that folder's repo marketplaces. Undefined when Codex cannot answer (an
 * older Codex without `plugin/list`, or a failed read), which clients read as unreported.
 */
export const readCodexInstalledPlugins = (
  client: CodexClient.CodexAppServerClient["Service"],
  cwd?: string,
): Effect.Effect<ReadonlyArray<ServerProviderPlugin> | undefined> =>
  client
    .request("plugin/list", {
      marketplaceKinds: ["local"],
      forceRefetch: false,
      ...(cwd === undefined ? {} : { cwds: [cwd] }),
    })
    .pipe(
      Effect.map(parseCodexPluginListResponse),
      Effect.catch((cause) =>
        Effect.logDebug("Codex plugin list read failed.", { cause }).pipe(Effect.as(undefined)),
      ),
    );

/** One folder's skills, read with the caller's skills parser, and its installed plugins. */
export const readCodexWorkspaceCatalog = (
  client: CodexClient.CodexAppServerClient["Service"],
  cwd: string,
  forceReload: boolean,
  parseSkills: (
    response: CodexSchema.V2SkillsListResponse,
    cwd: string,
  ) => ReadonlyArray<ServerProviderSkill>,
) =>
  Effect.all(
    [
      client.request("skills/list", forceReload ? { cwds: [cwd], forceReload } : { cwds: [cwd] }),
      readCodexInstalledPlugins(client, cwd),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.map(([skillsResponse, plugins]): CodexWorkspaceCatalog => ({
      skills: parseSkills(skillsResponse, cwd),
      ...(plugins === undefined ? {} : { plugins }),
    })),
  );
