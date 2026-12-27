import type { ProposalComposerBanner as Banner } from "@t3tools/client-runtime/proposal-reply-state";
import { mSource, msg, useMessages } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";

/** Cards whose question was answered with Just send; closing it any other way asks again. */
export const askedProposalCardIds = new Set<string>();
export const NOT_SENT = msg(
  "Not sent. This can't be approved from here now. Your message is kept.",
);
/** True while sending, after a lost connection and once unconfirmed: none of them is a "no". */
export const WAITING_FOR_ANSWER = msg(
  "Waiting for T3 to confirm your approval. Your message stays here, and the proposal shows the answer it recorded.",
);

export function ProposalComposerBanner(props: {
  readonly banner: Banner | null;
  readonly unanswered: boolean;
  readonly disabled: boolean;
  readonly onApprove: () => void;
}) {
  const m = useMessages();
  const { banner, unanswered, disabled, onApprove } = props;
  const line = banner?.blocksSend ? `${banner.label}: ${banner.blockedReason}` : banner?.label;
  if (!banner && !unanswered) return null;
  return (
    <View className="gap-2 px-4 pb-2" accessibilityLiveRegion="polite">
      {unanswered && (
        <Text className="text-xs text-warning-foreground">{m(WAITING_FOR_ANSWER)}</Text>
      )}
      {line && <Text className="text-xs text-foreground">{line}</Text>}
      {banner?.showApproveAndSend ? (
        <Button
          size="compact"
          label={m(msg("Approve and send"))}
          disabled={disabled}
          onPress={onApprove}
        />
      ) : null}
    </View>
  );
}

export function askBeforeSending(
  question: string,
  approve: () => void,
  justSend: () => void,
  resolve: MessageResolver = mSource,
) {
  const buttons = [
    { text: resolve(msg("Keep editing")), style: "cancel" as const },
    { text: resolve(msg("Just send")), onPress: justSend },
    { text: resolve(msg("Approve and send")), onPress: approve },
  ];
  Dialog.alert(question, undefined, buttons, { cancelable: true });
}
