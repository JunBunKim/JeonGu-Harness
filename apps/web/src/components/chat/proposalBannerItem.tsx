import type { ProposalComposerBanner } from "@t3tools/client-runtime/proposal-reply-state";
import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { T } from "gt-react";
import { FileCheckIcon } from "lucide-react";

import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** The line that says what sending does to the proposal cards, or the question Send asks first. */
export function proposalBannerItem(input: {
  readonly banner: ProposalComposerBanner;
  readonly asking: boolean;
  readonly sendDisabled: boolean;
  readonly onShowCard: (cardId: TurnItemId) => void;
  readonly onSend: (approveCardId?: TurnItemId) => void;
}): ComposerBannerStackItem {
  const { banner, asking, sendDisabled, onShowCard, onSend } = input;
  const card = banner.blockedCard ?? banner.listeningCards[0]!;
  return {
    id: "proposal-reply",
    variant: asking || banner.blocksSend ? "warning" : "info",
    icon: <FileCheckIcon />,
    title: (
      <span className="whitespace-normal wrap-anywhere">
        {asking ? banner.askFirstQuestion : banner.label}
      </span>
    ),
    ...(banner.blocksSend ? { description: banner.blockedReason } : {}),
    actions: (
      <>
        <Button size="xs" variant="ghost" onClick={() => onShowCard(card.turnItemId)}>
          <T>Show card</T>
        </Button>
        {asking ? (
          <Button size="xs" variant="outline" disabled={sendDisabled} onClick={() => onSend()}>
            <T>Just send</T>
          </Button>
        ) : null}
        {banner.showApproveAndSend ? (
          <Button
            size="xs"
            variant="outline"
            disabled={sendDisabled}
            onClick={() => onSend(card.turnItemId)}
          >
            <T>Approve and send</T>
          </Button>
        ) : null}
      </>
    ),
  };
}
