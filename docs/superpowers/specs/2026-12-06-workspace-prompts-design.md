# Workspace prompts in T3

December 6, 2026. The owner chose the composer button. This design is ready for review.

## Why this belongs in the composer

When a thread starts from scratch or loses context, the owner needs to see which existing capabilities can help with the task at hand. A list of skill names assumes the owner knows which one to ask for. The first use case is workspace maintenance, including tracing how an agent brought a proposal to the owner without the expected independent review.

Success means the owner can start an accurate request from a fresh or resumed thread without knowing a command name. The feature supplies an editable request. The agent still has to consult the evidence, do the work, and obtain the review the work calls for.

## Approaches

- **Selected by the owner — a visible Workspace prompts button beside the message box.** It supports discovery while writing and lets the owner inspect the exact instruction before sending it. It requires a T3 client change.
- **A guide in the existing slash menu.** A shared skill would be cheaper to distribute. A first-time user still has to discover the menu or know what to type.
- **A pinned guide or inventory.** A project can keep this in its pickup today. Users have to leave the draft to find it, and a copied inventory can drift away from the current provider.

## What the owner sees

The Windows desktop composer has a text-labelled **Workspace prompts** button near the attachment control. Opening it shows three jobs and a **Browse skills, plugins and tools** view. Search matches task words as well as resource names. The picker shows the active project and agent. Resource entries identify what each does, what the source says about availability, and how to ask for it. Each starter explains whether it only inspects the workspace or proposes edits.

| Starter | Editable text inserted into the composer |
| --- | --- |
| Audit this workspace | Read the current project pickup, decisions and active work. Find conflicting guidance, duplicate helpers or outdated paths that could make a thread start from scratch. If a missed review is in scope, trace one concrete recommendation to its requirement and review evidence. Cite what you find and mark anything the record cannot establish. Keep this pass read-only. |
| Clean up conflicting instructions | Find project instructions and handoffs that give different answers about the same task. Trace each to its source and check what a fresh thread encounters first. Propose the smallest correction. Have Claude and Codex independently assess the remedy, compare objections, and link the review before presenting it. Leave the edits for a separate request. |
| Plan a file reorganization | Check the project pickup, active work and references to the files. Identify current, superseded and uncertain items. List each proposed move with its source, archive destination and affected links. Have Claude and Codex independently assess the plan and resolve objections before presenting it. Leave all files in place. |

These three entries use ordinary T3 workflows. They work in a project without a matching code-audit skill or a Git branch. Whenever a read-only audit develops into a recommended remedy, the same review practice applies. A record without evidence of review is an unverified review. The person reading a recommendation should be able to follow the link to the actual critique. The separate standing-rules work owns enforcement across free-text requests.

Selecting an entry adds it to the current thread's draft on a separate paragraph, preserves attachments and existing text, and returns keyboard focus to the editor. Selection never sends a message or performs maintenance. Escape dismisses the picker without changing the draft. If the project, provider or thread changes while the picker is open, close it and resolve the new context on the next open. Follow the composer's existing keyboard, focus and accessible-name conventions.

## What counts as available

Use the active environment, provider and project directory. Open with the cached workspace snapshot and reuse the existing refresh mechanism. Show loading, failure or unknown coverage explicitly. The three ordinary prompt starters remain usable while metadata loads.

- **Skills.** Use the enabled provider catalog and its invocation metadata. For a user-invoked skill, insert the provider's explicit invocation in a form its composer supports. Some invocation forms must occupy the start of a message. If an existing draft prevents valid insertion, keep it intact and offer to copy the invocation. Identify the difference between user-only, agent-only and unreported invocation permissions.
- **Plugins.** Group provider-reported packages and their exposed skills or tools where package identity is established by provider metadata or its documented install layout. A package may expose several entries. An installed package with unknown current availability gets that label.
- **Tools.** Present known T3 or provider tool names where the host advertises them. Show configured MCP servers as connections, with their reported scope and status. A connection alone cannot establish the list of tools it exposes or that a tool call succeeded. Use existing safe display metadata. Keep provider configuration values out of the picker. An entry without a supported invocation can be inspected and described in a plain-language prompt.

The inventory is for what T3 can identify in this context. When a provider omits a package or tool inventory, label that coverage as unreported instead of displaying a misleading zero. Local programs and project scripts require an identifiable project registration or existing capability record before appearing by name. Scope-specific code tools retain their real limits. For example, the installed Deslop skill targets branch changes against main. A folder reorganization gets the ordinary workflow.

## Build and delivery

The installed app and server both report `0.1.15-nightly.20261206.5799`. The matching public release points to `67bcb9f534a8b47e70216b15a085c615296f94b3`. The web composer that ships in Windows already has a footer control and a thread-aware draft insertion path. Its provider contracts distinguish invocation flags, and Tools settings already reads MCP information. [Release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.15-nightly.20261206.5799) · [Composer](https://github.com/pingdotgg/t3code/blob/67bcb9f534a8b47e70216b15a085c615296f94b3/apps/web/src/components/chat/ChatComposer.tsx#L3108) · [Workspace skills](https://github.com/pingdotgg/t3code/blob/67bcb9f534a8b47e70216b15a085c615296f94b3/packages/client-runtime/src/providerSkills.ts#L132) · [Invocation flags](https://github.com/pingdotgg/t3code/blob/67bcb9f534a8b47e70216b15a085c615296f94b3/packages/contracts/src/server.ts#L124) · [Tools settings](https://github.com/pingdotgg/t3code/blob/67bcb9f534a8b47e70216b15a085c615296f94b3/apps/web/src/components/settings/ToolsSettingsPanel.tsx#L115)

The planned delivery is a local source branch and a working Windows Electron launch from that branch with isolated development data. The desktop shell is the acceptance surface. A browser can speed up development. Record the launch command and how to reapply or rebase the patch when updating the nightly. Sharing the branch upstream or switching the owner's daily client is a separate decision.

Use the current provider and directory skill catalog. The present client contracts lack a general package ID and individual tool list. A small read-only server/contract change is in scope where needed. For the first plugin case, use a provider-reported installed skill with verifiable parent-package provenance, such as the Codex plugin cache entry for Superpowers. An unknown layout stays ungrouped. For actual tool names, inspect T3's existing session-scoped tool exposure service and return permitted display names and descriptions through the normal client read path. Respect environment, provider, thread and access scope. For a fresh thread without an applicable live session, show the configured connections and mark tool coverage pending. Browsing must work without starting a provider session, connecting an MCP server, running a tool or reading credentials. [Tool exposure service](https://github.com/pingdotgg/t3code/blob/67bcb9f534a8b47e70216b15a085c615296f94b3/apps/server/src/mcp/McpToolExposure.ts) · [Agent tools contracts](https://github.com/pingdotgg/t3code/blob/67bcb9f534a8b47e70216b15a085c615296f94b3/packages/contracts/src/agentTools.ts)

Component structure, use of existing popover and search controls, and the shape of optional display metadata are builder decisions. Keep the locally maintained design and patch in this checkout.

## Acceptance

1. In the Windows-sized desktop composer, a user can find all three jobs by intent, choose one with the keyboard, edit the resulting text and send it through the normal composer. Check populated drafts, attachments, Escape, provider switching and switching threads before selection.
2. Repeat discovery in a fresh thread and a resumed thread. The inserted prompt must stand on its own. For a seeded conflict, verify that the resulting audit cites the current source and an actual conflicting record. For a reorganization plan, verify that it identifies an active reference and proposes no move for an uncertain file.
3. Exercise a real shared skill, an identified plugin, and an MCP connection. Check that provider-only entries do not appear as available in another provider, that an absent capability feed is labelled, and that user-only entries require explicit user invocation.
4. Check that selection alone only changes the draft. It must send zero messages, move zero files and leave thread lifecycle and ownership intact. For a recommendation in the trial, inspect the independent answers and the critique of the final recommendation. A badge, a canned sentence or a link to an unrelated review cannot pass that check.

Use a fixture workspace with a known conflicting instruction, a live reference and an uncertain archive candidate. Use deterministic fixture/replay coverage for UI behavior and catalog scoping. Exercise a representative prompt in a real fresh and resumed thread using available subscription sessions. An isolated T3 development profile may reuse a provider CLI's existing authorized session through its normal interface. If a provider requires a new sign-in, report the unverified live check. A poor agent answer or missed cross-review fails the behavioral trial even when the client passes. Inspect the inserted text and the actual review history to identify whether the prompt or the separate review workflow needs correction. Report the client result and agent behavior separately.
