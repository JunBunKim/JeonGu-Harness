# JeonGu UX Roadmap: Orca, Grok Bot & Top Harness Patterns

- **Date:** 2026-12-17 (Vancouver, UTC-7)
- **Base Commit:** `8b2794c6f944b09a92484500a7abd4746c9e4ede` (`JeonGu` `main`)
- **Branch:** `docs/jeongu-ux-roadmap` (parallel backlog branch; merge into `main` and reconcile with `t3-setup/jeongu-roadmap` once both roadmaps settle)
- **Scope:** Additive UX backlog only — zero runtime code, hook, config, or host-install changes. Every item below is governed by `Experience First` (tighten the core loop, zero bloat) and `JeonGu/AGENTS.md` (performance without compromise, remote-ready WebSocket design, multi-surface web/desktop/mobile awareness).

---

## 1. Verified Baseline Already in `JeonGu` (`8b2794c6f9`)

Audited directly on disk so future slices extend existing seams instead of duplicating them:

- **Diff & PR Review Annotations:** `apps/web/src/components/diffs/DiffCommentAnnotation.tsx`, `AnnotatableCodeView.tsx`, `pullRequest/PullRequestReviewAnnotation.tsx`, `chat/UserMessageReviewCommentCard.tsx`
- **Embedded Browser Preview & Port Discovery:** `apps/web/src/components/preview/PreviewPanel.tsx`, `AgentBrowserCursor.tsx`, `PreviewAnnotationSpeech.tsx`, `useDiscoveredLocalServers.ts`, `ThreadPreviewMiniPlayer.tsx`, `chat/ImageAnnotationOverlay.tsx`
- **Timeline Rewind & Command Palette:** `chat/useTimelineRewind.browser.test.tsx`, `CommandPalette.tsx`, `CommandPalettePortForwardItems.tsx`, `ThreadLinkPicker.tsx`
- **Composer Usage, Voice & Host Pressure:** `chat/ComposerUsageLimits.tsx`, `UsageLimitRecoveryBanner.tsx`, `chat/VoiceInputPill.tsx`, `sidebar/SidebarHostPressureWarning.tsx`
- **Bot Roster, Inbox & Terminals:** `team/SidebarTeamSection.tsx`, `workflows/WorkflowInbox.tsx`, `DecisionCard.tsx`, `WorkflowDefinitionEditor.tsx`, `ThreadTerminalDrawer.tsx`, `PersistentThreadTerminals.tsx`, `ThreadPopoutHost.tsx`
- **Project Content Search:** `search/ProjectContentSearchDialog.tsx`

---

## 2. Additive UX Backlog (Verified Missing from `JeonGu`)

### Track A — From Orca (`1.4.313`, verified from local install)

1. **UX-1 · Background Windows GUI Control (Focus-Safe)**
   - **Outcome:** Agents drive native Windows desktop apps (Blender, local media/creative tools, external browsers) via UI Automation / WinForms / user32 window messages *without stealing foreground focus or cursor*, returning a compact indexed accessibility tree and measured `delivery: "background" | "foreground"`. Focus-stealing actions refuse unless explicitly approved.
   - **Seam:** New server desktop-control toolkit beside `preview_*` / `device_*` + explicit desktop permission gate.
   - **Target:** Post-M3 / M5 (Desktop Windows surface; gracefully marked unavailable on web/mobile).

2. **UX-2 · Multi-Pane Split Workspace & Quiet Non-Focus-Stealing File/Diff Tabs**
   - **Outcome:** Split chat, diff, terminal, preview, and Markdown views side-by-side inside one workspace instead of bouncing to separate popout windows; allow agents to open changed files/diffs quietly in background tabs without yanking keyboard focus unless explicitly requested.
   - **Seam:** `apps/web/src/components/AppSidebarLayout.tsx`, `DiffPanelShell.tsx`, `RightPanelResizeHandle.tsx`.
   - **Target:** M5 (UX Polish).

3. **UX-3 · Visual Design Mode & Reusable Browser Profiles on `PreviewPanel`**
   - **Outcome:** Extend `PreviewPanel` / `PreviewAnnotationSpeech` with click-to-inspect DOM/CSS element selection (attaching exact selector, computed style, and cropped screenshot to the next turn) plus persistent named browser session profiles (clonable per worktree so logins/cookies survive). Keep secrets out of command args (`stdin`/secure fill) and guard URLs before acting.
   - **Seam:** `apps/web/src/components/preview/` + server preview bridge.
   - **Target:** M4 / M5.

4. **UX-4 · Smart Account Switcher & Quota-Aware Session Rollover**
   - **Outcome:** Surface live multi-account quota state in `ComposerUsageLimits` with one-click smart account switching (and seamless handoff rollover when an account hits `tight`/`low`), pairing directly with Milestone 2's quota-aware tier routing in `DispatchPolicy.ts`.
   - **Seam:** `apps/web/src/components/chat/ComposerUsageLimits.tsx`, `UsageLimitRecoveryBanner.tsx`, `apps/server/src/orchestration-v2/DispatchPolicy.ts`.
   - **Target:** M2 (aligned with Item 1 quota routing).

5. **UX-5 · Live Cross-Worktree Ops Strip (`worktree ps` + Liveness & Circuit-Breaker Badges)**
   - **Outcome:** One compact workspace overview showing every active worktree/branch, live worker state (`running` / `exited` / `unverifiable` / `circuit-broken`), discovered localhost ports, and linked PR/issue/decision refs — eliminating tab-hopping across 10 threads. Enforce Orca's liveness discipline (never auto-retry on `unverifiable`; trip a hard retry breaker automatically).
   - **Seam:** `apps/web/src/components/sidebar/`, `ThreadStatusIndicators.tsx`, `apps/server/src/orchestration-v2/`.
   - **Target:** M2 / M4.

6. **UX-6 · Auto-Closing Helper Panes & On-Demand Progressive Skill References**
   - **Outcome:** Helper terminals and temporary panes created by workers close automatically when the worker finishes unless pinned (`keep-open`). Extend Milestone 2's Deferred Skill Frontmatter (`Item 7`) so skills load a tiny Turn-1 trigger stub and pull version-matched branch references (`--reference`) only when an edge case actually occurs.
   - **Seam:** `ThreadTerminalDrawer.tsx` + provider skill-loading seam.
   - **Target:** M2.

7. **UX-7 · In-App Markdown Spec & Proposal Editor Tab**
   - **Outcome:** Open and edit `PROPOSAL.md`, `ROADMAP.md`, and `decisions.md` in a clean split/rendered Markdown tab directly inside `JeonGu` (with inline comment/approval anchors) rather than switching to an external editor.
   - **Seam:** `apps/web/src/components/files/` + `DiffPanelShell.tsx`.
   - **Target:** M5.

### Track B — From Grok Bot / Grok Build

8. **UX-8 · Side Chats (Zero-Pollution Contextual Branch)**
   - **Outcome:** Open an ephemeral side-chat drawer anchored to the current thread, diff, or selection to ask quick clarifying or debugging questions without adding tokens or noise to the main thread's context window (with an optional one-click "Apply/quote into main thread").
   - **Seam:** `ChatView.tsx` + lightweight ephemeral thread scope in server state (auto-pruned, never bloats `statev2.sqlite`).
   - **Target:** M2 / M5.

9. **UX-9 · "Teach a Task" (Visual Demonstration → Structured Draft Skill)**
   - **Outcome:** Record a short user walkthrough in `PreviewPanel` (or UX-1 desktop control), auto-distill the captured actions into a structured draft skill (explicit inputs, deterministic verification checks, and human-only approval walls), and review/edit it before saving — turning recurring creative or ops workflows into skills without hand-writing prose.
   - **Seam:** `preview/` recorder + `WorkflowDefinitionEditor.tsx` + skill store.
   - **Target:** M4 / M5 (pairs with creative proving-ground workflows).

10. **UX-10 · Mid-Stream Live Steering (Without Cancelling the Turn)**
    - **Outcome:** Let the user send a short course-correction into an actively running turn where the provider accepts mid-turn input (fallback: cleanly queued for the next step boundary with clear status badge), avoiding wasted work from hard-cancelling a 3-minute run.
    - **Seam:** `ChatView.tsx` composer + `ProviderTurnStartService.ts`.
    - **Target:** M1 / M2.

11. **UX-11 · Teammate Bot Workspace & Event-Driven Routines**
    - **Outcome:** Give `SidebarTeamSection` + `WorkflowInbox` a persistent "named coworker" workspace feel: clear role cards, locked project memory (`decisions.md`) visible on each bot, clean inter-bot handoff cards, and event-driven routines (file/PR/schedule triggers) strictly gated behind `schedule_task` HITL approval.
    - **Seam:** `team/SidebarTeamSection.tsx`, `workflows/WorkflowInbox.tsx`, `DecisionCard.tsx`, `WorkflowEngine.ts`.
    - **Target:** M4 (coordinate with `t3-setup/bot-teams`).

### Track C — From Other Top Harness UXes (Devin / Cursor / Claude Code / Conductor)

12. **UX-12 · One-Click Human Takeover & Hand-Back on Live Preview/Device/Desktop Sessions**
    - **Outcome:** Explicit **Take over** control while an agent drives `PreviewPanel`, `device_*`, or UX-1 desktop windows so the user can handle logins, MFA, CAPTCHAs, or visual tweaks directly, followed by **Hand back** so the agent re-snapshots and resumes from the updated state.
    - **Seam:** `preview/PreviewChromeRow.tsx`, `device/`, and UX-1 desktop control.
    - **Target:** M4 / M5.

13. **UX-13 · Contextual `@` Chips (`@decision`, `@thread`, `@diff`) & Live Context-Budget Bar**
    - **Outcome:** Extend `ComposerPromptEditorTiptap` with fuzzy `@decision`, `@thread`, and `@diff` chips (no manual path pasting) plus a compact context-fill meter showing exact distance to native handoff/rollover alongside `ComposerUsageLimits`.
    - **Seam:** `ComposerPromptEditorTiptap.tsx`, `composerInlineChip.ts`, `ComposerUsageLimits.tsx`.
    - **Target:** M2 (pairs with native handoff & compact context pre-hydration).

14. **UX-14 · Local Full-Text Cross-Session Search UI (SQLite FTS5)**
    - **Outcome:** Fast `Cmd/Ctrl+K` and sidebar search over indexed local threads, decisions, and diffs with highlighted snippets, provider/project/date filters, and one-click "Jump to turn" or "Quote into chat" — zero external observer LLM token spend.
    - **Seam:** `CommandPalette.tsx`, `search/`, and Milestone 2 SQLite FTS5 store.
    - **Target:** M2.

---

## 3. Performance, Multi-Surface & Architecture Guardrails

- **No performance regressions:** All new panels/strips must avoid chatty WebSocket broadcasts, heavy CSS animations, or unvirtualized lists (`docs/internals/16_performance-regressions.md`). Side Chats and FTS5 indexes must obey bounded retention/vacuum rules so `statev2.sqlite` stays small.
- **Multi-surface honesty:** Web, desktop, and mobile share the core UX (`UX-4`, `UX-5`, `UX-8`, `UX-10`, `UX-11`, `UX-13`, `UX-14`); desktop-only capabilities (`UX-1` Windows GUI control) degrade cleanly with clear capability flags over remote/mobile links.
- **No prose backstops:** Every UX safety wall (focus-stealing guard, URL guard, `schedule_task` routine approval, human-only takeover/decision gates) is enforced in server/UI code, never prompt prose.

## 4. Not Covered / Explicitly Deferred

- **Managed always-on cloud VM hosting** (Grok Bot's remote cloud desktop) — `JeonGu` stays local-first + existing SSH/Tailscale/T3 Connect remote runtimes.
- **Third-party plugin marketplace / sandboxed extension runtime** (Orca's full plugin SDK) — deferred until core `M1`–`M4` milestones stabilize.
- **Host `.exe` installs or `T3-memory` edits** — this branch is strictly a docs roadmap inside `JeonGu`.

## 5. Merge & Reconciliation Plan

- Lives cleanly on `JeonGu` branch `docs/jeongu-ux-roadmap` (anchored at `8b2794c6f9`), touching zero `T3-memory` files and zero `JeonGu` `main` code so `t3-setup/jeongu-roadmap` can finish `COMPLETE-ROADMAP-V2.md` in parallel without conflict.
- Once `COMPLETE-ROADMAP-V2.md` settles, merge `docs/jeongu-ux-roadmap` into `JeonGu` `main` (and link/fold selected UX items into the master milestone schedule), then open each chosen UX item as its own `100–400 LOC` vertical worktree slice.
