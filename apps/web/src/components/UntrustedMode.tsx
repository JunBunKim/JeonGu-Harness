import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  UNTRUSTED_MODE_COPY,
  getUntrustedModeState,
  untrustedModeRepositoryName,
  untrustedModeSections,
} from "@t3tools/client-runtime/untrusted-mode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig, ServerUntrustedModeState } from "@t3tools/contracts/server";
import { useMessages } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";

import { environmentPresentations } from "../state/presentation";
import { SettingsRow, SettingsSection } from "./settings/settingsLayout";
import { Badge } from "./ui/badge";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";

function RepositoryPath({ path }: { readonly path: string }) {
  return (
    <code dir="ltr" className="select-text break-all">
      {path}
    </code>
  );
}

/** Marks a chat whose environment is an untrusted session, with its limits one press away. */
export function UntrustedModeBadge({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const state =
    presentation?.connection.phase === "connected"
      ? getUntrustedModeState(presentation.serverConfig)
      : null;
  return state === null ? null : <UntrustedModePopover state={state} />;
}

function UntrustedModePopover({ state }: { readonly state: ServerUntrustedModeState }) {
  const m = useMessages();
  const title = m(UNTRUSTED_MODE_COPY.title);
  return (
    <Popover>
      <PopoverTrigger
        // Phone-size panel buttons overhang the header's end padding.
        render={
          <Badge variant="warning" className="max-sm:me-3" render={<button type="button" />} />
        }
        aria-label={`${title} · ${untrustedModeRepositoryName(state)}`}
      >
        <ShieldAlertIcon aria-hidden />
        <span className="max-sm:hidden">{m(UNTRUSTED_MODE_COPY.badge)}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" padding="compact" width="md">
        <PopoverTitle>{title}</PopoverTitle>
        <div className="mt-1 flex flex-col gap-3 text-xs text-muted-foreground">
          <p>{m(UNTRUSTED_MODE_COPY.description)}</p>
          <div>
            <p className="font-medium text-foreground">{m(UNTRUSTED_MODE_COPY.repositoryLabel)}</p>
            <RepositoryPath path={state.repositoryPath} />
          </div>
          <div>
            <p className="font-medium text-foreground">{m(UNTRUSTED_MODE_COPY.submodulesLabel)}</p>
            <p>{m(UNTRUSTED_MODE_COPY.submodulesLocked)}</p>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** Read-only status in Settings, one section per connected untrusted environment. */
export function UntrustedModeSections({
  environments,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly displayUrl: string | null;
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
    readonly serverConfig: Pick<ServerConfig, "untrustedMode"> | null;
  }>;
}) {
  const m = useMessages();
  const title = m(UNTRUSTED_MODE_COPY.title);
  return untrustedModeSections(environments).map(({ environmentId, headingLabel, state }) => (
    <SettingsSection
      key={environmentId}
      title={headingLabel === null ? title : `${title} · ${headingLabel}`}
      description={m(UNTRUSTED_MODE_COPY.description)}
    >
      <SettingsRow
        title={m(UNTRUSTED_MODE_COPY.repositoryLabel)}
        description={<RepositoryPath path={state.repositoryPath} />}
      />
      <SettingsRow
        title={m(UNTRUSTED_MODE_COPY.submodulesLabel)}
        description={m(UNTRUSTED_MODE_COPY.submodulesExplanation)}
        control={
          <span className="text-xs text-muted-foreground">
            {m(UNTRUSTED_MODE_COPY.submodulesLocked)}
          </span>
        }
      />
    </SettingsSection>
  ));
}
