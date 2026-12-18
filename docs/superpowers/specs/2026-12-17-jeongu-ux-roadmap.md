# JeonGu UX Roadmap: Orca, Grok Bot & Top Harness Patterns

- **Date:** 2026-12-17 (Vancouver, UTC-7)
- **Owner request:** `jbk` in `mcp:launch:5abbaf57…` (`19:32:12`, `19:35:47`, `19:44:03`, and `19:59:10` Vancouver, 17 Dec 2026) — extract high-leverage UX patterns from Orca, Grok Bot, and top harnesses onto a parallel `JeonGu` branch and merge cleanly to reconcile with `t3-setup/jeongu-roadmap`.
- **Base Commit:** `8b2794c6f944b09a92484500a7abd4746c9e4ede` (`JeonGu` `main`)
- **Branch:** `docs/jeongu-ux-roadmap`
- **Scope:** Additive UX backlog **candidates** only — zero runtime code, test, hook, config, or host-install changes. All items below are parked candidates for reconciliation once `t3-setup/jeongu-roadmap` settles its consolidated roadmap (nothing here assumes unapproved V2 milestones are final). Governed by `Experience First` and `JeonGu/AGENTS.md` (performance without compromise, remote-ready WebSockets, multi-surface web/desktop/mobile).

---

## 1. Verified Baseline Already in `JeonGu` (`8b2794c6f9`)

Audited directly across `docs/user/`, `packages/contracts/`, `packages/client-runtime/`, `apps/desktop/`, `apps/server/`, `apps/web/`, and `apps/mobile-nitro/` so future slices extend existing seams instead of rebuilding them:

- **Side Chats:** `apps/server/src/orchestration-v2/Orchestrator.ts`, `apps/server/src/orchestration-v2/ProjectionStore.ts`, `apps/server/src/orchestration-v2/ContextHandoffService.ts`, `apps/server/src/orchestration-v2/CheckpointRestoreSafety.ts`, `apps/web/src/lib/sideChatPane.ts`, `apps/web/src/components/chat/useSideChat.ts`, `apps/web/src/components/ChatView.tsx`, `apps/mobile-nitro/src/features/thread/ThreadSideChatsRow.tsx`.
- **Mid-Stream Live Steering:** `steerTurn` in `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` and `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts` (`apps/server/src/orchestration-v2/Adapters/AdapterContract.test.ts`), wired in `apps/web/src/components/ChatView.tsx` (`threadCanSteer`, `steerNextQueuedMessage`, `thread.steerQueuedMessage`).
- **SQLite FTS5 Cross-Session Thread Search:** `apps/server/src/orchestration-v2/ThreadSearch.ts`, `apps/server/src/orchestration-v2/messageSearchIndex.ts` (`apps/server/src/orchestration-v2/ThreadSearch.test.ts`), `apps/web/src/components/ThreadSearchMatch.tsx`, wired into `apps/web/src/components/CommandPalette.tsx` and `apps/web/src/components/Sidebar.tsx`.
- **Context/Token Usage, Limit Fallback & Composer `@` Mentions:** `apps/web/src/components/chat/ThreadDetailsUsage.tsx`, `apps/web/src/components/chat/ComposerPrimaryActions.tsx`, `apps/web/src/components/chat/ComposerUsageLimits.tsx` (`modelFallbackBannerItem`), `apps/web/src/components/chat/UsageLimitRecoveryBanner.tsx` (Resume at reset / Snooze until reset), `packages/contracts/src/settings.ts` (`fallbackModelSelection` for new drafts/launches when default hits 100% used), `apps/web/src/components/settings/ProjectDefaultsSettings.tsx`, `apps/web/src/components/chat/ChatComposer.tsx`, `apps/web/src/components/chat/composerCommandKey.ts`, `apps/web/src/components/ComposerPromptEditorTiptap.tsx`, `packages/contracts/src/composerContext.ts` (`#` PRs, `@` threads/projects/models, `:` skill expander, `$` skills, `/` commands), and automatic context-overflow portable handoffs (`docs/user/portable-handoffs.md`).
- **Workspace File/Markdown Editor, Diff & PR Review:** `apps/web/src/components/files/FilePreviewPanel.tsx` (editable workspace files via `useFileSaveSession`, rendered/raw Markdown toggle via `RENDER_MARKDOWN_STORAGE_KEY` & `ChunkedMarkdown`, and line-range inline comments via `FileCommentAnnotationEntry`), `apps/web/src/components/diffs/DiffCommentAnnotation.tsx`, `apps/web/src/components/diffs/AnnotatableCodeView.tsx`, `apps/web/src/components/pullRequest/PullRequestReviewAnnotation.tsx`, `apps/web/src/components/pullRequest/PullRequestMarkdownEditor.tsx`, `apps/web/src/components/chat/UserMessageReviewCommentCard.tsx`, `apps/web/src/hooks/useProactivePanels.ts`.
- **Embedded Browser Preview, Element Picker, Recording, Named Profiles & Takeover:** `apps/web/src/components/preview/PreviewPanel.tsx`, `apps/web/src/components/preview/PreviewChromeRow.tsx`, `apps/web/src/components/preview/AgentBrowserCursor.tsx`, `apps/web/src/components/preview/PreviewAnnotationSpeech.tsx`, `apps/web/src/components/preview/useDiscoveredLocalServers.ts`, `apps/web/src/components/preview/ThreadPreviewMiniPlayer.tsx`, `apps/web/src/components/chat/ImageAnnotationOverlay.tsx`; click-to-inspect DOM/CSS element picker & style-change annotations (`apps/desktop/src/preview/PickTarget.ts`, `apps/desktop/src/preview/PickPreload.ts`, `apps/desktop/src/preview/PickedElementPayload.ts`); browser video recording with keypress/mouse overlays (`apps/web/src/browser/browserRecording.ts`, `apps/desktop/src/preview/RecordingInput.ts`, `apps/desktop/src/preview/RecordingCursor.ts`); persistent/incognito named browser profiles & browser cookie import (`packages/contracts/src/browserProfile.ts`, `apps/web/src/components/RightPanelTabs.tsx`, `apps/desktop/src/ipc/methods/preview.ts` `getBrowserPartition`, `apps/desktop/src/preview/BrowserImport/BrowserImport.ts`); and preview **Take control / Release control** (`apps/web/src/browser/ServerBrowserSurface.tsx`, `packages/client-runtime/src/preview/serverBrowserStream.ts`, `apps/server/src/preview/ServerBrowser.test.ts`).
- **Desktop SnapShots, Live Devices, Terminals & Host Pressure:** Passive user-triggered desktop window screenshot + accessibility-tree capture (`apps/desktop/src/snapShot/DesktopSnapShot.ts`, `apps/desktop/src/snapShot/SnapShotAccessibility.ts`, `docs/user/snap-shot.md`); live iOS/Android `device_*` streaming & `agent-device` control (`packages/contracts/src/device.ts`, `docs/user/devices.md`); timeline rewind (`apps/web/src/components/chat/useTimelineRewind.browser.test.tsx`), voice (`apps/web/src/components/chat/VoiceInputPill.tsx`), terminal split panes (`terminal.split` / `terminal.splitVertical` in `apps/web/src/components/ChatView.tsx`), `apps/web/src/components/ThreadTerminalDrawer.tsx`, `apps/web/src/components/PersistentThreadTerminals.tsx`, `apps/web/src/components/ThreadPopoutHost.tsx` (settling a thread closes idle terminals and runs `stopOnSettle` / `runOnSettle`), `apps/web/src/components/sidebar/SidebarHostPressureWarning.tsx`, `apps/web/src/components/search/ProjectContentSearchDialog.tsx`.
- **Bot Team Roster, Workflows Inbox, Event Triggers & Scheduled Tasks:** `apps/web/src/components/team/SidebarTeamSection.tsx` & `apps/web/src/components/team/useProjectTeams.ts` (reads `team/<bot>/profile.json`), `apps/web/src/components/workflows/WorkflowInbox.tsx`, `apps/web/src/components/workflows/DecisionCard.tsx`, `apps/web/src/components/workflows/WorkflowDefinitionEditor.tsx`, `apps/server/src/workflows/WorkflowEngine.ts`, `apps/server/src/workflows/triggers.ts` (schedules `every`/`daily`, webhooks, and issue/PR triggers + `ask(...)` human approvals + shared `store`), `apps/server/src/scheduledTasks/ScheduledTaskService.ts`, `apps/web/src/components/settings/ScheduledTasksSettings.tsx`.

---

## 2. Candidate Additive UX Backlog (Verified Gaps / Extensions vs. `8b2794c6f9`)

*(Note: prior candidate `UX-7` — editable workspace Markdown tab with inline comments — was moved to Section 1 and dropped after verifying `apps/web/src/components/files/FilePreviewPanel.tsx` already implements file editing, rendered/raw Markdown toggling, and line-range inline comments.)*

### Track A — From Orca (`1.4.313`, observed in local PC install)

1. **UX-1 · Background Windows GUI Control (Focus-Safe)**
   - **Outcome:** Build beyond passive user-triggered `SnapShot` captures (`apps/desktop/src/snapShot/SnapShotAccessibility.ts`) so agents can drive native Windows desktop apps (Blender, local creative/media tools, external browsers) via UI Automation / WinForms / user32 window messages *without stealing foreground focus or pointer*, returning a compact indexed accessibility tree and measured `delivery: "background" | "foreground"`. Focus-stealing actions refuse unless explicitly approved.
   - **Candidate seam:** New desktop-control toolkit beside `preview_*` / `device_*`, reusing accessibility patterns from `apps/desktop/src/snapShot/SnapShotAccessibility.ts` + explicit desktop permission gate (Windows desktop surface; gracefully flagged unavailable on web/mobile).

2. **UX-2 · Multi-Pane Desktop Split Workspace & Quiet Non-Focus-Stealing File/Diff Tabs**
   - **Outcome:** While desktop web already supports terminal splits (`terminal.split` / `terminal.splitVertical` in `apps/web/src/components/ChatView.tsx`), a single-tab right panel (`apps/web/src/components/RightPanelTabs.tsx`), and pop-out windows (`apps/web/src/components/ThreadPopoutHost.tsx`), and mobile has `apps/mobile-nitro/src/navigation/splitView.ts`, add multi-pane side-by-side workspace splits (chat + diff + preview + terminal simultaneously inside one desktop window) and a quiet background-tab mode so agent-opened files/diffs do not yank keyboard focus unless explicitly requested.
   - **Candidate seam:** `apps/web/src/components/AppSidebarLayout.tsx`, `apps/web/src/components/DiffPanelShell.tsx`, `apps/web/src/components/preview/RightPanelResizeHandle.tsx`, `apps/web/src/hooks/useProactivePanels.ts`.

3. **UX-3 · Per-Worktree Browser Profile Cloning & Server-Enforced Preview URL Guard**
   - **Outcome:** Extending existing named browser profiles (`packages/contracts/src/browserProfile.ts`, `apps/desktop/src/ipc/methods/preview.ts`) and click-to-inspect annotations (Section 1), add one-click **per-worktree browser profile cloning** (copying a named persistent profile into an isolated worktree partition so parallel worktree agents keep signed-in sessions without clobbering shared cookies/storage) plus a **server-enforced URL allowlist/navigation guard** before agent `preview_*` actions (keeping secrets out of command args).
   - **Candidate seam:** `packages/contracts/src/browserProfile.ts`, `apps/desktop/src/ipc/methods/preview.ts`, `apps/web/src/browser/BrowserProfileReporter.ts`, `apps/server/src/preview/`.

4. **UX-4 · Mid-Thread Multi-Account Switcher & Calibrated Quota-Aware Rollover**
   - **Outcome:** Extending existing pooled usage display (`apps/web/src/components/chat/ThreadDetailsUsage.tsx`), new-draft `fallbackModelSelection` at 100% exhaustion (`apps/web/src/components/chat/ComposerUsageLimits.tsx`), and reset/snooze banners (`apps/web/src/components/chat/UsageLimitRecoveryBanner.tsx`), add a one-click **mid-thread account switcher** and seamless session rollover when an active account hits calibrated `tight`/`low` headroom before exhaustion, paired with candidate quota-aware tier routing in `apps/server/src/orchestration-v2/DispatchPolicy.ts`.
   - **Candidate seam:** `apps/web/src/components/chat/UsageLimitRecoveryBanner.tsx`, `apps/web/src/components/chat/ComposerUsageLimits.tsx`, `apps/server/src/orchestration-v2/DispatchPolicy.ts`.

5. **UX-5 · Live Cross-Worktree Ops Strip (`worktree ps` + Liveness & Retry-Breaker Badges)**
   - **Outcome:** Add one compact workspace overview strip across all active worktrees showing branch, live worker liveness (`running` / `exited` / `unverifiable` / `circuit-broken`), discovered localhost ports, and linked PR/issue refs — avoiding tab-hopping across individual thread details cards. Pair with runtime liveness discipline (never auto-retry on `unverifiable`; trip a hard retry breaker automatically).
   - **Candidate seam:** `apps/web/src/components/sidebar/`, `apps/web/src/components/ThreadStatusIndicators.tsx`, `apps/server/src/orchestration-v2/`.

6. **UX-6 · Auto-Closing Worker Helper Panes & On-Demand Progressive Skill References**
   - **Outcome:** Beyond thread-settle terminal cleanup (`stopOnSettle`), auto-close worker/subagent-opened helper terminals and tabs when a worker finishes unless pinned (`keep-open`). Pair with candidate deferred skill loading so skills ship a tiny Turn-1 trigger stub and pull version-matched branch references (`--reference`) only when an edge case occurs.
   - **Candidate seam:** `apps/web/src/components/ThreadTerminalDrawer.tsx`, `apps/web/src/components/PersistentThreadTerminals.tsx`, provider skill-loading seam (`apps/server/src/provider/Drivers/`).

### Track B — From Grok Bot / Grok Build

7. **UX-8 · "Teach a Task" (Demonstration Recording → Structured Draft Skill/Workflow)**
   - **Outcome:** Extend existing browser video recording (`apps/web/src/browser/browserRecording.ts`, `apps/desktop/src/preview/RecordingInput.ts`) — and candidate UX-1 desktop sessions — to capture a structured DOM/action trace alongside the walkthrough, auto-distill it into an editable draft skill or workflow (explicit inputs, deterministic checks, and human-only approval walls), and review it before saving.
   - **Candidate seam:** `apps/web/src/browser/browserRecording.ts`, `apps/desktop/src/preview/RecordingInput.ts`, `apps/web/src/components/workflows/WorkflowDefinitionEditor.tsx`.

8. **UX-9 · Teammate Role Cards (`decisions.md` Context), Inter-Bot Handoffs & File-Watcher Triggers**
   - **Outcome:** Extending the existing bot team sidebar (`apps/web/src/components/team/SidebarTeamSection.tsx`), `WorkflowInbox.tsx` / `DecisionCard.tsx`, and existing schedule/webhook/issue-PR triggers (`apps/server/src/workflows/triggers.ts`), add persistent role cards surfaced with locked project `decisions.md` constraints/holds, structured inter-bot handoff cards in the inbox, and local **file-watcher triggers** (`fileWatch`) strictly gated behind human approval.
   - **Candidate seam:** `apps/web/src/components/team/SidebarTeamSection.tsx`, `apps/web/src/components/workflows/WorkflowInbox.tsx`, `apps/web/src/components/workflows/DecisionCard.tsx`, `apps/server/src/workflows/WorkflowEngine.ts`, `apps/server/src/workflows/triggers.ts`.

### Track C — From Other Top Harness UXes (Devin / Cursor / Claude Code / Conductor)

9. **UX-10 · Extend Human Takeover & Hand-Back to `device_*` and UX-1 Desktop Sessions**
   - **Outcome:** Mirror the preview browser's existing **Take control / Release control** flow (`apps/web/src/browser/ServerBrowserSurface.tsx`, `packages/client-runtime/src/preview/serverBrowserStream.ts`) onto live `device_*` sessions and candidate UX-1 desktop control so the user can pause an active agent to complete logins, MFA, CAPTCHAs, or visual tweaks directly, revoke stale refs, and hand back with a fresh re-snapshot.
   - **Candidate seam:** `apps/web/src/components/device/`, `packages/contracts/src/device.ts`, and UX-1 desktop control.

10. **UX-11 · `@decision` / `@diff` Composer Chips & Pre-Compaction Handoff-Threshold Cue**
    - **Outcome:** Extend existing composer mentions and inline chips (`packages/contracts/src/composerContext.ts`, `apps/web/src/components/chat/composerCommandKey.ts`, `apps/web/src/components/chat/ChatComposer.tsx`, `apps/web/src/components/composerInlineChip.ts`) with `@decision` (inserting locked project `decisions.md` entries) and `@diff` (active git diff hunk), and add a proactive **pre-compaction handoff-threshold cue** onto `apps/web/src/components/chat/ThreadDetailsUsage.tsx` and `apps/web/src/components/chat/ComposerPrimaryActions.tsx` warning before auto-compaction/overflow triggers.
    - **Candidate seam:** `packages/contracts/src/composerContext.ts`, `apps/web/src/components/chat/composerCommandKey.ts`, `apps/web/src/components/chat/ChatComposer.tsx`, `apps/web/src/components/chat/ThreadDetailsUsage.tsx`, `apps/web/src/components/chat/ComposerPrimaryActions.tsx`.

---

## 3. Performance, Multi-Surface & Architecture Guardrails

- **No performance regressions:** All new panels/strips must avoid chatty WebSocket broadcasts, GPU-heavy CSS animations, or unvirtualized lists (`docs/internals/16_performance-regressions.md`).
- **Multi-surface honesty:** Core web/desktop/mobile UX stays shared; desktop-only capabilities (`UX-1` Windows GUI control) degrade cleanly with explicit capability flags over remote/mobile links.
- **No prose backstops:** Every UX safety wall (focus-stealing guard, URL allowlist guard, routine approval, human-only takeover/decision gates) is enforced in server/UI code, never prompt prose.

## 4. Not Covered / Explicitly Deferred

- **Managed always-on cloud VM hosting** (Grok Bot's remote cloud desktop) — `JeonGu` stays local-first + existing SSH/Tailscale/T3 Connect remote runtimes.
- **Third-party plugin marketplace / sandboxed extension runtime** (Orca's full plugin SDK) — explicitly excluded to keep `JeonGu` extensions on built-in surfaces and thin compile-time-typed in-repo modules.
- **Host `.exe` installs or `T3-memory` edits** — this branch is strictly a docs candidate backlog inside `JeonGu`.

## 5. Reconciliation Plan

- Merges onto `JeonGu` `main` cleanly with zero conflict against `T3-memory`.
- Individual `UX-#` items remain parked candidates until `jbk` selects them (during or after `t3-setup/jeongu-roadmap` V2 reconciliation), each landing as its own `100–400 LOC` vertical worktree slice.
