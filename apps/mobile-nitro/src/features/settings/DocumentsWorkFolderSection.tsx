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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SafetyFloorDocumentsState, ServerConfig } from "@t3tools/contracts/server";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { FieldRow, SETTINGS_SECTION_GAP } from "./controls.tsx";
import type { SettingsScopeEnvironment } from "./EnvironmentPicker.tsx";

type FolderConfig = Pick<ServerConfig, "documentsWorkFolder" | "managedPolicy">;

export function DocumentsWorkFolderSection(props: {
  readonly environments: ReadonlyArray<SettingsScopeEnvironment>;
  readonly knownEnvironments?: ReadonlyArray<SettingsScopeEnvironment>;
}) {
  const knownEnvironments = props.knownEnvironments ?? props.environments;
  const capable = props.environments.flatMap((environment) =>
    environment.connection.phase === "connected" &&
    supportsDocumentsWorkFolder(environment.serverConfig)
      ? [
          {
            environmentId: environment.environmentId,
            headingLabel: documentsWorkFolderHeadingLabel(
              environment,
              props.environments,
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
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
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

function EnvironmentDocumentsWorkFolder(props: {
  readonly environmentId: EnvironmentId;
  readonly headingLabel: string | null;
  readonly serverConfig: FolderConfig;
  readonly state: SafetyFloorDocumentsState;
}) {
  const { environmentId, headingLabel, serverConfig, state } = props;
  const m = useMessages();
  const canWrite = useAtomValue(
    serverEnvironment.setDocumentsWorkFolder.permissionAtom(environmentId),
  );
  // Null while the field follows the server.
  const [edited, setEdited] = useState<string | null>(null);
  const [saves, setSaves] = useState(0);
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
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.setDocumentsWorkFolder,
      { environmentId, input: { documentsWorkFolder } },
      { reportFailure: false },
    );
    savingRef.current = false;
    setSaving(false);
    setError(documentsWorkFolderSaveError(result, mNow));
    if (result._tag === "Success") {
      setEdited(null);
      setSaves((count) => count + 1);
    }
  };

  const title = m(DOCUMENTS_WORK_FOLDER_COPY.title);
  const notice = locked
    ? m(documentsWorkFolderLockNotice(serverConfig.managedPolicy?.organization))
    : canWrite
      ? null
      : m(DOCUMENTS_WORK_FOLDER_COPY.readOnly);
  const problems = [parsed.ok ? null : m(parsed.message), error].filter((part) => part !== null);

  return (
    <GroupedSection
      separated
      title={headingLabel === null ? title : `${title} · ${headingLabel}`}
      footer={[notice, m(DOCUMENTS_WORK_FOLDER_COPY.description)]
        .filter((part) => part !== null)
        .join("\n")}
      problem={problems.length === 0 ? undefined : problems.join("\n")}
    >
      {state.status === "unconfirmed" ? <UnconfirmedRow /> : null}
      <FieldRow
        // The input is uncontrolled, so a new server value, a save or a lock remounts it.
        key={`${state.documentsWorkFolder}:${saves}:${writable}`}
        label={m(DOCUMENTS_WORK_FOLDER_COPY.fieldLabel)}
        placeholder={m(DOCUMENTS_WORK_FOLDER_COPY.placeholder)}
        defaultValue={draft}
        verbatim
        disabled={!writable || saving}
        onChange={(next) => {
          setError(null);
          setEdited(next === state.documentsWorkFolder ? null : next);
        }}
      />
      <GroupedRow
        title={m(DOCUMENTS_WORK_FOLDER_COPY.save)}
        disabled={!canSave}
        onPress={() => {
          if (parsed.ok) void save(parsed.value);
        }}
      />
      <GroupedRow
        title={m(DOCUMENTS_WORK_FOLDER_COPY.clear)}
        disabled={!canClear}
        onPress={() => void save("")}
      />
    </GroupedSection>
  );
}

function UnconfirmedRow() {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 12,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
      <Text fontSize={14} color={theme.warningForeground} numberOfLines={0} layout={{ flex: 1 }}>
        {m(DOCUMENTS_WORK_FOLDER_COPY.unconfirmed)}
      </Text>
    </View>
  );
}
