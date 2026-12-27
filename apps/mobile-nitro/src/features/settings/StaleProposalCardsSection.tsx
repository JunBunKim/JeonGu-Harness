import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  STALE_PROPOSAL_CARDS_COPY,
  closeStaleProposalCards,
  readStaleProposalCardsQuery,
  selectedStaleProposalCards,
  staleProposalCardTitles,
  staleProposalCloseButtonLabel,
  supportsStaleProposalCards,
  toggleStaleProposalCardExclusion,
  type StaleProposalCloseOutcome,
} from "@t3tools/client-runtime/proposal-card";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ChoiceRow, SETTINGS_SECTION_GAP } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

const NO_REPORT = { reportFailure: false } as const;
const SPINNER_LAYOUT = { width: 20, height: 20 } as const;

export function StaleProposalCardsSection(props: {
  readonly targets: ReadonlyArray<SettingsTarget>;
}) {
  const capable = props.targets.filter((target) => supportsStaleProposalCards(target.serverConfig));
  if (capable.length === 0) return null;
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {capable.map((target) => (
        <EnvironmentStaleProposalCards
          key={target.environmentId}
          target={target}
          showEnvironmentLabel={capable.length > 1}
        />
      ))}
    </View>
  );
}

function EnvironmentStaleProposalCards(props: {
  readonly target: SettingsTarget;
  readonly showEnvironmentLabel: boolean;
}) {
  const canRead = useAtomValue(
    serverEnvironment.listStaleProposalCards.permissionAtom(props.target.environmentId),
  );
  if (!canRead) return null;
  return <EnvironmentStaleProposalCardsContent {...props} />;
}

function EnvironmentStaleProposalCardsContent(props: {
  readonly target: SettingsTarget;
  readonly showEnvironmentLabel: boolean;
}) {
  const { environmentId } = props.target;
  const m = useMessages();
  const queryAtom = serverEnvironment.staleProposalCards({ environmentId, input: {} });
  const queryResult = useAtomValue(queryAtom);
  const refresh = useAtomRefresh(queryAtom);
  const canClose = useAtomValue(serverEnvironment.answerProposalCard.permissionAtom(environmentId));
  const [excludedIds, setExcludedIds] = useState<ReadonlySet<TurnItemId>>(() => new Set());
  const [closing, setClosing] = useState(false);
  const [outcome, setOutcome] = useState<StaleProposalCloseOutcome | null>(null);
  const closingRef = useRef(false);

  const { items, loading, error: loadError } = readStaleProposalCardsQuery(queryResult, m);
  const currentItems = items ?? [];
  const selectedCount = selectedStaleProposalCards(currentItems, excludedIds).length;

  const closeSelected = async () => {
    if (closingRef.current || !canClose || items === null || selectedCount === 0) return;
    closingRef.current = true;
    setClosing(true);
    setOutcome(null);
    const result = await closeStaleProposalCards({
      items,
      excludedIds,
      closeCard: (input) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.answerProposalCard,
          { environmentId, input },
          NO_REPORT,
        ),
      createCommandId: () => CommandId.make(randomUUID()),
      resolve: mNow,
    });
    closingRef.current = false;
    setClosing(false);
    setOutcome(result);
    refresh();
  };

  const problem = loadError ?? (outcome?.tone === "error" ? outcome.message : undefined);
  const footerParts = [
    m(STALE_PROPOSAL_CARDS_COPY.description),
    !canClose && currentItems.length > 0 ? m(STALE_PROPOSAL_CARDS_COPY.readOnly) : null,
    outcome?.tone === "success" ? outcome.message : null,
  ].filter((part): part is string => part !== null);

  return (
    <GroupedSection
      separated
      title={
        props.showEnvironmentLabel
          ? `${m(STALE_PROPOSAL_CARDS_COPY.title)} · ${props.target.label}`
          : m(STALE_PROPOSAL_CARDS_COPY.title)
      }
      footer={footerParts.join(" ")}
      problem={problem}
    >
      {items === null ? (
        loading ? (
          <GroupedRow title={m(STALE_PROPOSAL_CARDS_COPY.loading)} disabled />
        ) : null
      ) : items.length === 0 ? (
        <GroupedRow title={m(STALE_PROPOSAL_CARDS_COPY.empty)} disabled />
      ) : (
        items.map((item) => {
          const { cardTitle, threadTitle } = staleProposalCardTitles(item, m);
          return (
            <ChoiceRow
              key={item.turnItemId}
              title={cardTitle}
              description={threadTitle}
              selected={!excludedIds.has(item.turnItemId)}
              disabled={closing || !canClose}
              onPress={() =>
                setExcludedIds((previous) =>
                  toggleStaleProposalCardExclusion(previous, item.turnItemId),
                )
              }
            />
          );
        })
      )}
      {currentItems.length > 0 ? (
        <GroupedRow
          title={staleProposalCloseButtonLabel(selectedCount, closing, m)}
          disabled={loading || closing || !canClose || selectedCount === 0}
          {...(closing ? { accessory: <ActivityIndicator layout={SPINNER_LAYOUT} /> } : {})}
          onPress={() => void closeSelected()}
        />
      ) : null}
      <GroupedRow
        icon="arrow.clockwise"
        title={m(STALE_PROPOSAL_CARDS_COPY.refresh)}
        disabled={loading || closing}
        {...(loading ? { accessory: <ActivityIndicator layout={SPINNER_LAYOUT} /> } : {})}
        onPress={() => {
          setOutcome(null);
          refresh();
        }}
      />
    </GroupedSection>
  );
}
