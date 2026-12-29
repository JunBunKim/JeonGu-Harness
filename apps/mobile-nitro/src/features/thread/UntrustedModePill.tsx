import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  UNTRUSTED_MODE_COPY,
  connectedUntrustedModeState,
  untrustedModeAlert,
} from "@t3tools/client-runtime/untrusted-mode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerUntrustedModeState } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

const PILL_TOP = 8;
const PILL_HEIGHT = 32;
/** What a list under the pill leaves clear at its top. */
export const UNTRUSTED_MODE_PILL_SPACE = PILL_TOP + PILL_HEIGHT + 8;

const NO_PRESENTATION = Atom.make<EnvironmentPresentation | null>(null);

export function useConnectedUntrustedMode(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null
      ? NO_PRESENTATION
      : environmentPresentations.presentationAtom(environmentId),
    connectedUntrustedModeState,
  );
}

/**
 * Marks a chat on an untrusted environment and opens its limits. It floats over the chat rather
 * than sitting in the navigation bar, whose buttons the iPhone Duo folds into one menu.
 */
export function UntrustedModePill(props: {
  readonly state: ServerUntrustedModeState;
  readonly left: number;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { top } = useSafeArea("top");
  const { title, message } = untrustedModeAlert(props.state, m);
  return (
    <Pressable
      onPress={() => alert(title, message)}
      accessibilityTitle={title}
      layout={{
        position: "absolute",
        top: top + PILL_TOP,
        left: props.left + 12,
        height: PILL_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 12,
        paddingRight: 12,
        borderWidth: 1,
      }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: PILL_HEIGHT / 2,
      }}
    >
      <Icon name="exclamationmark.triangle" size={14} color={theme.warningForeground} />
      <Text
        fontSize={13}
        fontWeight="medium"
        color={theme.warningForeground}
        numberOfLines={1}
        iosRenderer="label"
      >
        {m(UNTRUSTED_MODE_COPY.badge)}
      </Text>
    </Pressable>
  );
}
