import {
  type Bot,
  botStateText,
  projectTileMonogram,
  type TeamState,
} from "@t3tools/client-runtime/bot-team";
import { type BotSection, refreshBotSections } from "@t3tools/client-runtime/state/bot-team";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note } from "../settings/controls.tsx";
import { teamFiles } from "./botMission.ts";
import { workflowQueryError, workflowToneColor } from "./WorkflowStepCard.tsx";

const STATE_TONE = { waiting: "input", working: "working", idle: "quiet" } as const;

/** Calls `refresh` each time the screen is shown again. Its first showing has just read. */
export function useRefreshOnReturn(refresh: () => void) {
  const focused = useIsFocused();
  const shown = useRef(false);
  const onReturn = useEffectEvent(refresh);
  // Files on the computer change without telling this app, so navigation focus asks for them again.
  useEffect(() => {
    if (!focused) return;
    if (shown.current) onReturn();
    shown.current = true;
  }, [focused]);
}

/** Why a part could not be read, with a way to read it again. */
export function ReadFailure(props: { readonly message: string; readonly onRetry: () => void }) {
  const m = useMessages();
  return (
    <View layout={{ gap: 4 }}>
      <Note tone="danger">{props.message}</Note>
      <Button tone="text" label={m(msg("Retry"))} onPress={props.onRetry} />
    </View>
  );
}

/** Why a project's team could not be read; nothing when it was. */
export function TeamFailure({ section }: { readonly section: BotSection }) {
  const m = useMessages();
  if (section.failure === null) return null;
  const reason = workflowQueryError(section.failure, m);
  return (
    <ReadFailure
      message={m(msg`Could not read this project's bot team. ${{ reason }}`)}
      onRetry={() => refreshBotSections(teamFiles, [section.project])}
    />
  );
}

/** A bot's initials, name, job and state, and whether it is paused. */
export function BotSummary(props: {
  readonly bot: Bot;
  readonly status: TeamState | null;
  readonly runsFailed: boolean;
  /** On its own page: its model too, and all of its name and job. */
  readonly full?: boolean;
}) {
  const { bot, status } = props;
  const theme = useTheme();
  const m = useMessages();
  const lines = props.full === true ? 0 : 1;
  return (
    <View layout={{ flexDirection: "row", gap: 12 }}>
      <View
        layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtleStrong, cornerRadius: 20 }}
      >
        <Text fontSize={14} fontWeight="semibold" color={theme.secondary}>
          {projectTileMonogram(bot.name)}
        </Text>
      </View>
      <View layout={{ flex: 1, gap: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            fontSize={props.full === true ? 18 : 15}
            fontWeight={props.full === true ? "bold" : "medium"}
            color={theme.foreground}
            numberOfLines={lines}
            layout={{ flex: 1 }}
          >
            {bot.name}
          </Text>
          {bot.paused === true ? (
            <View
              layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2 }}
              style={{ background: theme.subtleStrong, cornerRadius: 6 }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
                {m(msg({ context: "what a bot is doing" })`Paused`)}
              </Text>
            </View>
          ) : null}
        </View>
        {props.full === true ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {bot.model.model}
          </Text>
        ) : null}
        <Text
          fontSize={props.full === true ? 14 : 12}
          color={theme.secondary}
          numberOfLines={lines}
        >
          {bot.job}
        </Text>
        <Text
          fontSize={12}
          fontWeight="medium"
          color={workflowToneColor(theme, status === null ? "quiet" : STATE_TONE[status.state])}
          numberOfLines={0}
        >
          {botStateText({ status, runsFailed: props.runsFailed }, m)}
        </Text>
      </View>
    </View>
  );
}
