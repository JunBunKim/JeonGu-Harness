// Reads a proposal draft for `t3_propose` once, refusing anything but a plain, readable UTF-8 file
// of at most 256 KiB whose real path sits inside one of the thread's own folders. Refusals happen
// before anything is stored.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { decodeDraftBytes, PROPOSAL_DRAFT_MAX_BYTES } from "../orchestration-v2/ProposalGate.ts";

export const PROPOSAL_DRAFT_REFUSALS = {
  RELATIVE_PATH: "draftPath must be an absolute path with a drive letter or a leading slash.",
  NETWORK_OR_DEVICE_PATH:
    "draftPath must not be a UNC (\\\\server\\share) or Windows device path (\\\\?\\, \\\\.\\).",
  NOT_FOUND: "draftPath does not exist.",
  NOT_A_FILE: "draftPath is a directory or not a regular file.",
  TOO_LARGE: `draftPath is larger than ${PROPOSAL_DRAFT_MAX_BYTES / 1024} KiB.`,
  OUTSIDE_WORKSPACE:
    "draftPath resolves outside this thread's workspace. Save the draft in the project's own folder, not %TEMP% or another project.",
  NO_WORKSPACE: "This thread has no workspace folder, so no draft path can be accepted.",
  INVALID_UTF8: "draftPath is not valid UTF-8 text.",
  UNREADABLE: "draftPath could not be read.",
} as const;

export type ProposalDraftRefusal = keyof typeof PROPOSAL_DRAFT_REFUSALS;

export class ProposalDraftError extends Schema.TaggedError<ProposalDraftError>()(
  "ProposalDraftError",
  {
    code: Schema.Literals(Object.keys(PROPOSAL_DRAFT_REFUSALS) as Array<ProposalDraftRefusal>),
  },
) {
  override get message(): string {
    return `${this.code}: ${PROPOSAL_DRAFT_REFUSALS[this.code]}`;
  }
}

const refuse = (code: ProposalDraftRefusal) => Effect.fail(new ProposalDraftError({ code }));

const NETWORK_OR_DEVICE = /^(?:[\\/]{2})/u;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/u;

export interface ProposalDraft {
  readonly realPath: string;
  readonly bytes: Uint8Array;
  readonly text: string;
}

export const readProposalDraft = Effect.fn("ProposalDraft.read")(function* (
  draftPath: string,
  roots: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const windows = platform === "win32";
  if (NETWORK_OR_DEVICE.test(draftPath)) return yield* refuse("NETWORK_OR_DEVICE_PATH");
  if (windows ? !WINDOWS_DRIVE.test(draftPath) : !path.isAbsolute(draftPath)) {
    return yield* refuse("RELATIVE_PATH");
  }
  if (roots.length === 0) return yield* refuse("NO_WORKSPACE");
  const info = yield* fs
    .stat(draftPath)
    .pipe(
      Effect.catch((error) =>
        error.reason._tag === "NotFound" ? refuse("NOT_FOUND") : refuse("UNREADABLE"),
      ),
    );
  if (info.type !== "File") return yield* refuse("NOT_A_FILE");
  if (Number(info.size) > PROPOSAL_DRAFT_MAX_BYTES) return yield* refuse("TOO_LARGE");
  const realPath = yield* fs.realPath(draftPath).pipe(Effect.catch(() => refuse("UNREADABLE")));
  if (NETWORK_OR_DEVICE.test(realPath)) return yield* refuse("NETWORK_OR_DEVICE_PATH");
  const realRoots: Array<string> = [];
  for (const root of roots) {
    const real = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => null));
    if (real !== null) realRoots.push(real);
  }
  const inside = realRoots.some((root) => {
    // Both sides are real paths, so case and short names already match what the file system stores.
    const relative = path.relative(root, realPath);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
  if (!inside) return yield* refuse("OUTSIDE_WORKSPACE");
  const bytes = yield* fs.readFile(realPath).pipe(Effect.catch(() => refuse("UNREADABLE")));
  if (bytes.byteLength > PROPOSAL_DRAFT_MAX_BYTES) return yield* refuse("TOO_LARGE");
  const text = decodeDraftBytes(bytes);
  if (text === undefined) return yield* refuse("INVALID_UTF8");
  const draft: ProposalDraft = { realPath, bytes, text };
  return draft;
});
