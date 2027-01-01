# Subagents and delegation

For parallel edits, ask the agent to delegate each task in a separate Git worktree. **Uncommitted edits stay behind.** Without isolation, agents can edit the same files.

- **Same machine**. The worktree starts at the parent thread's commit. Commit any required edits first.
- **[Linked machine](./remote-access.md#link-another-environment)**. The worktree uses the target project's remote default branch when available. If it needs changes from your feature branch, give the agent a patch or a commit it can fetch.

Use `@` to suggest another model. A delegated agent can't exceed the parent's [permissions](./permission-modes.md).

Expand the work duration or tap the mobile agent count. Open a delegated thread to send instructions or approve work. Provider-native agents are read-only here. Message their parent instead.

Stopping the parent also stops delegated work. Finish or cancel it before archiving. Ask the parent to [watch PRs](./source-control.md#linked-pull-requests-and-watching).

A delegated agent's answer reaches the parent as soon as it is given, even if a command or helper it started is still running. It shows as waiting until that work ends. Until then, or if that work fails or is cancelled, its approval does not count. Ask it to confirm, or run a new review.

When two reviews in a row don't accept an agent's work, it is told to stop and rethink the task before it changes anything else, and then it goes on. After six it brings you the open points. Your next message in its thread lets it continue.
