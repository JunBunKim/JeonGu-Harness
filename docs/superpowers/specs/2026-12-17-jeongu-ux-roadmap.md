# JeonGu UX Roadmap: Orca, Grok Bot & Top Harness Patterns

- **Date:** 2026-12-17 (Vancouver, UTC-7)
- **Owner request:** `jbk` in `mcp:launch:5abbaf57…` (`19:32:12`, `19:35:47`, and `19:44:03` Vancouver, 17 Dec 2026) — extract high-leverage UX patterns from Orca, Grok Bot, and top harnesses onto a parallel `JeonGu` branch and merge cleanly to reconcile with `t3-setup/jeongu-roadmap`.
- **Base Commit:** `8b2794c6f944b09a92484500a7abd4746c9e4ede` (`JeonGu` `main`)
- **Branch:** `docs/jeongu-ux-roadmap`
- **Scope:** Additive UX backlog **candidates** only — zero runtime code, test, hook, config, or host-install changes. Milestone labels below are tentative fit notes for reconciliation once `t3-setup/jeongu-roadmap` settles its consolidated roadmap (nothing here assumes unapproved V2 milestones are final). Governed by `Experience First` and `JeonGu/AGENTS.md` (performance without compromise, remote-ready WebSockets, multi-surface web/desktop/mobile).

---

## 1. Verified Baseline Already in `JeonGu` (`8b2794c6f9`)

Audited directly across `apps/server`, `apps/web`, and `apps/mobile-nitro` so future slices extend existing seams instead of rebuilding them:

- **Side Chats:** `apps/server/src/orchestration-v2/{Orchestrator,ProjectionStore,ContextHandoffService,CheckpointRestoreSafety}.ts`, `apps/web/src/lib/sideChatPane.ts`, `apps/web/src/components/chat/useSideChat.ts`, `apps/web/src/components/ChatView.tsx`, `apps/mobile-nitro/src/features/thread/ThreadSideChatsRow.tsx`.
- **Mid-Stream Live Steering:** `steerTurn` in `apps/server/src/orchestration-v2/Adapters/{ClaudeAdapter,CodexAdapter}.ts` (`apps/server/src/orchestration-v2/Adapters/AdapterContract.test.ts`), wired in `apps/web/src/components/ChatView.tsx` (`threadCanSteer`, `steerNextQueuedMessage`, `thread.steerQueuedMessage`).
- **SQLite FTS5 Cross-Session Thread Search:** `apps/server/src/orchestration-v2/ThreadSearch.ts`, `apps/server/src/orchestration-v2/messageSearchIndex.ts` (`ThreadSearch.test.ts`), `apps/web/src/components/ThreadSearchMatch.tsx`, wired into `apps/web/src/components/CommandPalette*` and `apps/web/src/components/Sidebar.tsx`.
- **Context/Token Usage & Composer `@` Mentions:** `apps/web/src/components/chat/ThreadDetailsUsage.tsx`, `ComposerPrimaryActions.tsx`, `ComposerUsageLimits.tsx`, `UsageLimitRecoveryBanner.tsx`, `ChatComposer.tsx`, `composerCommandKey.ts`, `apps/web/src/components/ComposerPromptEditorTiptap.tsx`.
- **Diff, PR & Markdown Review:** `apps/web/src/components/diffs/DiffCommentAnnotation.tsx`, `AnnotatableCodeView.tsx`, `apps/web/src/components/pullRequest/PullRequestReviewAnnotation.tsx`, `PullRequestMarkdownEditor.tsx`, `apps/web/src/components/chat/UserMessageReviewCommentCard.tsx`.
- **Embedded Browser Preview & Port Discovery:** `apps/web/src/components/preview/PreviewPanel.tsx`, `PreviewChromeRow.tsx`, `AgentBrowserCursor.tsx`, `PreviewAnnotationSpeech.tsx`, `useDiscoveredLocalServers.ts`, `ThreadPreviewMiniPlayer.tsx`, `apps/web/src/components/chat/ImageAnnotationOverlay.tsx`.
- **Timeline Rewind, Voice, Terminals & Host Pressure:** `apps/web/src/components/chat/useTimelineRewind.browser.test.tsx`, `VoiceInputPill.tsx`, `apps/web/src/components/ThreadTerminalDrawer.tsx`, `PersistentThreadTerminals.tsx`, `ThreadPopoutHost.tsx`, `apps/web/src/components/sidebar/SidebarHostPressureWarning.tsx`, `apps/web/src/components/search/ProjectContentSearchDialog.tsx`.
- **Bot Roster, Inbox & Scheduled Tasks:** `apps/web/src/components/team/SidebarTeamSection.tsx`, `apps/web/src/components/workflows/{WorkflowInbox,DecisionCard,WorkflowDefinitionEditor}.tsx`, `apps/server/src/workflows/WorkflowEngine.ts`, `apps/server/src/scheduledTasks/ScheduledTaskService.ts`, `apps/web/src/components/settings/ScheduledTasksSettings.tsx`.

---

## 2. Candidate Additive UX Backlog (Verified Gaps / Extensions vs. `8b2794c6f9`)

### Track A — From Orca (`1.4.313`, observed in local PC install)

1. **UX-1 · Background Windows GUI Control (Focus-Safe)**
   - **Outcome:** Agents drive native Windows desktop apps (Blender, local creative/media tools, external browsers) via UI Automation / WinForms / user32 window messages *without stealing foreground focus or pointer*, returning a compact indexed accessibility tree and measured `delivery: "background" | "foreground"`. Focus-stealing actions refuse unless explicitly approved.
   - **Candidate seam:** New desktop-control toolkit beside `preview_*` / `device_*` + explicit desktop permission gate (Windows desktop surface; gracefully flagged unavailable on web/mobile).

2. **UX-2 · Multi-Pane Desktop Split Workspace & Quiet Non-Focus-Stealing File/Diff Tabs**
   - **Outcome:** Split chat, diff, terminal, preview, and Markdown views side-by-side inside one desktop workspace (mobile already has `apps/mobile-nitro/src/navigation/splitView.ts`; desktop web relies on right panel + popouts); allow agents to open changed files/diffs quietly in background tabs without yanking keyboard focus unless explicitly requested.
   - **Candidate seam:** `apps/web/src/components/AppSidebarLayout.tsx`, `apps/web/src/components/DiffPanelShell.tsx`, `apps/web/src/components/preview/RightPanelResizeHandle.tsx`.

3. **UX-3 · Visual Design Mode & Persistent Browser Profiles on `PreviewPanel`**
   - **Outcome:** Extend `PreviewPanel` / `PreviewAnnotationSpeech` with click-to-inspect DOM/CSS element selection (attaching exact selector, computed style, and cropped screenshot to the next turn) plus persistent named browser session profiles (clonable per worktree so logins/cookies survive). Guard URLs before acting and keep secrets out of command args.
   - **Candidate seam:** `apps/web/src/components/preview/` + server preview bridge (`apps/web/src/browser/BrowserProfileReporter.ts`).

4. **UX-4 · Smart Multi-Account Switcher & Quota-Aware Session Rollover**
   - **Outcome:** Extend `apps/web/src/components/chat/ComposerUsageLimits.tsx` and `UsageLimitRecoveryBanner.tsx` with live multi-account headroom and one-click account switching / seamless rollover when an account hits `tight`/`low`, pairing cleanly with candidate quota-aware tier routing in `apps/server/src/orchestration-v2/DispatchPolicy.ts`.
   - **Candidate seam:** `ComposerUsageLimits.tsx`, `UsageLimitRecoveryBanner.tsx`, `DispatchPolicy.ts`.

5. **UX-5 · Live Cross-Worktree Ops Strip (`worktree ps` + Liveness & Retry-Breaker Badges)**
   - **Outcome:** One compact workspace overview across active worktrees showing branch, live worker liveness (`running` / `exited` / `unverifiable` / `circuit-broken`), discovered localhost ports, and linked PR/issue refs — avoiding tab-hopping across threads. Pair with runtime liveness discipline (never auto-retry on `unverifiable`; trip a hard retry breaker automatically).
   - **Candidate seam:** `apps/web/src/components/sidebar/`, `apps/web/src/components/ThreadStatusIndicators.tsx`, `apps/server/src/orchestration-v2/`.

6. **UX-6 · Auto-Closing Helper Panes & On-Demand Progressive Skill References**
   - **Outcome:** Worker-opened helper terminals/tabs close automatically when a worker finishes unless pinned (`keep-open`). Pair with candidate deferred skill loading so skills ship a tiny Turn-1 trigger stub and pull version-matched branch references (`--reference`) only when an edge case occurs.
   - **Candidate seam:** `apps/web/src/components/ThreadTerminalDrawer.tsx` + provider skill-loading seam.

7. **UX-7 · General Workspace Markdown Spec & Proposal Editor Tab**
   - **Outcome:** Generalize `apps/web/src/components/pullRequest/PullRequestMarkdownEditor.tsx` into an editable split/rendered Markdown tab for workspace files (`PROPOSAL.md`, `ROADMAP.md`, `decisions.md`) with inline comment anchors directly inside `JeonGu`.
   - **Candidate seam:** `apps/web/src/components/files/`, `apps/web/src/components/DiffPanelShell.tsx`, `PullRequestMarkdownEditor.tsx`.

### Track B — From Grok Bot / Grok Build

8. **UX-8 · "Teach a Task" (Visual Demonstration → Structured Draft Skill)**
   - **Outcome:** Record a short walkthrough in `PreviewPanel` (or UX-1 desktop control), auto-distill the captured actions into a structured draft skill (explicit inputs, deterministic checks, and human-only approval walls), and review/edit it before saving — turning recurring creative or ops workflows into reusable skills without hand-writing prose.
   - **Candidate seam:** `apps/web/src/components/preview/` recorder + `apps/web/src/components/workflows/WorkflowDefinitionEditor.tsx`.

9. **UX-9 · Teammate Bot Workspace & Event-Driven Routines (Extending Existing Inbox & Schedules)**
   - **Outcome:** Layer Grok Bot's "named coworker" ergonomics onto `SidebarTeamSection.tsx`, `WorkflowInbox.tsx`, and `ScheduledTaskService.ts`: persistent role cards showing locked project `decisions.md` context, clean inter-bot handoff cards, and event-driven triggers (file/PR/webhook routines) strictly gated behind human approval.
   - **Candidate seam:** `apps/web/src/components/team/SidebarTeamSection.tsx`, `apps/web/src/components/workflows/{WorkflowInbox,DecisionCard}.tsx`, `apps/server/src/workflows/WorkflowEngine.ts`, `apps/server/src/scheduledTasks/ScheduledTaskService.ts`.

### Track C — From Other Top Harness UXes (Devin / Cursor / Claude Code / Conductor)

10. **UX-10 · One-Click Human Takeover & Hand-Back on Live Preview/Device/Desktop Sessions**
    - **Outcome:** Explicit **Take over** button while an agent drives `PreviewPanel`, `device_*`, or UX-1 desktop windows so the user can handle logins, MFA, CAPTCHAs, or visual tweaks directly, followed by **Hand back** so the agent re-snapshots and resumes from the updated state.
    - **Candidate seam:** `apps/web/src/components/preview/PreviewChromeRow.tsx`, `apps/web/src/components/device/`, and UX-1 desktop control.

11. **UX-11 · `@decision` / `@diff` Composer Chips & Handoff-Threshold Cue**
    - **Outcome:** Extend existing `@` mentions (`apps/web/src/components/chat/composerCommandKey.ts`, `apps/web/src/components/chat/ChatComposer.tsx`, `apps/web/src/components/composerInlineChip.ts`) with `@decision` (inserting locked project `decisions.md` entries) and `@diff` (active git diff hunk), and add a handoff-threshold marker onto existing token/context usage (`apps/web/src/components/chat/ThreadDetailsUsage.tsx`, `apps/web/src/components/chat/ComposerPrimaryActions.tsx`) once native thread rollover lands.
    - **Candidate seam:** `apps/web/src/components/chat/{composerCommandKey.ts,ChatComposer.tsx,ThreadDetailsUsage.tsx,ComposerPrimaryActions.tsx}`.

---

## 3. Performance, Multi-Surface & Architecture Guardrails

- **No performance regressions:** All new panels/strips must avoid chatty WebSocket broadcasts, GPU-heavy CSS animations, or unvirtualized lists (`docs/internals/16_performance-regressions.md`).
- **Multi-surface honesty:** Core web/desktop/mobile UX stays shared; desktop-only capabilities (`UX-1` Windows GUI control) degrade cleanly with explicit capability flags over remote/mobile links.
- **No prose backstops:** Every UX safety wall (focus-stealing guard, URL guard, routine approval, human-only takeover/decision gates) is enforced in server/UI code, never prompt prose.

## 4. Not Covered / Explicitly Deferred

- **Managed always-on cloud VM hosting** (Grok Bot's remote cloud desktop) — `JeonGu` stays local-first + existing SSH/Tailscale/T3 Connect remote runtimes.
- **Third-party plugin marketplace / sandboxed extension runtime** (Orca's full plugin SDK) — deferred until core architecture milestones stabilize.
- **Host `.exe` installs or `T3-memory` edits** — this branch is strictly a docs candidate backlog inside `JeonGu`.

## 5. Reconciliation Plan

- Merges onto `JeonGu` `main` cleanly with zero conflict against `T3-memory`.
- Individual `UX-#` items remain parked candidates until `jbk` selects them (during or after `t3-setup/jeongu-roadmap` V2 reconciliation), each landing as its own `100–400 LOC` vertical worktree slice.
