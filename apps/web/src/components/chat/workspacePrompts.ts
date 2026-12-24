import type { AgentToolsCatalogEntry, AgentToolsList } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

export function workspacePromptParagraph(current: string, text: string): string {
  if (!current || current.endsWith("\n\n")) return text;
  return (current.endsWith("\n") ? "\n" : "\n\n") + text;
}

/**
 * `direct`: loaded here; its prompt invokes it. `routed`: its prompt hands the task to another
 * project or provider. `checking`: this provider's skill the running scan may still report.
 * `read-only`: reference only (disabled, invoked by hand, a project script, or not loaded now).
 */
export type WorkspaceRoute = "direct" | "routed" | "checking" | "read-only";

export interface WorkspaceResource {
  id: string;
  kind: "Skill" | "Plugin" | "T3 tool" | "MCP connection" | "Project script";
  title: string;
  detail: string;
  /** Where it is registered: project (or user-level) and the providers that report it. */
  origin: string;
  route: WorkspaceRoute;
  /** Plain words search matches. */
  terms: string;
  prompt?: string;
}

/** What the composer would run with: the active project and the selected provider. */
export interface WorkspaceContext {
  projectId: ProjectId;
  provider: ProviderInstanceId;
  /** The selected provider is rescanning this workspace's skills. */
  scanning?: boolean;
}

const searchWords = (text: string) =>
  text
    .toLowerCase()
    .replace(/[-_$:/\\.,·()?!]+/gu, " ")
    .split(/\s+/u)
    .filter(Boolean);

/**
 * Search word prefixes and joined names such as "thumblab".
 */
export function matchesSearch(query: string, text: string): boolean {
  const words = searchWords(query);
  if (!words.length) return true;
  const haystack = searchWords(text);
  return (
    words.every((word) => haystack.some((candidate) => candidate.startsWith(word))) ||
    haystack.join("").includes(words.join(""))
  );
}

/**
 * The rows the picker shows. With a server catalog and the composer's context, every registered
 * project's entries join the rows that run here; without either, only what runs here.
 */
export function resourceRows(
  skills: readonly ServerProviderSkill[],
  inventory: AgentToolsList | null,
  resolve: MessageResolver = mSource,
  context?: WorkspaceContext,
): WorkspaceResource[] {
  const direct = directRows(skills, inventory, resolve);
  const catalog = inventory?.catalog;
  return catalog && context ? catalogRows(direct, catalog.entries, context, resolve) : direct;
}

function directRows(
  skills: readonly ServerProviderSkill[],
  inventory: AgentToolsList | null,
  resolve: MessageResolver,
): WorkspaceResource[] {
  const rows: WorkspaceResource[] = [];
  const packages = new Map<string, { title: string; source: string; skills: string[] }>();
  const disabled = new Set(
    inventory?.skills.filter((skill) => !skill.enabled).map((skill) => skill.name.toLowerCase()),
  );
  for (const skill of skills) {
    if (!skill.enabled || disabled.has(skill.name.toLowerCase())) continue;
    const path = skill.path.replaceAll("\\", "/");
    // Providers report the owning plugin; older Codex servers only show it in the cache path.
    const legacy = skill.plugin
      ? null
      : /\/(?:\.codex|\.agents)\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+\/skills\//iu.exec(path);
    const pkg = skill.plugin
      ? {
          key: `plugin:${skill.plugin.id}`,
          title: skill.plugin.name ?? skill.plugin.id,
          source: skill.plugin.id,
        }
      : legacy
        ? { key: legacy[0], title: legacy[2]!, source: legacy[1]! }
        : null;
    if (pkg) {
      const entry = packages.get(pkg.key) ?? { title: pkg.title, source: pkg.source, skills: [] };
      entry.skills.push(skill.name);
      packages.set(pkg.key, entry);
    }
    const access =
      skill.userInvocable === false
        ? resolve(msg("Agent invocation"))
        : skill.userInvocationOnly === true
          ? resolve(msg("You invoke this skill"))
          : skill.userInvocable === true
            ? resolve(msg("User invocation available"))
            : resolve(msg("Invocation permissions unreported"));
    rows.push({
      kind: "Skill",
      id: path,
      route: "direct",
      origin: "",
      terms: [skill.name, skill.displayName, skill.description, skill.shortDescription]
        .filter(Boolean)
        .join(" "),
      title: skill.displayName || skill.name,
      detail: [
        skill.displayName && skill.displayName !== skill.name ? skill.name : "",
        access,
        skill.shortDescription || skill.description,
      ]
        .filter(Boolean)
        .join(" · "),
      prompt:
        skill.userInvocable === false
          ? `Use the ${skill.name} skill for this task. `
          : `$${skill.name} `,
    });
  }
  const titles = new Map<string, number>();
  for (const pkg of packages.values()) {
    const key = pkg.title.toLowerCase();
    titles.set(key, (titles.get(key) ?? 0) + 1);
  }
  for (const [id, pkg] of packages) {
    // Same-named plugins from different sources keep their source in view.
    const title =
      (titles.get(pkg.title.toLowerCase()) ?? 0) > 1 && pkg.source !== pkg.title
        ? `${pkg.title} (${pkg.source})`
        : pkg.title;
    rows.push({
      kind: "Plugin",
      id,
      route: "direct",
      origin: "",
      terms: [title, pkg.source, ...pkg.skills].join(" "),
      title,
      detail: pkg.skills.join(", "),
      prompt: `Show me how to use ${title} for this task using its available skills: ${pkg.skills.join(", ")}.`,
    });
  }
  for (const server of inventory?.mcpServers ?? []) {
    if (server.enabled)
      rows.push({
        kind: "MCP connection",
        id: server.name,
        route: "direct",
        origin: "",
        terms: server.name,
        title: server.name,
        detail:
          server.definedBy === "project"
            ? resolve(msg("Configured in project settings. Individual tools unreported."))
            : resolve(msg("Configured in environment settings. Individual tools unreported.")),
        prompt: `Check which tools the ${server.name} connection makes available for this task.`,
      });
  }
  const names = new Set<string>();
  for (const list of inventory?.observedT3Tools ?? []) {
    for (const tool of list.tools) {
      if (names.has(tool.name)) continue;
      names.add(tool.name);
      rows.push({
        kind: "T3 tool",
        id: tool.name,
        route: "direct",
        origin: "",
        terms: `${tool.name} ${tool.description}`,
        title: tool.name,
        detail: tool.description,
        prompt: `Use the available T3 tool ${tool.name} for this task. `,
      });
    }
  }
  return rows;
}

/** As the server keys paths: Windows paths without case or separator differences, POSIX as is. */
const normalizePath = (path: string) =>
  normalizeProjectPathForComparison(path).replaceAll("\\", "/").replace(/\/+$/u, "");

const kindOf = {
  skill: "Skill",
  plugin: "Plugin",
  connection: "MCP connection",
  script: "Project script",
} as const satisfies Record<AgentToolsCatalogEntry["kind"], WorkspaceResource["kind"]>;
const kindOrder: readonly WorkspaceResource["kind"][] = Object.values(kindOf);

/** A row's identity: its kind and, for a skill, its file. */
const keyOf = (kind: WorkspaceResource["kind"], id: string) =>
  [kind, kind === "Skill" ? normalizePath(id) : id].join("\u0000");

/** The key a live row and its catalog entry share; null when the entry cannot be running here. */
function liveKeyOf(entry: AgentToolsCatalogEntry, context: WorkspaceContext): string | null {
  switch (entry.kind) {
    case "skill":
      return entry.providerId === context.provider && entry.path
        ? keyOf("Skill", entry.path)
        : null;
    case "plugin": {
      const prefix = `plugin:${entry.providerId}:`;
      return entry.providerId === context.provider && entry.id.startsWith(prefix)
        ? keyOf("Plugin", `plugin:${entry.id.slice(prefix.length)}`)
        : null;
    }
    case "connection":
      // A project's own connection replaces the environment's one of the same name.
      return (entry.projectId === undefined && entry.availableHere) ||
        entry.projectId === context.projectId
        ? keyOf("MCP connection", entry.name)
        : null;
    case "script":
      return null;
  }
}

/**
 * One source: the same skill file, or the same plugin, connection or script entry, with the
 * same switches. Only a skill file is shared across providers; plugin keys are per provider.
 * A skill's file is the one a refresh proved its registration points to, else its own path.
 */
function sourceKey(entry: AgentToolsCatalogEntry): string {
  return [
    entry.kind,
    entry.kind === "skill" && entry.path
      ? (entry.sourcePath ?? normalizePath(entry.path))
      : entry.id,
    entry.projectId ?? "",
    entry.enabled,
    entry.userInvocationOnly ?? "",
    entry.userInvocable ?? "",
    entry.source ?? "",
  ].join("\u0000");
}

interface Where {
  project: string;
  providers: string;
}

function providerNames(
  entries: readonly AgentToolsCatalogEntry[],
  context: WorkspaceContext,
): string[] {
  const ordered = [...entries].sort(
    (left, right) =>
      Number(right.providerId === context.provider) - Number(left.providerId === context.provider),
  );
  return [
    ...new Set(
      ordered.flatMap((item) =>
        item.providerId === undefined ? [] : [item.providerName ?? item.providerId],
      ),
    ),
  ];
}

function catalogRows(
  direct: WorkspaceResource[],
  entries: readonly AgentToolsCatalogEntry[],
  context: WorkspaceContext,
  resolve: MessageResolver,
): WorkspaceResource[] {
  const liveRows = new Map(direct.map((row) => [keyOf(row.kind, row.id), row]));
  const groups = new Map<string, AgentToolsCatalogEntry[]>();
  for (const entry of entries) {
    const key = sourceKey(entry);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }

  const places = new Map<WorkspaceResource, Where>();
  const demoted: WorkspaceResource[] = [];
  const loadedPlugins: WorkspaceResource[] = [];
  const checking: WorkspaceResource[] = [];
  const reference: WorkspaceResource[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const where: Where = {
      project:
        first.projectName ??
        (first.kind === "connection"
          ? resolve(msg("Environment settings"))
          : resolve(msg("User-level"))),
      providers: providerNames(group, context).join(", "),
    };
    const origin = [where.project, where.providers].filter(Boolean).join(" · ");
    const mineKey = group
      .map((item) => liveKeyOf(item, context))
      .find((key): key is string => key !== null);
    const live = mineKey === undefined ? undefined : liveRows.get(mineKey);
    if (live) {
      places.set(live, where);
      live.origin = origin;
      live.terms = [live.terms, first.description, where.project, where.providers]
        .filter(Boolean)
        .join(" ");
      if (!first.enabled) {
        // A switch turned it off after the live list was read: shown, never inserted.
        live.route = "read-only";
        delete live.prompt;
        live.detail = [resolve(msg("Disabled")), live.detail].join(" · ");
        demoted.push(live);
      }
      continue;
    }

    const row: WorkspaceResource = {
      id: group.map((item) => item.id).join("|"),
      kind: kindOf[first.kind],
      title: first.name,
      origin,
      terms: [first.name, first.description, where.project, where.providers]
        .filter(Boolean)
        .join(" "),
      route: "read-only",
      detail: "",
    };
    places.set(row, where);
    const otherProject = first.projectId !== undefined && first.projectId !== context.projectId;
    // Another project's entry routes to whoever reports it there; here, only to other providers.
    const routeTo = otherProject
      ? group
      : group.filter((item) => item.providerId !== context.provider);
    const notes: string[] = [];
    if (!first.enabled) {
      notes.push(resolve(msg("Disabled")));
    } else if (first.kind === "script") {
      notes.push(resolve(msg("Run it yourself from the project's scripts")));
    } else if (first.userInvocationOnly === true) {
      notes.push(resolve(msg("Invoke it yourself from a thread where it loads")));
    } else if (first.kind === "plugin" && mineKey !== undefined && first.availableHere) {
      // Loaded here, with no skills on the live list: it brings hooks or tools only.
      row.route = "direct";
      row.prompt = `Check what the ${first.name} plugin adds to this session for this task.`;
      row.detail = resolve(msg("Loaded here; brings no skills of its own"));
      loadedPlugins.push(row);
      continue;
    } else if (first.source === "local-scan") {
      notes.push(
        otherProject
          ? resolve(msg("Found in project files; no provider has confirmed it loads"))
          : resolve(msg("Found in this project's files; no provider has confirmed it loads")),
      );
    } else if (otherProject || (routeTo.length > 0 && first.kind !== "connection")) {
      const providers = providerNames(routeTo, context).join(" or ");
      const thread = providers ? `a ${providers} thread` : "a thread";
      const place = otherProject
        ? `in the ${first.projectName ?? first.projectId} project`
        : "in this project";
      const what = `the ${first.name} ${first.kind}`;
      row.route = "routed";
      row.prompt = `Hand this task to ${thread} ${place}, which has ${what}.`;
    } else if (first.kind === "connection" && !first.availableHere) {
      notes.push(resolve(msg("Replaced here by this project's own connection")));
    } else if (first.kind === "skill" && mineKey !== undefined && context.scanning) {
      // The scan in progress may still report it here; until then it is neither ready nor stale.
      row.route = "checking";
    } else {
      notes.push(resolve(msg("Not in this session's current list. Refresh to check again.")));
    }
    if (first.kind === "skill" && first.userInvocable === false)
      notes.push(resolve(msg("Agent invocation")));
    if (first.description) notes.push(first.description);
    row.detail = notes.join(" · ");
    (row.route === "checking" ? checking : reference).push(row);
  }

  const readOnly = [...reference.filter((row) => row.route === "read-only"), ...demoted].sort(
    (left, right) =>
      kindOrder.indexOf(left.kind) - kindOrder.indexOf(right.kind) ||
      left.title.localeCompare(right.title),
  );
  const rows = [
    ...direct.filter((row) => !demoted.includes(row)),
    ...loadedPlugins,
    ...checking.sort((left, right) => left.title.localeCompare(right.title)),
    ...reference.filter((row) => row.route === "routed"),
    ...readOnly,
  ];

  // Same-named rows of one kind from different sources show the part that tells them apart.
  const sameTitle = new Map<string, WorkspaceResource[]>();
  for (const row of rows) {
    const key = `${row.kind}:${row.title.toLowerCase()}`;
    sameTitle.set(key, [...(sameTitle.get(key) ?? []), row]);
  }
  for (const same of sameTitle.values()) {
    if (same.length < 2) continue;
    const wheres = same.map((row) => places.get(row));
    const projectsDiffer = new Set(wheres.map((where) => where?.project)).size > 1;
    const providersDiffer = new Set(wheres.map((where) => where?.providers)).size > 1;
    for (const [index, row] of same.entries()) {
      const where = wheres[index];
      if (!where) continue;
      const suffix = [projectsDiffer ? where.project : "", providersDiffer ? where.providers : ""]
        .filter(Boolean)
        .join(" · ");
      if (suffix) row.title = `${row.title} (${suffix})`;
    }
  }
  return rows;
}
