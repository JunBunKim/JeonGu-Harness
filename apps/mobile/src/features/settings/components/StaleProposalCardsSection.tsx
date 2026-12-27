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
import { CommandId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { uuidv4 } from "../../../lib/uuid";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsSection } from "./SettingsSection";

export function StaleProposalCardsSection({
  targets,
}: {
  readonly targets: readonly SettingsTarget[];
}) {
  const capable = targets.filter((target) => supportsStaleProposalCards(target.serverConfig));
  if (capable.length === 0) return null;
  return (
    <View className="gap-3">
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

function EnvironmentStaleProposalCardsContent({
  target,
  showEnvironmentLabel,
}: {
  readonly target: SettingsTarget;
  readonly showEnvironmentLabel: boolean;
}) {
  const { environmentId } = target;
  const m = useMessages();
  const queryAtom = serverEnvironment.staleProposalCards({ environmentId, input: {} });
  const queryResult = useAtomValue(queryAtom);
  const refresh = useAtomRefresh(queryAtom);
  const canClose = useAtomValue(serverEnvironment.answerProposalCard.permissionAtom(environmentId));
  const answerCard = useAtomCommand(serverEnvironment.answerProposalCard, {
    reportFailure: false,
  });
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
      closeCard: (input) => answerCard({ environmentId, input }),
      createCommandId: () => CommandId.make(uuidv4()),
      resolve: m,
    });
    closingRef.current = false;
    setClosing(false);
    setOutcome(result);
    refresh();
  };

  const footerParts = [
    m(STALE_PROPOSAL_CARDS_COPY.description),
    !canClose && currentItems.length > 0 ? m(STALE_PROPOSAL_CARDS_COPY.readOnly) : null,
    outcome?.message ?? null,
    items !== null ? loadError : null,
  ].filter((part): part is string => part !== null);
  const hasLeadingRow = items !== null || loading || loadError !== null;

  return (
    <SettingsSection
      title={
        showEnvironmentLabel
          ? `${m(STALE_PROPOSAL_CARDS_COPY.title)} · ${target.label}`
          : m(STALE_PROPOSAL_CARDS_COPY.title)
      }
      footer={footerParts.join(" ")}
    >
      {items === null ? (
        loading ? (
          <View className="bg-grouped-card px-4 py-3">
            <Text textRole="footnote" className="text-foreground-muted">
              {m(STALE_PROPOSAL_CARDS_COPY.loading)}
            </Text>
          </View>
        ) : loadError !== null ? (
          <View className="bg-grouped-card px-4 py-3">
            <Text textRole="footnote" className="text-danger-foreground">
              {loadError}
            </Text>
          </View>
        ) : null
      ) : items.length === 0 ? (
        <View className="bg-grouped-card px-4 py-3">
          <Text textRole="footnote" className="text-foreground-muted">
            {m(STALE_PROPOSAL_CARDS_COPY.empty)}
          </Text>
        </View>
      ) : (
        items.map((item, index) => {
          const { cardTitle, threadTitle } = staleProposalCardTitles(item, m);
          return (
            <ListChoiceRow
              key={item.turnItemId}
              multiple
              label={cardTitle}
              description={threadTitle}
              selected={!excludedIds.has(item.turnItemId)}
              separated={index > 0}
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
        <View className="border-t border-border-subtle">
          <ListActionRow
            label={staleProposalCloseButtonLabel(selectedCount, closing, m)}
            loading={closing}
            disabled={loading || closing || !canClose || selectedCount === 0}
            onPress={() => void closeSelected()}
          />
        </View>
      ) : null}
      <View className={hasLeadingRow ? "border-t border-border-subtle" : undefined}>
        <ListActionRow
          icon="arrow.clockwise"
          label={m(STALE_PROPOSAL_CARDS_COPY.refresh)}
          loading={loading}
          disabled={loading || closing}
          onPress={() => {
            setOutcome(null);
            refresh();
          }}
        />
      </View>
    </SettingsSection>
  );
}
