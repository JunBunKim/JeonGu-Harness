import { UNTRUSTED_MODE_COPY, untrustedModeSections } from "@t3tools/client-runtime/untrusted-mode";
import type { ServerUntrustedModeState } from "@t3tools/contracts/server";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { TextBlock } from "./controls.tsx";
import type { SettingsScopeEnvironment } from "./EnvironmentPicker.tsx";

/** Read-only status, one section per connected untrusted environment. */
export function UntrustedModeSections(props: {
  readonly environments: ReadonlyArray<SettingsScopeEnvironment>;
  readonly knownEnvironments: ReadonlyArray<SettingsScopeEnvironment>;
}) {
  return untrustedModeSections(props.environments, props.knownEnvironments).map(
    ({ environmentId, headingLabel, state }) => (
      <UntrustedModeSection key={environmentId} headingLabel={headingLabel} state={state} />
    ),
  );
}

export function UntrustedModeSection(props: {
  readonly headingLabel: string | null;
  readonly state: ServerUntrustedModeState;
}) {
  const m = useMessages();
  const title = m(UNTRUSTED_MODE_COPY.title);
  return (
    <GroupedSection
      separated
      title={props.headingLabel === null ? title : `${title} · ${props.headingLabel}`}
      footer={m(UNTRUSTED_MODE_COPY.description)}
    >
      <TextBlock
        title={m(UNTRUSTED_MODE_COPY.repositoryLabel)}
        lines={[props.state.repositoryPath]}
      />
      <TextBlock
        title={m(UNTRUSTED_MODE_COPY.submodulesLabel)}
        lines={[
          m(UNTRUSTED_MODE_COPY.submodulesLocked),
          m(UNTRUSTED_MODE_COPY.submodulesExplanation),
        ]}
      />
    </GroupedSection>
  );
}
