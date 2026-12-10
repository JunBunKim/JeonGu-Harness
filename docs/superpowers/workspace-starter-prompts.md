# Workspace starter prompts

Claude Fable 5.2 drafted eight actions at maximum effort. Codex reviewed the actual drafts against the shared handoff procedure, the existing composer and the project’s earlier failures. Selecting a starter inserts the following text into the draft. The owner can edit it before sending.

## Hand off this task to a fresh thread

Use the shared handoff skill for this task. Check my requests against the thread record, including side requests. Update the owning project's existing pickup with the revision, uncommitted work, verified progress, pending jobs and exact next step. Keep this thread open while anything needs its result or my answer. When ready, follow the skill to release the claim and start one successor in the owning project and worktree. Link it, reusing it on retry. If launch is unavailable, give me the one-line restart prompt.

## Use existing tools and prior work

Before starting this task, check the current catalog descriptions, project pickup, decisions and active work for something we can reuse. Open only the relevant instructions. Identify the best match, where it works, and any access or catalog gap. Respect user-only skills and existing claims. Continue the authorized task using what fits. If an existing thread owns the same work, link it and explain what is already covered.

## Check this was cross-reviewed

Check the review for this exact recommendation and revision. Link the independent Claude and Codex assessments and the exchange that tested the proposed remedy. State the strongest objection and what changed. If a required review is missing, obtain it before recommending the remedy, using the existing project review procedure. If a reviewer is unavailable, identify the gap. For routine work outside that rule, say why in one line.

## Verify your last report

Check the consequential claims in your last report against evidence I can inspect. For each, give the result and the file, command or observation that establishes it. Identify the app, build, project or provider where that distinction matters. Inspect the actual output for a visual or audio claim. Rerun the smallest authorized check where evidence is missing, correct any overstatement and list what remains unverified.

## Show open work and pending decisions

Read this project's pickup, active claims, recent threads and decisions. Link each active task to its holder and next step. Check later replies before listing anything as waiting on me. Distinguish a pending result, a blocker and a decision only I can make. Flag incomplete sources and uncertain ownership. Leave threads and claims as they are.

## Audit this workspace

Audit the owning project as a fresh thread would encounter it. Read its instructions, pickup, decisions and active work. Look for conflicting guidance, duplicate helpers, unregistered skills and broken paths. Use the existing inventory verifier when skill organization is in scope. If a review is missing, identify the specific recommendation. Report the most consequential findings first, cite the evidence, and distinguish ongoing changes from stale records. Keep this pass read-only.

## Clean up conflicting instructions

Find instructions that give different answers about the same task. Trace both to their sources, identify the current decision and show what a fresh thread sees first. Propose the smallest correction in the file that owns the guidance. Identify affected generated copies or active claims. Obtain the project's required independent review of the remedy and link the exchange. If a required reviewer is unavailable, name the missing review and mark the proposal provisional. Leave the edits for a separate request.

## Plan a file reorganization

Plan how to organize this project's files and the loose files I named. Trace callers and links, including relevant skills, rules, scheduled tasks and project scripts. For each proposed move, list the source, destination, affected references, verification and undo step. Flag active or uncertain files and keep them in place. Have Claude and Codex challenge the proposed moves and link their exchange. If a required reviewer is unavailable, name the missing review and mark the plan provisional. Leave all files in place.

## What changed in review

- A handoff preserves side requests and uncommitted work. Reread the relevant thread record and use the owning project’s existing pickup. A pending delegate can require action on its findings. The draft keeps responsibility in the original thread and uses the skill’s restart fallback and one-successor rule. It also drops the hard-coded skill-file fallback and the unconditional write to a decisions file. [Shared handoff procedure](C:/Users/junny/.shared-skills/skills/handoff/SKILL.md)
- The reuse prompt checks short catalog descriptions and existing claims. It opens only the instructions needed for the task. Finding a local file or a provider-specific skill is separate from having permission to use it.
- Checking a review and verifying a report answer different questions. The former needs an exchange about the exact remedy. The latter needs reproducible evidence on the target the owner actually uses. Running in T3 Code (Dev) alone cannot establish that a feature shipped in Nightly.
- The workspace audit allows one decisive piece of evidence, such as a reproducibly broken path. The status prompt checks later replies before bringing an old decision back. Cleanup and reorganization produce proposals, with file changes left for a separate request. A file move needs a caller check and an undo step.
- The file-move prompt asks only about the project and loose files identified by the owner. On this PC, the standing rules and quota skill refer to the copy of `t3-quota.py` in Documents. The location alone is insufficient evidence for a move.

[Original Fable drafts, incident examples and objections](t3-thread://v2/cd801020-428d-4f15-85aa-be6f86e9a07c/thread:delegated-task:command%3Amcp%3Aab6221aa-8c1e-42b3-b38b-e544b8d34df7%3Adelegate-task%3A4401ab3c-a6ff-4517-9bc6-f26359732678) · [Earlier independent picker review](t3-thread://v2/cd801020-428d-4f15-85aa-be6f86e9a07c/thread:delegated-task:command%3Amcp%3Aab6221aa-8c1e-42b3-b38b-e544b8d34df7%3Adelegate-task%3A3f8bef98-74dd-4568-8478-8df07df25419)
