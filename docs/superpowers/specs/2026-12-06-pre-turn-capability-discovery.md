# Find existing capabilities before a T3 task starts

Design reviewed on December 6, 2026. The Workspace prompts button lets the owner inspect the catalog. This proposal would also make the host consult it automatically before dispatching a task. Implementation and provider trials are pending.

## What the agent receives

For a new user task or delegated brief, T3 searches the registered catalog using the task text, the active project and worktree, and the selected provider. Project and provider restrictions still apply. Read cached skill and plugin descriptions, project script labels, and the T3 tools the session can discover. Mark missing, stale and capped sources in the result. An unreported provider leaves a gap in coverage.

Start with three suggestions and a combined 1,024-byte limit for their rendered text. These are trial limits. A suggestion names the capability and what it can do here. Separate intents can each receive a match. A task with no useful match adds no suggestion text. Full skill instructions and tool schemas load when needed. Explicit invocations keep the provider's existing syntax and permissions. Linking a suggested tool never authorizes a paid call or gives a thread access to another project.

## When T3 checks

Compute the result before dispatch of a new task message and before delivery of an actionable steering message. Reuse it for retries of the same message in the same project, worktree, provider and catalog revision. Reevaluate in a fresh thread, on a new task, or when capability availability changes. After compaction, restore the applicable suggestions when the adapter can deliver them. Preserve native resume, slash commands, approvals and answers to pending questions.

The ordinary start path already accepts separate provider context in `RunExecutionService.ts`. Steering has its own path in `ProviderTurnControlService.ts`. The adapter must support delivery on the particular path before the receipt can say the suggestions were sent. Appending text to the handoff in `ProviderTurnStartService.ts` can turn a native resume into a prompted turn. The provider context field currently handles MCP app content, so its suitability must be checked adapter by adapter before reuse.

## What the owner can check

Keep a receipt in the thread keyed to the task message. Record catalog revision and scope, entries scanned, eligibility exclusions, entries with a positive score, suggestions and rendered bytes, unreported sources, and how far delivery progressed. Show a later skill read or tool call only if T3 observed one. The receipt should let the owner distinguish a discovery miss, a ranking miss, a delivery issue and a suggestion the agent passed over.

## Minimum proof before enabling it

- Drive new, resumed, retried, delegated and steered tasks. Check that the first provider input for an eligible task already carries its suggestions, a retry does not duplicate them, and native resume and slash commands preserve their behavior.
- Include a skill disabled here, a user-only skill mentioned only in a description, a partial or stale catalog, a new registration, a same-named skill with a different owner and a compound request. Check that original user text and invocation identity survive unchanged.
- Freeze a small set of real requests and their expected capabilities before tuning. Include “too much context”, a request about beats in a clip, the finger-contact lab, unrelated tasks and mixed intents. Report expected skills in the first three results, false suggestions and misses. Report rendered bytes and measured latency for each supported provider.
- In a local baseline over 19 canonical shared skills, the existing typed-name ranker put the expected skill in its first three results for 5 of 11 relevant queries. It correctly returned nothing for one unrelated control. “BPM” found librosa and “finger contact” found WNT Thumb Lab. “Too much context” and “hand off current task to next thread” missed handoff. The sample used the owner's wording, exact names and paraphrases. [Queries, expected skills and actual results](../../../../fixture/skill-retrieval/2026-12-06T14-17-38.238Z.json)

[Independent Claude assessment](t3-thread://v2/cd801020-428d-4f15-85aa-be6f86e9a07c/thread:delegated-task:command%3Amcp%3Aab6221aa-8c1e-42b3-b38b-e544b8d34df7%3Adelegate-task%3Aec59e7fb-4a33-49c1-94fd-af70b570eb42) · [Claude critique of the host-side design and Codex's timing objection](t3-thread://v2/cd801020-428d-4f15-85aa-be6f86e9a07c/thread:delegated-task:command%3Amcp%3Aab6221aa-8c1e-42b3-b38b-e544b8d34df7%3Adelegate-task%3Ab1299f9c-bcac-4a79-b421-6c1bf7455269)
