import type { AgentToolsList, ServerProviderSkill } from "@t3tools/contracts";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";

export const workspaceStarters = [
  {
    title: msg("Audit this workspace"),
    terms: "audit inspect review workspace project inventory",
    detail: msg("Read-only · Trace conflicting guidance, duplicate helpers and missed reviews."),
    prompt:
      "Read the current project pickup, decisions and active work. Find conflicting guidance, duplicate helpers or outdated paths that could make a thread start from scratch. If a missed review is in scope, trace one concrete recommendation to its requirement and review evidence. Cite what you find and mark anything the record cannot establish. Keep this pass read-only.",
  },
  {
    title: msg("Clean up conflicting instructions"),
    terms: "clean cleanup tidy workspace project rules instructions handoff",
    detail: msg("Propose edits · Compare the guidance a fresh thread would find."),
    prompt:
      "Find project instructions and handoffs that give different answers about the same task. Trace each to its source and check what a fresh thread encounters first. Propose the smallest correction. Have Claude and Codex independently assess the remedy, compare objections, and link the review before presenting it. Leave the edits for a separate request.",
  },
  {
    title: msg("Plan a file reorganization"),
    terms: "organize reorganize reorganise tidy clean workspace files folders archive moves",
    detail: msg("Plan only · Check active references before proposing archive moves."),
    prompt:
      "Check the project pickup, active work and references to the files. Identify current, superseded and uncertain items. List each proposed move with its source, archive destination and affected links. Have Claude and Codex independently assess the plan and resolve objections before presenting it. Leave all files in place.",
  },
] as const;

export function workspacePromptParagraph(current: string, text: string): string {
  if (!current || current.endsWith("\n\n")) return text;
  return (current.endsWith("\n") ? "\n" : "\n\n") + text;
}

export interface WorkspaceResource {
  id: string;
  kind: "Skill" | "Plugin" | "T3 tool" | "MCP connection";
  title: string;
  detail: string;
  prompt: string;
}

export function resourceRows(
  skills: readonly ServerProviderSkill[],
  inventory: AgentToolsList | null,
  resolve: MessageResolver = m,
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
        title: tool.name,
        detail: tool.description,
        prompt: `Use the available T3 tool ${tool.name} for this task. `,
      });
    }
  }
  return rows;
}
