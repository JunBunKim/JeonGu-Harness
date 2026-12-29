import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { UNTRUSTED_MODE_COPY, untrustedModeSections } from "@t3tools/client-runtime/untrusted-mode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig, ServerUntrustedModeState } from "@t3tools/contracts/server";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { SettingsSection } from "./SettingsSection";

/** Read-only status, one section per connected untrusted environment. */
export function UntrustedModeSections({
  environments,
  knownEnvironments,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly displayUrl: string | null;
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
    readonly serverConfig: Pick<ServerConfig, "untrustedMode"> | null;
  }>;
  readonly knownEnvironments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly displayUrl: string | null;
  }>;
}) {
  return untrustedModeSections(environments, knownEnvironments).map(
    ({ environmentId, headingLabel, state }) => (
      <UntrustedModeSection key={environmentId} headingLabel={headingLabel} state={state} />
    ),
  );
}

export function UntrustedModeSection({
  headingLabel,
  state,
}: {
  readonly headingLabel: string | null;
  readonly state: ServerUntrustedModeState;
}) {
  const m = useMessages();
  const title = m(UNTRUSTED_MODE_COPY.title);
  return (
    <SettingsSection
      title={headingLabel === null ? title : `${title} · ${headingLabel}`}
      footer={m(UNTRUSTED_MODE_COPY.description)}
      separated
    >
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">{m(UNTRUSTED_MODE_COPY.repositoryLabel)}</Text>
        <Text selectable className="text-sm text-foreground-muted">
          {state.repositoryPath}
        </Text>
      </View>
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">{m(UNTRUSTED_MODE_COPY.submodulesLabel)}</Text>
        <Text className="text-sm text-foreground">{m(UNTRUSTED_MODE_COPY.submodulesLocked)}</Text>
        <Text className="text-sm text-foreground-muted">
          {m(UNTRUSTED_MODE_COPY.submodulesExplanation)}
        </Text>
      </View>
    </SettingsSection>
  );
}
