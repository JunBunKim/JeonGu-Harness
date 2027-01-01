// Assembles the brief of a native proposal review. What the gate would refuse later is refused here
// first, so no reviewer starts on a draft that could not reach the user.
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpProposalReviewInput,
} from "@t3tools/contracts/orchestratorMcp";
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";
import * as Effect from "effect/Effect";

import * as ProposalGate from "../orchestration-v2/ProposalGate.ts";
import { readProposalDraft } from "../proposal/ProposalDraft.ts";
import { JUDGE_RETHINK, rethinkIdOf } from "./delegatedTaskModes.ts";

// WORKTREE is here because `task_status` reads it as the checkout of a `gitReview`.
const RESERVED_HEADER_RE =
  /(?:^|[\r\n\u2028\u2029])[^\S\r\n\u2028\u2029]*(BRIEF_SOURCE|PRE_REVIEW_CHECK|WORKTREE|RETHINK|(?:PRIOR_)?PROPOSAL_SHA256|PROPOSAL_PATH|PACKET_SHA256|FINISH_LINE_SHA256)[^\S\r\n\u2028\u2029]*:/iu;

const DECISION_FORMAT = `Keep the proposal to user-visible outcomes, scope and safety limits; flag enforcement or recording choreography for removal and request no extra procedure. Put optional notes under \`VERDICT: ACCEPT\`; keep \`VERDICT: ACCEPT WITH CHANGES\` for changes that must be made.
Blind tests: from the proposal text alone, decide whether it requires a test whose expected result the tested person or agent must not see. An id is 1-40 lowercase letters, digits and hyphens and never gives the result away. pass: the first result must pass. run: it must run once, whatever the result.
Decision format: end, after a blank line and outside any code fence, with one SEALED_EXERCISES: line in one of its two forms and then one standalone VERDICT: line. Start no other line with either key.
SEALED_EXERCISES: none
SEALED_EXERCISES: <id> (pass|run): <what is tested>; <id> (pass|run): <what is tested>
VERDICT: ACCEPT
VERDICT: ACCEPT WITH CHANGES
VERDICT: REJECT`;

const refuse = (message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));

/** The structural rules of the gate, checked on the hashed part of a draft. */
function draftRefusal({ body, error }: ReturnType<typeof ProposalGate.splitHashedBody>) {
  if (error !== null) return `${error}: No \`## \` heading may follow \`## Review History\`.`;
  const summary = ProposalGate.validateSummary(body);
  if (!summary.ok) return `MISSING_SUMMARY: ${summary.message}`;
  const schema = ProposalGate.validateFactualSchema(body);
  if (!schema.ok) return `MISSING_FACTUAL_SCHEMA: ${schema.message}`;
  const section = ProposalGate.extractSection(body, "Summary")?.trim();
  return new TextEncoder().encode(section).byteLength > ProposalGate.PROPOSAL_SUMMARY_MAX_BYTES
    ? "SUMMARY_TOO_LARGE: `## Summary` is over 4 KiB. Tighten it and link to files instead."
    : undefined;
}

function compactDiff(prior: string, next: string): string {
  const options = { maxEditLength: 4_000, headerOptions: FILE_HEADERS_ONLY };
  const diff = createTwoFilesPatch("prior", "draft", prior, next, undefined, undefined, options);
  return diff === undefined || diff.length > 60_000
    ? "(too large to include: read both drafts)"
    : diff.trimEnd();
}

export interface ProposalReviewBrief {
  readonly sha256: string;
  readonly canonPath: string | null;
  readonly priorSha256: string | undefined;
  readonly rethink: string | undefined;
}

const hex64 = (v?: string) => (v && /^[0-9a-f]{64}$/iu.test(v) ? v.toLowerCase() : undefined);

/** Parses a server-assembled `proposalReview` brief header for round tracking. */
export function readProposalReviewBrief(prompt: string): ProposalReviewBrief | undefined {
  const block = ProposalGate.SERVER_BRIEF_HEADER_RE.exec(ProposalGate.normalizeText(prompt))?.[1];
  if (block === undefined) return undefined;
  const h = new Map(
    block.split("\n").map((l) => [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)]),
  );
  const sha256 = hex64(h.get("PROPOSAL_SHA256"));
  if (!sha256) return undefined;
  return {
    sha256,
    canonPath: ProposalGate.canonicalPathKey(h.get("PROPOSAL_PATH")),
    priorSha256: hex64(h.get("PRIOR_PROPOSAL_SHA256")),
    rethink: h.get("RETHINK") || undefined,
  };
}

export const assembleProposalReviewBrief = Effect.fn("proposalReviewBrief.assemble")(function* (
  input: OrchestratorMcpProposalReviewInput,
  options: {
    readonly roots: ReadonlyArray<string>;
    readonly lookup: ProposalGate.ReviewLookup;
    readonly allowSameFamily: boolean;
    readonly author: ModelSelection;
    readonly reviewer: ModelSelection;
    readonly checkRound?: (
      brief: ProposalReviewBrief,
    ) => Effect.Effect<string | undefined, OrchestratorMcpFailure>;
  },
) {
  for (const field of ["question", "evidence", "constraints", "changesSummary"] as const) {
    const header = RESERVED_HEADER_RE.exec(input[field] ?? "")?.[1];
    if (header !== undefined) {
      return yield* refuse(
        `proposalReview.${field} cannot start a line with \`${header}:\`; only the server writes those headers.`,
      );
    }
  }
  if (input.changesSummary && !input.priorDraftPath) {
    return yield* refuse("proposalReview.changesSummary needs priorDraftPath.");
  }
  const refOf = ({ instanceId, model }: ModelSelection) => ({
    provider: null,
    providerInstanceId: instanceId,
    model,
  });
  const [from, to] = [refOf(options.author), refOf(options.reviewer)];
  const author = ProposalGate.authorFamilyOf(from);
  const reviewer = ProposalGate.familyOf(null, to.providerInstanceId, to.model);
  if (!reviewer || (!options.allowSameFamily && !ProposalGate.canCrossReview(from, to))) {
    return yield* refuse(
      author === null && reviewer
        ? `SAME_FAMILY: ${ProposalGate.UNNAMED_AUTHOR}`
        : `SAME_FAMILY: The review policy refuses this reviewer (author: ${author ?? "unknown"}, reviewer: ${reviewer ?? "unknown"}). Set \`target\` to a Claude, Codex or Gemini model from another family.`,
    );
  }
  const read = (field: "draftPath" | "priorDraftPath", path: string) =>
    readProposalDraft(path, options.roots).pipe(
      Effect.catch((error) => refuse(`proposalReview.${field}: ${error.message}`)),
      Effect.map(({ realPath, text }) => {
        const hashed = ProposalGate.splitHashedBody(text);
        return { ...hashed, realPath, sha256: ProposalGate.canonicalSha256(hashed.body) };
      }),
    );
  const draft = yield* read("draftPath", input.draftPath);
  const { realPath, sha256 } = draft;
  const invalid = /[\r\n]/u.test(realPath)
    ? "proposalReview.draftPath cannot contain a line break."
    : draftRefusal(draft);
  if (invalid !== undefined) return yield* refuse(invalid);
  const { priorDraftPath } = input;
  const prior = priorDraftPath ? yield* read("priorDraftPath", priorDraftPath) : undefined;
  if (prior?.sha256 === sha256) {
    return yield* refuse("proposalReview.priorDraftPath has the same content as draftPath.");
  }
  const canonPath = ProposalGate.canonicalPathKey(realPath);
  const rethink = rethinkIdOf(draft.body);
  const roundRefusal =
    options.checkRound &&
    (yield* options.checkRound({ sha256, canonPath, priorSha256: prior?.sha256, rethink }));
  if (roundRefusal) return yield* refuse(roundRefusal);
  const blocked = yield* ProposalGate.reviewDispatchRefusal(
    { sha256, canonPath, priorSha256: prior?.sha256 },
    options.lookup,
    options.allowSameFamily,
  ).pipe(Effect.catch((error) => refuse(`DB_UNAVAILABLE: ${error.message}`)));
  if (blocked !== undefined) return yield* refuse(blocked);

  return [
    "BRIEF_SOURCE: server-assembled",
    `PROPOSAL_SHA256: ${sha256}`,
    `PROPOSAL_PATH: ${realPath}`,
    ...(prior ? [`PRIOR_PROPOSAL_SHA256: ${prior.sha256}`] : []),
    ...(rethink === undefined ? [] : [`RETHINK: ${rethink}`]),
    "",
    // A review that ends its turn with work still running loses its verdict to a wake-up run.
    "Independent review of a proposal to the user. Read-only: change nothing, and start no agents or background tasks.",
    ...(prior
      ? [
          ...(input.changesSummary ? [`Requested changes addressed: ${input.changesSummary}`] : []),
          `Diff from the reviewed draft \`${prior.realPath}\`:`,
          `\`\`\`\`diff\n${compactDiff(prior.body, draft.body)}\n\`\`\`\``,
          `Confirm whether \`${realPath}\` adopts every required change with no new blocking defect.`,
        ]
      : [
          "Step 1. From the question, evidence and constraints below alone, give your own answer in at most 5 lines.",
          `Step 2. ${rethink === undefined ? "" : `${JUDGE_RETHINK} `}Open \`${realPath}\`, verify \`Observed facts & file paths\` on disk, challenge \`Rejected alternatives\`, \`Not covered\` and \`Undo / cost\`, and ignore unsupported framing.`,
          "Say what in this proposal shows the user would use or needs the result. If nothing does, say what is missing as a required change.",
        ]),
    "",
    `Question: ${input.question}`,
    ...(input.evidence ? [`Evidence: ${input.evidence}`] : []),
    ...(input.constraints ? [`Constraints: ${input.constraints}`] : []),
    "",
    DECISION_FORMAT,
  ].join("\n");
});
