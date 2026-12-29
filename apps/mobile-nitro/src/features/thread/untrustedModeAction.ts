import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  connectedUntrustedModeState,
  untrustedModeAlert,
} from "@t3tools/client-runtime/untrusted-mode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { alert } from "../../ui/uikit.ts";

export const UNTRUSTED_MODE_ACTION_ID = "untrusted-session";

const NO_PRESENTATION = Atom.make<EnvironmentPresentation | null>(null);

/** The header button that marks a chat on a connected untrusted environment and opens its limits. */
export function useUntrustedModeAction(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const state = useAtomValue(
    environmentId === null
      ? NO_PRESENTATION
      : environmentPresentations.presentationAtom(environmentId),
    connectedUntrustedModeState,
  );
  if (state === null) return null;
  const { title, message } = untrustedModeAlert(state, m);
  return {
    item: { id: UNTRUSTED_MODE_ACTION_ID, title, systemImage: "exclamationmark.shield.fill" },
    show: () => alert(title, message),
  };
}
