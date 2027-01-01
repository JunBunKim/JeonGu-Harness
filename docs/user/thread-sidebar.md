# Working with threads

## Work in one project

On web and desktop, wide windows show your projects in a bar on the left. Click a project to open the thread you used last there and list only that project's threads. New threads you start then belong to it. Opening a thread of another project, from search, a link or a notification, moves the bar to that project.

- **Every thread**: The top button lists all threads again and keeps the open one. Your own project and environment filters are set aside while a project is chosen, and come back unchanged.
- **Thread groups**: A group can hold threads of several projects. While a project is chosen, its actions reach only that project's threads, and **Add to group** offers only groups that have one there. **Edit group** still changes the name and icon everywhere.
- **Dots**: Amber means a thread in that project is waiting for you. Blue means one is working.
- **Arrange**: Drag projects to reorder them. Right-click one to pin or hide it, and use **+** to add a project or show a hidden one.

Turn the bar off in **Settings → General → Project bar** (per device).

## Start a thread

Choose **New thread** and a project. On web or desktop, Shift-click to use the current project. Mobile reuses the last project unless you turn off **Settings → General → Use last project**.

Threads in one checkout share files and a branch. Choose **New worktree** for isolation, or **New thread in this worktree** in the branch toolbar to share one. On web and desktop, Shift-click several models in a new Git thread to give each the same prompt in its own worktree.

Press `Cmd/Ctrl+Enter` to send and open another draft or, from an idle thread, advance to the next thread. Add Shift if that's already your send shortcut.

### Start without a project

Pick **No project** (`mod+alt+n` on web or desktop). **Turn into project** keeps the scratch folder in place. Use [Git actions](./source-control.md#show-git-actions) → **Initialize Git** for version control. Deleting the thread leaves its folder under `~/.t3/scratch`. Scratch threads aren't available inside a Git-managed T3 data directory.

## Move or repair a thread

Choose **Move to project…** on an idle thread. The conversation and link follow you. Files stay behind. [Moving between machines](./remote-access.md#continue-a-thread-on-another-machine) can transfer files too.

For a missing workspace, restore it and choose **Check again**, **Choose folder** for a worktree, or **Continue without project** for an empty folder. **Change project folder** affects every thread using that project folder.

## Find and organize work

- Search by title, branch, PR, project or message with `Cmd/Ctrl+K` or mobile thread search. Quote an exact phrase. Missing results? On web or desktop check **Projects → All environments** beside Search. Drag the left window edge to restore a hidden sidebar.
- **Copy reference** prefers the PR. Use **Copy link** (**Copy thread** on mobile) for the conversation or **Copy other → Thread ID** for scripts.
- Pin or drag threads to reorder them. On mobile use **Arrange threads**.
- Enable **Settings → Labs → Thread groups** on each machine. From the thread menu choose **Add to group**, **Move to group** or **Remove from group** (long-press → **More** on mobile). Use the group menu to start a thread, edit or ungroup. Reopen a settled member to find a fully settled group. Joining an entirely snoozed group can snooze the new member too.

### Inbox and Working buttons

With **Settings → General → Working section** on (the default, per device), **Inbox** and **Working** buttons sit below your drafts and pinned threads, above the active threads or project folders.

- **What each button covers**: **Inbox** covers threads that are idle, finished, or waiting for you. **Working** covers threads that are running, or waiting on subagents, watched PRs, or monitors. Each shows its number of threads, also at zero. Pinned, snoozed, and settled threads are not counted.
- **Fold either or both**: Click or tap a button to hide or show its threads. The device remembers your choice, and new activity does not unfold it. The thread you have open stays visible, search still finds hidden threads, and a folded **Inbox** shows when a thread needs you.
- **Newest activity first**: A thread goes to the top when you send it a message, or when it finishes, fails, or asks for input or approval. New and reopened threads also start at the top. Streaming replies and renames do not move it. In a project folder, it goes to the top of that folder, and the folders keep their order.
- **Move a thread yourself** (web/desktop): Drag a thread in **Active** to change its position. It stays there until it has new activity. You cannot reorder a running thread unless it is in a group. On mobile, you cannot move active threads while the setting is on.
- **Thread groups**: A group in **Active** moves with its newest activity, also while it is collapsed, and the thread with that activity lists first. Threads you fold do not count, and a group with no other threads is hidden. In **Pinned**, a group stays in place.

With the setting off, there are no buttons, and threads and groups keep their place when they run or finish. Groups in **Active** then list above ungrouped threads, and project folders list threads by your last message.

**Settings → General → Boring sidebar (group by project)** lists active threads in collapsible project folders. The buttons sit above the folders and apply to all of them. You cannot reorder threads inside a folder.

## Settle, snooze, and archive

Use the thread menu. On web and desktop, `mod+z` undoes a change while the notice is visible.

- **Snooze** until a preset time, **Custom…** or **Indefinitely**. Work continues. Input requests, errors and messages can wake it early. Expand **Snoozed** in the sidebar and choose **Wake thread**. Edit presets in **Settings → Threads → Snooze options**.
- **Settle** keeps the thread searchable. Reopen from **Settled** or send a message. Idle terminals close and [settle actions](./t3-json.md) can run. Check [worktree cleanup](./project-settings.md#storage-cleanup) before leaving uncommitted work.
- **Archive** removes it from search and blocks messages, including scheduled tasks. Restore in **Settings → Archive**.

On web and desktop, drag from **Settle**, **Un-settle** or **Wake** across several rows. Press `Esc` to cancel.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

## Link a pull request

Open PRs matching the branch link automatically. Right-click a PR link on web or desktop to link or unlink it. By default, seven idle days or a merged or closed PR can settle a thread. Other open linked PRs prevent PR-based settlement. Active work and pending input block automatic settlement.

Change the rules in **Settings → Threads** or choose the thread title → **Auto-settle behavior → Never**. See [PR watching](./source-control.md#linked-pull-requests-and-watching).

## Resume after a usage limit

Choose **Resume** in an empty composer after reset. If the provider gives a reset time, choose **Resume at reset** or **Snooze until reset**. Set defaults in **Settings → Threads**. Choose **Cancel auto-resume** to stop retries.

- **Delegated work** can wait up to five minutes for a known quota reset. For longer waits, the parent receives the limit and reset time. Settling or archiving the parent prevents automatic retries of its local subagents. A **Resume at reset** choice on the child still applies. Cancel a task you’ve replaced so it stays stopped.
- **Workflow steps** follow the workflow’s retry policy. You can still choose **Resume at reset** on a specific step.

## Side chats

On web or desktop send `/side <question>` or `/btw <question>`, or select reply text and choose **Ask in side chat**. The side chat shares the parent's folder, permissions and starting context. Find it under **Side chats** in thread details or above the mobile composer. Choose **Add to chat** to bring back results. Deleting or archiving the parent also affects its side chats.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

Side chats and [subagents](./subagents.md) open beside the thread. Cmd/Ctrl-click to open in the main view. Change the default in **Settings → Chat**. For a separate desktop window enable **Settings → Labs → Thread pop-out windows** and choose **Pop out into window** from the thread menu.
