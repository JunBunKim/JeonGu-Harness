import { useAtomValue } from "@effect/atom-react";
import {
  DOCUMENTS_WORK_FOLDER_COPY,
  canClearDocumentsWorkFolder,
  canSaveDocumentsWorkFolder,
  documentsWorkFolderHeadingLabel,
  documentsWorkFolderLockNotice,
  documentsWorkFolderSaveError,
  isDocumentsWorkFolderLocked,
  supportsDocumentsWorkFolder,
  validateDocumentsWorkFolderDraft,
} from "@t3tools/client-runtime/documents-work-folder";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SafetyFloorDocumentsState, ServerConfig } from "@t3tools/contracts/server";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListInputRow } from "../../../components/ui/ListInputRow";
import { Notice } from "../../../components/ui/Notice";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

type FolderConfig = Pick<ServerConfig, "documentsWorkFolder" | "managedPolicy">;

export function DocumentsWorkFolderSection({
  environments,
  knownEnvironments = environments,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly displayUrl: string | null;
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
    readonly serverConfig: FolderConfig | null;
  }>;
  readonly knownEnvironments?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly displayUrl: string | null;
  }>;
}) {
  const capable = environments.flatMap((environment) =>
    environment.connection.phase === "connected" &&
    supportsDocumentsWorkFolder(environment.serverConfig)
      ? [
          {
            environmentId: environment.environmentId,
            headingLabel: documentsWorkFolderHeadingLabel(
              environment,
              environments,
              knownEnvironments,
            ),
            serverConfig: environment.serverConfig,
            state: environment.serverConfig.documentsWorkFolder,
          },
        ]
      : [],
  );
  if (capable.length === 0) return null;
  return (
    <View className="gap-3">
      {capable.map(({ environmentId, headingLabel, serverConfig, state }) => (
        <EnvironmentDocumentsWorkFolder
          key={environmentId}
          environmentId={environmentId}
          headingLabel={headingLabel}
          serverConfig={serverConfig}
          state={state}
        />
      ))}
    </View>
  );
}

function EnvironmentDocumentsWorkFolder({
  environmentId,
  headingLabel,
  serverConfig,
  state,
}: {
  readonly environmentId: EnvironmentId;
  readonly headingLabel: string | null;
  readonly serverConfig: FolderConfig;
  readonly state: SafetyFloorDocumentsState;
}) {
  const m = useMessages();
  const canWrite = useAtomValue(
    serverEnvironment.setDocumentsWorkFolder.permissionAtom(environmentId),
  );
  const runSave = useAtomCommand(serverEnvironment.setDocumentsWorkFolder, {
    reportFailure: false,
  });
  // Null while the field follows the server.
  const [edited, setEdited] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);

  const locked = isDocumentsWorkFolderLocked(serverConfig);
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
  const saveDraft = () => {
    if (canSave && parsed.ok) void save(parsed.value);
  };

  const title = m(DOCUMENTS_WORK_FOLDER_COPY.title);
  const notice = locked
    ? m(documentsWorkFolderLockNotice(serverConfig.managedPolicy?.organization))
    : canWrite
      ? null
      : m(DOCUMENTS_WORK_FOLDER_COPY.readOnly);
  const lines = (parts: ReadonlyArray<string | null>) =>
    parts.filter((part) => part !== null).join("\n");

  return (
    <SettingsSection
      title={headingLabel === null ? title : `${title} · ${headingLabel}`}
      footer={lines([notice, m(DOCUMENTS_WORK_FOLDER_COPY.description)])}
      problem={lines([parsed.ok ? null : m(parsed.message), error])}
      separated
    >
      {state.status === "unconfirmed" ? (
        <View className="p-3">
          <Notice
            tone="warning"
            icon="exclamationmark.triangle"
            message={m(DOCUMENTS_WORK_FOLDER_COPY.unconfirmed)}
          />
        </View>
      ) : null}
      <ListInputRow
        label={m(DOCUMENTS_WORK_FOLDER_COPY.fieldLabel)}
        placeholder={m(DOCUMENTS_WORK_FOLDER_COPY.placeholder)}
        value={draft}
        keyboard="verbatim"
        returnKeyType="done"
        disabled={!writable || saving}
        onChangeText={(next) => {
          setError(null);
          setEdited(next === state.documentsWorkFolder ? null : next);
        }}
        onSubmit={saveDraft}
      />
      <ListActionRow
        label={m(DOCUMENTS_WORK_FOLDER_COPY.save)}
        disabled={!canSave}
        onPress={saveDraft}
      />
      <ListActionRow
        label={m(DOCUMENTS_WORK_FOLDER_COPY.clear)}
        disabled={!canClear}
        onPress={() => void save("")}
      />
    </SettingsSection>
  );
}
