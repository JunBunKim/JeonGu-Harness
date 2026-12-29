import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  DOCUMENTS_WORK_FOLDER_COPY,
  canClearDocumentsWorkFolder,
  canSaveDocumentsWorkFolder,
  documentsWorkFolderLockNotice,
  documentsWorkFolderSaveError,
  isDocumentsWorkFolderLocked,
  supportsDocumentsWorkFolder,
  validateDocumentsWorkFolderDraft,
} from "@t3tools/client-runtime/documents-work-folder";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SafetyFloorDocumentsState, ServerConfig } from "@t3tools/contracts/server";
import { useMessages } from "gt-react";
import { useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

type FolderConfig = Pick<ServerConfig, "documentsWorkFolder" | "managedPolicy">;

/** What the section asks of its server. Tests pass their own. */
type SaveFolderCommand = Pick<
  typeof serverEnvironment.setDocumentsWorkFolder,
  "label" | "run" | "permissionAtom"
>;

export function DocumentsWorkFolderSection({
  environments,
  saveFolder = serverEnvironment.setDocumentsWorkFolder,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly displayUrl: string | null;
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
    readonly serverConfig: FolderConfig | null;
  }>;
  readonly saveFolder?: SaveFolderCommand;
}) {
  const capable = environments.flatMap((environment) =>
    environment.connection.phase === "connected" &&
    supportsDocumentsWorkFolder(environment.serverConfig)
      ? [
          {
            environmentId: environment.environmentId,
            label: settingsScopeEnvironmentLabel(environment, environments),
            config: environment.serverConfig,
            state: environment.serverConfig.documentsWorkFolder,
          },
        ]
      : [],
  );
  return (
    <>
      {capable.map((environment, index) => (
        <EnvironmentDocumentsWorkFolder
          key={environment.environmentId}
          {...environment}
          // Settings search jumps to the plain id.
          id={
            index === 0
              ? "documents-work-folder"
              : `documents-work-folder-${environment.environmentId}`
          }
          showEnvironmentLabel={environments.length > 1}
          saveFolder={saveFolder}
        />
      ))}
    </>
  );
}

function EnvironmentDocumentsWorkFolder({
  id,
  environmentId,
  label,
  config,
  state,
  showEnvironmentLabel,
  saveFolder,
}: {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: FolderConfig;
  readonly state: SafetyFloorDocumentsState;
  readonly showEnvironmentLabel: boolean;
  readonly saveFolder: SaveFolderCommand;
}) {
  const m = useMessages();
  const canWrite = useAtomValue(saveFolder.permissionAtom(environmentId));
  const runSave = useAtomCommand(saveFolder, { reportFailure: false });
  // Null while the field follows the server.
  const [edited, setEdited] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);

  const locked = isDocumentsWorkFolderLocked(config);
  const writable = canWrite && !locked;
  const draft = (writable ? edited : null) ?? state.documentsWorkFolder;
  const parsed = validateDocumentsWorkFolderDraft(draft);
  const canSave = canSaveDocumentsWorkFolder({ draft, state, locked, canWrite, saving });
  const canClear = canClearDocumentsWorkFolder({ state, locked, canWrite, saving });

  const save = async (documentsWorkFolder: string) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    const result = await runSave({ environmentId, input: { documentsWorkFolder } });
    savingRef.current = false;
    setSaving(false);
    setError(documentsWorkFolderSaveError(result, m));
    if (result._tag === "Success") setEdited(null);
  };

  const title = m(DOCUMENTS_WORK_FOLDER_COPY.title);
  const notice = locked
    ? m(documentsWorkFolderLockNotice(config.managedPolicy?.organization))
    : canWrite
      ? null
      : m(DOCUMENTS_WORK_FOLDER_COPY.readOnly);
  const problems = [
    ...(parsed.ok ? [] : [{ key: "validation", message: m(parsed.message) }]),
    ...(error === null ? [] : [{ key: "error", message: error }]),
  ];

  return (
    <SettingsSection
      id={id}
      title={showEnvironmentLabel ? `${title} · ${label}` : title}
      description={m(DOCUMENTS_WORK_FOLDER_COPY.description)}
    >
      {state.status === "unconfirmed" ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>{m(DOCUMENTS_WORK_FOLDER_COPY.unconfirmed)}</AlertDescription>
        </Alert>
      ) : null}
      <SettingsRow
        title={m(DOCUMENTS_WORK_FOLDER_COPY.fieldLabel)}
        description={notice}
        status={
          problems.length > 0 ? (
            <div role="alert" className="flex flex-col gap-1 text-destructive">
              {problems.map(({ key, message }) => (
                <span key={key}>{message}</span>
              ))}
            </div>
          ) : null
        }
        control={
          <form
            className="flex w-full items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSave && parsed.ok) void save(parsed.value);
            }}
          >
            <Input
              size="sm"
              aria-label={m(DOCUMENTS_WORK_FOLDER_COPY.fieldLabel)}
              aria-invalid={!parsed.ok}
              placeholder={m(DOCUMENTS_WORK_FOLDER_COPY.placeholder)}
              disabled={!writable || saving}
              value={draft}
              onChange={(event) => {
                const next = event.target.value;
                setError(null);
                setEdited(next === state.documentsWorkFolder ? null : next);
              }}
            />
            <Button type="submit" size="sm" disabled={!canSave}>
              {m(DOCUMENTS_WORK_FOLDER_COPY.save)}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canClear}
              onClick={() => void save("")}
            >
              {m(DOCUMENTS_WORK_FOLDER_COPY.clear)}
            </Button>
          </form>
        }
      />
    </SettingsSection>
  );
}
