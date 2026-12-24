import type {
  ServerProviderPlugin,
  ServerProviderSkill,
  ServerProviderSkillPlugin,
} from "@t3tools/contracts/server";
import { providerPluginList } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";

/** The skills Claude Code would load in a folder, and the plugins installed there. */
export interface ClaudeSkillCatalog {
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  /** Installed marketplace, inline and synced plugins for this folder, on or off. */
  readonly plugins: ReadonlyArray<ServerProviderPlugin>;
}

type ClaudePluginScope = "user" | "project";

// Claude compares plugin names Unicode-normalized and case-insensitively.
const pluginNameKey = (name: string) => name.normalize("NFC").toLowerCase();

/**
 * The plugins skill discovery passes on its way, on or off, with or without skills. Rows whose
 * winning `enabledPlugins` value uses an extended format are left out: T3 cannot tell whether
 * Claude has them on.
 */
export class ClaudePluginLedger {
  readonly #rows: Array<{
    readonly plugin: ServerProviderPlugin;
    readonly unknown: (extendedKeys: ReadonlySet<string>) => boolean;
  }> = [];
  #extendedKeys: ReadonlySet<string> = new Set();

  /** The settings keys whose winning value used an extended format. */
  useExtendedKeys(keys: ReadonlySet<string>): void {
    this.#extendedKeys = keys;
  }

  /** A --plugin-dir or CLAUDE_CODE_PLUGIN_DIRS plugin, keyed `<name>@inline`. */
  inline(id: string, name: string, enabled: boolean): void {
    this.#rows.push({
      plugin: { id, name, enabled, scope: "user" },
      unknown: (extended) => extended.has(id),
    });
  }

  /** A registry plugin; a record whose install is gone is not an installed plugin. */
  installed(
    id: string,
    name: string,
    enabled: boolean,
    scope: ClaudePluginScope,
    installExists: boolean,
  ): void {
    if (!installExists) return;
    this.#rows.push({
      plugin: { id, name, enabled, scope },
      unknown: (extended) => !enabled && extended.has(id),
    });
  }

  /** A synced plugin, keyed `<name>@synced`; a row Claude never wrote to disk is not installed. */
  synced(id: string, name: string, enabled: boolean, written: boolean): void {
    if (!written) return;
    const nameKey = pluginNameKey(name);
    this.#rows.push({
      plugin: { id, name, enabled, scope: "user" },
      unknown: (extended) =>
        [...extended].some(
          (key) => key.endsWith("@synced") && pluginNameKey(key.slice(0, -7)) === nameKey,
        ),
    });
  }

  list(): Array<ServerProviderPlugin> {
    return providerPluginList(
      this.#rows.filter((row) => !row.unknown(this.#extendedKeys)).map((row) => row.plugin),
    );
  }
}

/** The owning plugin of a skill root's skills, spread into the skill; empty for other roots. */
export function claudeSkillPlugin(root: {
  readonly prefix?: string | undefined;
  readonly pluginId?: string | undefined;
}): { readonly plugin?: ServerProviderSkillPlugin } {
  return root.pluginId !== undefined && root.prefix !== undefined
    ? { plugin: { id: root.pluginId, name: root.prefix } }
    : {};
}

/** Runs a skill discovery with a fresh ledger and returns its skills with the plugins it saw. */
export const collectClaudePlugins = <E, R>(
  discover: (ledger: ClaudePluginLedger) => Effect.Effect<ReadonlyArray<ServerProviderSkill>, E, R>,
): Effect.Effect<ClaudeSkillCatalog, E, R> =>
  Effect.suspend(() => {
    const ledger = new ClaudePluginLedger();
    return discover(ledger).pipe(Effect.map((skills) => ({ skills, plugins: ledger.list() })));
  });
