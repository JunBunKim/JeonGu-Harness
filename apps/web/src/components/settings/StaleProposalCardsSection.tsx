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
import { CommandId, type EnvironmentId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useMessages } from "gt-react";
import { useRef, useState } from "react";

import { cn, randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function StaleProposalCardsSection({
  environments,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig: Pick<ServerConfig, "proposalStaleList" | "proposalTypedReplies"> | null;
  }>;
}) {
  const capable = environments.filter((environment) =>
    supportsStaleProposalCards(environment.serverConfig),
  );
  if (capable.length === 0) return null;
  return (
    <>
      {capable.map((environment) => (
        <EnvironmentStaleProposalCards
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label}
          showEnvironmentLabel={capable.length > 1}
        />
      ))}
    </>
  );
}

function EnvironmentStaleProposalCards(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly showEnvironmentLabel: boolean;
}) {
  const canRead = useAtomValue(
    serverEnvironment.listStaleProposalCards.permissionAtom(props.environmentId),
  );
  if (!canRead) return null;
  return <EnvironmentStaleProposalCardsContent {...props} />;
}

function EnvironmentStaleProposalCardsContent({
  environmentId,
  label,
  showEnvironmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly showEnvironmentLabel: boolean;
}) {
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
      createCommandId: () => CommandId.make(randomUUID()),
      resolve: m,
    });
    closingRef.current = false;
    setClosing(false);
    setOutcome(result);
    refresh();
  };

  const title = showEnvironmentLabel
    ? `${m(STALE_PROPOSAL_CARDS_COPY.title)} · ${label}`
    : m(STALE_PROPOSAL_CARDS_COPY.title);

  return (
    <SettingsSection
      id={showEnvironmentLabel ? `stale-proposal-cards-${environmentId}` : "stale-proposal-cards"}
      title={title}
      description={m(STALE_PROPOSAL_CARDS_COPY.description)}
      headerAction={
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={loading || closing}
            onClick={() => {
              setOutcome(null);
              refresh();
            }}
          >
            {m(STALE_PROPOSAL_CARDS_COPY.refresh)}
          </Button>
          {currentItems.length > 0 ? (
            <Button
              size="xs"
              disabled={loading || closing || !canClose || selectedCount === 0}
              onClick={() => void closeSelected()}
            >
              {staleProposalCloseButtonLabel(selectedCount, closing, m)}
            </Button>
          ) : null}
        </div>
      }
    >
      {outcome !== null ? (
        <div
          className={cn(
            "px-3 py-2.5 text-xs sm:px-4",
            outcome.tone === "error" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {outcome.message}
        </div>
      ) : null}
      {loadError !== null ? (
        <div className="px-3 py-2.5 text-xs text-destructive sm:px-4">{loadError}</div>
      ) : null}
      {!canClose && currentItems.length > 0 ? (
        <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {m(STALE_PROPOSAL_CARDS_COPY.readOnly)}
        </div>
      ) : null}
      {items === null ? (
        loading ? (
          <SettingsRow title={m(STALE_PROPOSAL_CARDS_COPY.loading)} />
        ) : null
      ) : items.length === 0 ? (
        <SettingsRow title={m(STALE_PROPOSAL_CARDS_COPY.empty)} />
      ) : (
        items.map((item) => {
          const { cardTitle, threadTitle } = staleProposalCardTitles(item, m);
          const checked = !excludedIds.has(item.turnItemId);
          return (
            <label
              key={item.turnItemId}
              className={cn(
                "flex items-start gap-3 px-3 py-3 sm:px-4",
                closing || !canClose ? "opacity-64" : "cursor-pointer hover:bg-muted/30",
              )}
            >
              <div className="pt-0.5">
                <Checkbox
                  checked={checked}
                  disabled={closing || !canClose}
                  onCheckedChange={() =>
                    setExcludedIds((previous) =>
                      toggleStaleProposalCardExclusion(previous, item.turnItemId),
                    )
                  }
                />
              </div>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-sm font-medium text-foreground" dir={textDirection(cardTitle)}>
                  {cardTitle}
                </div>
                <div className="text-xs text-muted-foreground" dir={textDirection(threadTitle)}>
                  {threadTitle}
                </div>
              </div>
            </label>
          );
        })
      )}
    </SettingsSection>
  );
}
