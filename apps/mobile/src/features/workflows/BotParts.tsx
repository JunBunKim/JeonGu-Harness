import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  botStateText,
  projectTileMonogram,
  type Bot,
  type TeamState,
} from "@t3tools/client-runtime/bot-team";
import {
  botProjects,
  botSectionsAtom,
  refreshBotSections,
  type BotProject,
  type BotSection,
  type TeamFiles,
} from "@t3tools/client-runtime/state/bot-team";
import { buildProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { projectEnvironment } from "../../state/projects";
import { formatEnvironmentQueryError } from "../../state/query";
import { WORKFLOW_TONE_CLASS } from "./WorkflowsScreen";

const TEAM_FILES: TeamFiles = {
  registry: appAtomRegistry,
  readFile: projectEnvironment.readFile,
  listEntries: projectEnvironment.listEntries,
  skipPictures: true,
};

/** Runs `read` when the screen opens or returns, and when `ready` turns on. */
export function useReadAgain(ready: boolean, read: () => void) {
  const focused = useIsFocused();
  const onRead = useEffectEvent(read);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a bot's files change on its computer, outside React, so navigation focus asks for them again
  useEffect(() => {
    if (focused && ready) onRead();
  }, [focused, ready]);
}

/** The open projects of these computers, connected or not. */
export function useBotProjects(environmentIds: ReadonlySet<EnvironmentId>) {
  const m = useMessages();
  const projects = useProjects();
  const settings = useMobileProjectGroupingSettings();
  const { presentationById } = useEnvironments();
  return botProjects({
    projects,
    groups: buildProjectGroups({ projects, settings }, m),
    environmentIds,
    environmentLabel: (id) => presentationById.get(id)?.entry.target.label,
  });
}

/** `connected` holds reads back while the only computer asked is away. */
export function useBotSections(projects: ReadonlyArray<BotProject>, connected = true) {
  const sections = useAtomValue(botSectionsAtom(TEAM_FILES, projects));
  const refreshing = sections.some((section) => section.refreshing);
  const [pulling, setPulling] = useState(false);
  if (pulling && !(refreshing && connected)) setPulling(false);
  // The first read is already under way when the screen opens.
  useReadAgain(connected, () =>
    refreshBotSections(
      TEAM_FILES,
      sections.filter((section) => !section.refreshing).map((section) => section.project),
    ),
  );
  return {
    sections,
    pull: {
      refreshing: pulling,
      onRefresh: () => {
        refreshBotSections(TEAM_FILES, projects);
        setPulling(true);
      },
    },
  };
}

export const readBotSection = (section: BotSection) =>
  refreshBotSections(TEAM_FILES, [section.project]);

export function QuietLine(props: { readonly children: string }) {
  return <Text className="text-sm text-foreground-muted">{props.children}</Text>;
}

export function ReadFailure(props: {
  readonly message: string;
  readonly retrying: boolean;
  readonly onRetry: () => void;
}) {
  const m = useMessages();
  return (
    <View className="gap-2">
      <ErrorBanner message={props.message} />
      <Button
        label={m(msg("Retry"))}
        size="compact"
        disabled={props.retrying}
        onPress={props.onRetry}
      />
    </View>
  );
}

/** Why a project's bots could not be read. Those it still shows may be out of date. */
export function BotSectionFailure(props: { readonly section: BotSection }) {
  const m = useMessages();
  const { failure, refreshing } = props.section;
  if (failure === null) return null;
  const reason = formatEnvironmentQueryError(failure, m);
  return (
    <View className="px-5 py-3">
      <ReadFailure
        message={m(msg`Could not read this project's bot team. ${{ reason }}`)}
        retrying={refreshing}
        onRetry={() => readBotSection(props.section)}
      />
    </View>
  );
}

export function BotProfileProblemRow(props: { readonly file: string }) {
  const m = useMessages();
  return (
    <View accessible className="gap-0.5 border-b border-border-subtle px-5 py-3">
      <Text className="text-sm text-danger-foreground">
        {m(msg("Could not read this bot's profile."))}
      </Text>
      <Text className="font-mono text-xs text-foreground-muted">{props.file}</Text>
    </View>
  );
}

export function BotInitials(props: { readonly name: string }) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="size-10 items-center justify-center rounded-full bg-subtle-strong"
    >
      <Text className="font-t3-bold text-xs text-foreground-secondary">
        {projectTileMonogram(props.name)}
      </Text>
    </View>
  );
}

export interface BotStateProps {
  readonly bot: Bot;
  /** Null while its runs are not known. */
  readonly status: TeamState | null;
  readonly runsFailed: boolean;
}

const STATE_TONE = { waiting: "input", working: "working", idle: "quiet" } as const;

export function useBotStateWords(props: BotStateProps) {
  const m = useMessages();
  return [
    botStateText(props, m),
    ...(props.bot.paused === true ? [m(msg({ context: "what a bot is doing" })`Paused`)] : []),
  ] as const;
}

/** What a bot is doing, and beside it whether it is paused: one never hides the other. */
export function BotState(props: BotStateProps) {
  const [state, paused] = useBotStateWords(props);
  const tone = STATE_TONE[props.status?.state ?? "idle"];
  return (
    <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
      <Text className={cn("shrink font-t3-medium text-xs", WORKFLOW_TONE_CLASS[tone])}>
        {state}
      </Text>
      {paused === undefined ? null : (
        <View className="rounded-md bg-subtle px-2 py-0.5">
          <Text className="text-xs text-foreground-secondary">{paused}</Text>
        </View>
      )}
    </View>
  );
}
