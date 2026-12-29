import { DocumentsWorkFolder } from "@t3tools/contracts/managedPolicy";
import type { SafetyFloorDocumentsState, ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { thrownErrorMessage } from "./errors/index.ts";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./state/runtime.ts";

export const DOCUMENTS_WORK_FOLDER_COPY = {
  title: msg("Documents work folder"),
  description: msg(
    "When set, Claude and Antigravity can't add new files or folders directly to Documents and must put them in this folder instead. Leave it empty to turn this rule off. Other protections always stay on.",
  ),
  fieldLabel: msg("Folder name"),
  placeholder: msg("e.g. Work"),
  save: msg("Save"),
  clear: msg("Turn off"),
  invalid: msg(
    "Enter the name of one folder inside Documents, without slashes, colons, control characters, or a dot at the end.",
  ),
  unconfirmed: msg(
    "JeonGu could not confirm this setting, so protection fails closed and may block Claude and Antigravity until it is saved again or JeonGu restarts.",
  ),
  readOnly: msg("This connection can't change this environment's settings."),
} as const;

export function supportsDocumentsWorkFolder<
  Config extends Pick<ServerConfig, "documentsWorkFolder">,
>(
  config: Config | null | undefined,
): config is Config & { readonly documentsWorkFolder: SafetyFloorDocumentsState } {
  return config?.documentsWorkFolder !== undefined;
}

export function isDocumentsWorkFolderLocked(
  config: Pick<ServerConfig, "managedPolicy"> | null | undefined,
): boolean {
  return config?.managedPolicy?.limits?.documentsWorkFolderLocked === true;
}

export function documentsWorkFolderLockNotice(organization: string | undefined): string | Msg {
  return organization ? msg`Managed by ${{ organization }}.` : msg("Managed by your organization.");
}

export interface DocumentsWorkFolderScopeEnvironment {
  readonly environmentId: string;
  readonly label: string;
  readonly displayUrl: string | null;
}

function environmentAddress(environment: DocumentsWorkFolderScopeEnvironment): string {
  if (!environment.displayUrl) return environment.environmentId;
  try {
    return new URL(environment.displayUrl).host || environment.displayUrl;
  } catch {
    return environment.displayUrl;
  }
}

export function documentsWorkFolderTargetLabel(
  environment: DocumentsWorkFolderScopeEnvironment,
  scopeEnvironments: readonly DocumentsWorkFolderScopeEnvironment[],
): string {
  const duplicates = scopeEnvironments.filter(
    (other) =>
      other.environmentId !== environment.environmentId && other.label === environment.label,
  );
  if (duplicates.length === 0) return environment.label;
  const address = environmentAddress(environment);
  const secondary = duplicates.some((other) => other.displayUrl === environment.displayUrl)
    ? environment.environmentId
    : duplicates.some((other) => environmentAddress(other) === address)
      ? environment.displayUrl || environment.environmentId
      : address;
  return `${environment.label} · ${secondary}`;
}

export function documentsWorkFolderHeadingLabel(
  environment: DocumentsWorkFolderScopeEnvironment,
  selectedEnvironments: readonly DocumentsWorkFolderScopeEnvironment[],
  knownEnvironments: readonly DocumentsWorkFolderScopeEnvironment[] = selectedEnvironments,
): string | null {
  const label = documentsWorkFolderTargetLabel(environment, knownEnvironments);
  return selectedEnvironments.length > 1 || label !== environment.label ? label : null;
}

const decodeFolder = Schema.decodeUnknownOption(DocumentsWorkFolder);

export function validateDocumentsWorkFolderDraft(
  draft: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string } {
  return Option.match(decodeFolder(draft), {
    onNone: () => ({ ok: false, message: DOCUMENTS_WORK_FOLDER_COPY.invalid }),
    onSome: (value) => ({ ok: true, value }),
  });
}

interface EditState {
  readonly state: SafetyFloorDocumentsState;
  readonly locked: boolean;
  readonly canWrite: boolean;
  readonly saving: boolean;
}

const isEditable = ({ locked, canWrite, saving }: EditState) => !locked && canWrite && !saving;

export function canSaveDocumentsWorkFolder(input: EditState & { readonly draft: string }): boolean {
  const parsed = validateDocumentsWorkFolderDraft(input.draft);
  if (!parsed.ok || !isEditable(input)) return false;
  // An unconfirmed state can show "" for a stored folder, so only Turn off may save "" there.
  return input.state.status === "unconfirmed"
    ? parsed.value !== ""
    : parsed.value !== input.state.documentsWorkFolder;
}

export function canClearDocumentsWorkFolder(input: EditState): boolean {
  return (
    isEditable(input) &&
    (input.state.documentsWorkFolder !== "" || input.state.status === "unconfirmed")
  );
}

/** What to show after a save, or null when it went through or was cancelled. */
export function documentsWorkFolderSaveError(
  result: AtomCommandResult<unknown, unknown>,
  resolve: M = mSource,
): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  if (isAtomCommandOutcomeUnknown(result)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  return (
    thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
    resolve(msg("Could not save. Try again."))
  );
}
