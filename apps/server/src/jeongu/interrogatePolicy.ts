import type { ProviderInteractionMode } from "@t3tools/contracts";

export const INTERROGATE_DENY_MESSAGE =
  "Interrogate (Plan) mode blocks edits and execution until you switch to Guarded or Direct mode.";

export const isInterrogateMode = (mode: ProviderInteractionMode | undefined): boolean =>
  mode === "plan";

export const codexInterrogateTurnPermissions = () =>
  ({
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandboxPolicy: { type: "readOnly" },
  }) as const;

export const ANTIGRAVITY_INTERROGATE_ALWAYS_ALLOWED_TOOLS =
  "read_file read_resource list_resources search_web ask_question update_steps tool_search".split(
    " ",
  );
