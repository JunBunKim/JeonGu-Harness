import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { hasBotsOn } from "@t3tools/client-runtime/bot-team";
import { botStatus, usableRuns, type BotProject } from "@t3tools/client-runtime/state/bot-team";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useWorkspaceState } from "../../state/workspace";
import {
  BotInitials,
  BotProfileProblemRow,
  BotSectionFailure,
  BotState,
  QuietLine,
  useBotProjects,
  useBotSections,
  useBotStateWords,
  type BotStateProps,
} from "./BotParts";

function BotRow(props: BotStateProps & { readonly project: BotProject }) {
  const { project, ...state } = props;
  const { bot } = state;
  const navigation = useNavigation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[bot.name, ...useBotStateWords(state), bot.job].join(", ")}
      className="flex-row items-center gap-3 border-b border-border-subtle px-5 py-3 active:bg-subtle"
      onPress={() =>
        navigation.navigate("Bot", {
          environmentId: project.environmentId,
          projectId: project.projectId,
          botId: bot.id,
        })
      }
    >
      <BotInitials name={bot.name} />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
          {bot.name}
        </Text>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {bot.job}
        </Text>
        <BotState {...state} />
      </View>
    </Pressable>
  );
}

/** Every bot of every project, on each connected computer with bots on. */
export function BotsRouteScreen() {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const m = useMessages();
  const { environments, isReady } = useEnvironments();
  const environmentIds = environments.filter(hasBotsOn).map(({ environmentId }) => environmentId);
  const live = useAtomValue(serverEnvironment.workflowsLiveAcross(JSON.stringify(environmentIds)));
  const projectsLoading = useWorkspaceState().state.hasSyncingConnectedEnvironment;
  const { sections, pull } = useBotSections(useBotProjects(new Set(environmentIds)));
  const listed = sections.filter(({ members, failure }) => members.length > 0 || failure !== null);
  const loading =
    !isReady ||
    (environmentIds.length > 0 &&
      (projectsLoading ||
        sections.some((section) => section.refreshing && !listed.includes(section))));
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={m(msg({ context: "page title and button, the bots of every project" })`Bots`)}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        refreshControl={<RefreshControl {...pull} />}
      >
        {listed.map((section) => {
          const { project, members } = section;
          const runs = live.find((entry) => entry.environmentId === project.environmentId)?.result;
          return (
            <View key={project.key}>
              <Text
                accessibilityRole="header"
                className="px-5 pb-1 pt-3 font-t3-medium text-xs text-foreground-muted"
              >
                {project.label}
              </Text>
              <BotSectionFailure section={section} />
              {members.map((member) =>
                member.kind === "problem" ? (
                  <BotProfileProblemRow key={member.file} file={member.file} />
                ) : (
                  <BotRow
                    key={member.bot.id}
                    project={project}
                    bot={member.bot}
                    status={botStatus(member.bot, usableRuns(runs), project.workspaceRoot)}
                    runsFailed={runs !== undefined && AsyncResult.isFailure(runs)}
                  />
                ),
              )}
            </View>
          );
        })}
        {loading ? (
          <View className="items-center px-5 py-6">
            <QuietLine>{m(msg("Loading bots…"))}</QuietLine>
          </View>
        ) : environmentIds.length === 0 ? (
          <EmptyState
            variant="plain"
            title={m(msg("No computer has bots on"))}
            detail={m(
              msg(
                "Bots need a connected computer with both Bots and Workflows on. Turn them on there, in Settings → Labs.",
              ),
            )}
          />
        ) : listed.length === 0 ? (
          <EmptyState
            variant="plain"
            title={m(msg("No bots yet"))}
            detail={m(msg("Set up a bot team on your computer, under Bots."))}
          />
        ) : null}
      </ScreenScrollView>
    </View>
  );
}
