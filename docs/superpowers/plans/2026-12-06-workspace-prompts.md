# Workspace prompts implementation plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans to implement the tasks below. Track verified steps with the checkboxes.

**Delivery:** Implemented on the local Windows branch. The [verification record](../workspace-prompts-windows.md) covers Electron, Replay, real subscriptions and the whole-branch review. Review established that current T3 provider dispatch accepts explicit skill references inside a populated draft, so that case uses normal insertion.

**Goal:** Let the owner find an existing capability by describing a workspace job and put the right request into the current T3 draft.

**Architecture:** Add a button and picker to the existing desktop web composer. Combine the current workspace skill snapshot with a read-only projection of connections and tool names for the current provider. Keep user-facing prompts separate from inventory discovery so they also work before any provider session exists.

**Tech stack:** TypeScript, React, T3's existing Effect services and RPC contracts, Vitest browser tests, Windows Electron.

**Spec:** [Approved design](../specs/2026-12-06-workspace-prompts-design.md)

## Global constraints

- Base the local Windows build on `0.1.15-nightly.20261206.5799` at `67bcb9f534a8b47e70216b15a085c615296f94b3`. Use an isolated development data directory.
- Selecting a row edits the draft. The existing composer retains responsibility for sending. Preserve attachments, earlier text and the owner's opportunity to edit.
- Only show metadata available in the active environment, project, provider and thread. Identify unknown coverage. Opening the picker must not run a tool, load a deferred tool, connect an MCP server or start a provider session.
- Use the three prompt texts in the approved design. Skill discovery and plugin grouping must respect provenance and provider invocation permissions.

## Review focus

1. Draft thread has no live agent session. The three jobs still work and live tool coverage reads pending.
2. A delayed response arrives after a thread or provider switch. It must never add to the new draft or advertise the old provider's tools.
3. A supplied skill is disabled, agent-only or has unknown invocation flags. Its actions must reflect the evidence.
4. A working draft already contains text and attachments. Append a paragraph without replacing them, and offer copy when an invocation requires the start of a message.
5. A real agent has received a partial or deferred tool list. Show only evidenced names and their coverage. Browsing must leave exposure and ownership unchanged.

## Task 1 — Read the scoped tool inventory without side effects

**Files:** `packages/contracts/src/agentTools.ts`, `apps/server/src/ws.ts`, `apps/server/src/mcp/McpHttpServer.ts`, `apps/server/src/mcp/McpSessionRegistry.ts` and their existing registry and MCP HTTP tests.

**Interface:** Extend `AgentToolsListInput` with an optional picker read mode and the selected provider instance. Extend `AgentToolsList` with an optional observation containing its timestamp, direct/deferred coverage and read-only `{name, description}` entries. Absence means that this read has no verified tool-name coverage. Existing tools-list clients retain their original refresh behavior.

- [x] Add regression cases to the existing suites. Only report T3 tools actually advertised to this session. Keep the most recent successful listing per connection, with time and direct/deferred coverage. Combine Codex's direct and deferred lists, and replace an individual connection's list when it refreshes. Native provider tools and external servers with unknown inventories are unreported. Use the authenticated session's identity and lifetime. Reads for a different provider, expired session, revoked session, or ambiguous scope return no observation. A project-only draft can still list its configured connections.
- [ ] Run the focused cases against the baseline and observe the new behavior missing. Then retain the display projection from a successful authenticated MCP tool-list response within the owning session lifetime. Verify it uses the same visibility filters as the provider response. Never store bearer values or input schemas in the projection.
- [x] In `WS_METHODS.toolsList`, support an explicit cached-only picker read, retain the existing read permission, and derive the project and effective tool settings on the server. Suppress forced workspace scans for the picker read and leave existing caller behavior intact. Use only connection name, enabled state and scope in the picker. Return pending when the current session cannot be established.
- [x] Re-run the focused server tests and confirm the observed names exclude hidden items, RPC reads do not advance exposure, and an older response shape still decodes. Commit the tested server changes locally.

## Task 2 — Add the searchable composer button

**Files:** `apps/web/src/components/chat/ChatComposer.tsx`, new `WorkspacePromptsPicker.tsx` beside it, and `WorkspacePromptsPicker.browser.test.tsx`. Use the existing `packages/client-runtime/src/providerSkills.ts` workspace and invocation helpers. Follow the composer's existing localized-copy conventions.

**Interface:** The picker receives active context, the current enabled skill snapshot and the cached tool result. A selection produces a draft insertion, an explicit skill reference, or a copy action. It does not receive a send callback.

- [ ] Write a browser test that starts with a populated editor, opens **Workspace prompts**, chooses **Plan a file reorganization** by keyboard, and asserts that the original text, attachment and appended paragraph remain, focus returns, and the send spy has zero calls. Add cases for Escape, empty search, provider switching, delayed data and loading.
- [ ] Confirm the tests fail against the baseline. Put the labelled button next to the existing attachment control. Reuse the app's accessible picker and the stable `insertComposerTextAtEnd` path. Scope open state and responses by environment, provider, workspace and draft target. Keep the starters interactive even with missing data.
- [x] Expose **Browse skills, plugins and tools**. Match task terms, display names and descriptions. For verified user-invocable skills reuse the existing `$skill` composer reference handling and provider transport. Keep unknown permissions explicit. Group verified Codex cache packages only when the returned skill path identifies the package, and show unknown package coverage otherwise. Render MCP connections separately from observed tool names.
- [ ] Test a real-shaped shared skill entry, plugin entry and enabled connection, user-only and agent-only entries, missing metadata, and a stale provider result. Test a command needing the start of a nonempty draft through copy. Keep the picker out of pending approval and pending-answer modes, and verify both. Assert a paragraph break when appending. Run the focused web tests and affected package type checks, then commit locally.

## Task 3 — Prove the Windows workflow

**Files:** The local branch, the approved spec and a short verification record under this checkout's `docs/superpowers/` with launch and update instructions.

- [x] Hydrate the sparse checkout for the required app and toolchain, with repository-local long-path support. Use Vite+ with the pinned Node and pnpm versions. Install the locked dependencies. Start `vp run dev:desktop --home-dir <dedicated-development-directory> --no-seed`. Record the actual command and path used.
- [x] Inspect the rendered Windows Electron composer. Exercise keyboard search, cancel, preserving and editing an existing draft, normal send, switching context, and opening a resumed thread. Check a real plugin and connection where available. Compare screen behavior to the deterministic tests.
- [x] Use the fixture described in the design to exercise one fresh and one resumed real thread through already authorized subscriptions. Record a current-source citation, an active file reference, the treatment of uncertain archive candidates and, for a proposed remedy, links to the independent answers and actual peer critique for that recommendation. Missing review evidence fails the behavioral trial. Report any inaccessible live path separately from client test results.
- [x] Run the repository's changed-file checks. Record exact local commits and the desktop launch and rebase procedure. Verify the patch contains only the feature, tests and its local documentation. Leave upstream publication and changing the owner's daily installation outside this build.
