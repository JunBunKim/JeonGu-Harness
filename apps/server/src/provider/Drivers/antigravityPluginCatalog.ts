import type {
  ServerProviderPlugin,
  ServerProviderSkill,
  ServerProviderSkillPlugin,
} from "@t3tools/contracts/server";
import { providerPluginList } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";

export interface AntigravitySkillCatalog {
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  /** Plugins registered under the profile's config/plugins, on or off, with or without skills. */
  readonly plugins: ReadonlyArray<ServerProviderPlugin>;
}

/**
 * The plugins agy registers under a profile's config/plugins: each folder whose manifest agy could
 * load, on or off, with or without skills. Off covers both config.json's `enabled: false` and a
 * manifest's `disabled: true` that config.json does not override.
 */
export class AntigravityPluginRegistry {
  readonly #plugins: Array<ServerProviderPlugin> = [];

  /** agy keys a plugin by its folder under config/plugins, as config.json `plugins` does. */
  add(folder: string, enabled: boolean): void {
    this.#plugins.push({ id: folder, enabled });
  }

  list(): Array<ServerProviderPlugin> {
    return providerPluginList(this.#plugins);
  }
}

/** The owning plugin of a skill found in a plugin folder, spread into the skill. */
export function antigravitySkillPlugin(pluginFolder: string | undefined): {
  readonly plugin?: ServerProviderSkillPlugin;
} {
  return pluginFolder === undefined ? {} : { plugin: { id: pluginFolder } };
}

/**
 * A read for a plugin that config.json turns off only lists it, so its failure lists nothing
 * instead of failing the enabled plugins' scan. Other reads keep their typed errors.
 */
export const readForListing = <A, E, R>(
  listOnly: boolean,
  read: Effect.Effect<A, E, R>,
): Effect.Effect<A | undefined, E, R> =>
  listOnly ? read.pipe(Effect.orElseSucceed(() => undefined)) : read;

/** Runs a skill discovery with a fresh registry and returns its skills with the plugins it saw. */
export const collectAntigravityPlugins = <E, R>(
  discover: (
    registry: AntigravityPluginRegistry,
  ) => Effect.Effect<ReadonlyArray<ServerProviderSkill>, E, R>,
): Effect.Effect<AntigravitySkillCatalog, E, R> =>
  Effect.suspend(() => {
    const registry = new AntigravityPluginRegistry();
    return discover(registry).pipe(Effect.map((skills) => ({ skills, plugins: registry.list() })));
  });
