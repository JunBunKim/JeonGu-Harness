import { useAtomValue } from "@effect/atom-react";
import {
  UNTRUSTED_MODE_COPY,
  connectedUntrustedModeState,
  untrustedModeAlert,
} from "@t3tools/client-runtime/untrusted-mode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { environmentPresentations } from "../../state/presentation";

export function useConnectedUntrustedMode(environmentId: EnvironmentId) {
  return useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    connectedUntrustedModeState,
  );
}

/**
 * Marks a chat on an untrusted environment and opens its limits. It belongs to the chat, not its
 * header: the iPhone Duo folds header buttons into one menu, and inspector chats have no header.
 */
export function UntrustedModePill(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const state = useConnectedUntrustedMode(props.environmentId);
  if (state === null) return null;
  const { title, message } = untrustedModeAlert(state, m);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      hitSlop={8}
      onPress={() => Dialog.alert(title, message)}
      className="min-h-8 flex-row items-center gap-1.5 self-start rounded-full border border-warning-border bg-warning px-3 active:opacity-60"
    >
      <SymbolView
        name="exclamationmark.triangle"
        size={14}
        tintColorClassName="accent-warning-foreground"
      />
      <Text className="text-sm font-t3-medium text-warning-foreground" numberOfLines={1}>
        {m(UNTRUSTED_MODE_COPY.badge)}
      </Text>
    </Pressable>
  );
}
