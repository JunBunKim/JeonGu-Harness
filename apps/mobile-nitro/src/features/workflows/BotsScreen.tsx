import { useAtomValue } from "@effect/atom-react";
import {
  type BotSection,
  botSectionsAtom,
  botStatus,
  refreshBotSections,
  usableRuns,
} from "@t3tools/client-runtime/state/bot-team";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import {
  botEnvironmentsAtom,
  botProjectsAtom,
  botProjectsLoadedAtom,
  teamFiles,
} from "./botMission.ts";
import { BotSummary, TeamFailure, useReadAgain } from "./BotParts.tsx";

const ROW_LAYOUT = {
  paddingLeft: 20,
  paddingRight: 20,
  paddingTop: 12,
  paddingBottom: 12,
} as const;

function ProjectBots(props: {
  readonly section: BotSection;
  readonly runs: WorkflowRunsSnapshot | null;
  readonly runsFailed: boolean;
}) {
  const { project, members, failure } = props.section;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, projectId, workspaceRoot } = project;
  return (
    <View>
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={0}
        layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 12, paddingBottom: 4 }}
      >
        {project.label}
      </Text>
      {failure === null ? null : (
        <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4 }}>
          <TeamFailure section={props.section} />
        </View>
      )}
      {members.map((member) => (
        <View key={member.kind === "bot" ? member.bot.id : member.file}>
          {member.kind === "bot" ? (
            <Pressable
              onPress={() =>
                navigation.push("Bot", {
                  environmentId,
                  projectId,
                  botId: member.bot.id,
                  title: member.bot.name,
                })
              }
              layout={ROW_LAYOUT}
            >
              <BotSummary
                bot={member.bot}
                status={botStatus(member.bot, props.runs, workspaceRoot)}
                runsFailed={props.runsFailed}
              />
            </Pressable>
          ) : (
            <View layout={{ ...ROW_LAYOUT, gap: 4 }}>
              <Text fontSize={14} color={theme.danger} numberOfLines={0}>
                {m(msg("Could not read this bot's profile."))}
              </Text>
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {member.file}
              </Text>
            </View>
          )}
          <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
        </View>
      ))}
    </View>
  );
}

/** The bots of every project on the connected computers, and what each is doing. */
export function BotsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const listBottomPadding = useListBottomPadding(28);
  const environmentIds = [...useAtomValue(botEnvironmentsAtom)];
  const projects = useAtomValue(botProjectsAtom);
  const projectsLoaded = useAtomValue(botProjectsLoadedAtom);
  const sections = useAtomValue(botSectionsAtom(teamFiles, projects));
  const live = useAtomValue(serverEnvironment.workflowsLiveAcross(JSON.stringify(environmentIds)));
  const [pulled, setPulled] = useState(false);
  const refreshing = sections.some((section) => section.refreshing);
  // The spinner follows the reads the pull started.
  if (pulled && !refreshing) setPulled(false);
  // The first read is already under way when the screen opens.
  useReadAgain(true, () =>
    refreshBotSections(
      teamFiles,
      sections.filter((section) => !section.refreshing).map((section) => section.project),
    ),
  );

  const listed = sections.filter(({ members, failure }) => members.length > 0 || failure !== null);
  // One line for the projects still being read: most have no bots, so their names would only flash.
  const reading = !projectsLoaded || sections.some((each) => !each.loaded);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage
        paddingBottom={listBottomPadding}
        refreshControl={{
          refreshing: pulled,
          onRefresh: () => {
            setPulled(true);
            refreshBotSections(teamFiles, projects);
          },
        }}
      >
        {environmentIds.length === 0 ? (
          <ListMessage
            key="off"
            icon="desktopcomputer"
            title={m(msg("No computer has bots on"))}
            detail={m(
              msg(
                "Bots need a connected computer with both Bots and Workflows on. Turn them on there, in Settings → Labs.",
              ),
            )}
          />
        ) : (
          <>
            {listed.map((section) => {
              const result = live.find(
                (each) => each.environmentId === section.project.environmentId,
              )?.result;
              return (
                <ProjectBots
                  key={section.project.key}
                  section={section}
                  runs={usableRuns(result)}
                  runsFailed={result?._tag === "Failure"}
                />
              );
            })}
            {reading ? (
              <Text
                key="reading"
                fontSize={14}
                color={theme.muted}
                textAlign="center"
                layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 24, paddingBottom: 24 }}
              >
                {m(msg("Loading bots…"))}
              </Text>
            ) : listed.length === 0 ? (
              <ListMessage
                key="none"
                icon="person.2"
                title={m(msg("No bots yet"))}
                detail={m(msg("Set up a bot team on your computer, under Bots."))}
              />
            ) : null}
          </>
        )}
      </ScrollPage>
    </View>
  );
}
