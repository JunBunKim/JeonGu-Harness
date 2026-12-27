import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { hasBotsOn } from "@t3tools/client-runtime/bot-team";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react-native";
import { useContext } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { uuidv4 } from "../../lib/uuid";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  botMissionDraftAtom,
  botTeamProblem,
  editBotMission,
  startBotMission,
} from "./botMissionStart";

const notPermittedAtom = Atom.make(false);

/** The connected computers that can run a bot mission, by name. A mission is a workflow run. */
function useBotComputers() {
  const { environments } = useEnvironments();
  return new Map(
    environments
      .filter(hasBotsOn)
      .map(({ environmentId, label }) => [environmentId, label] as const),
  );
}

/** Opens the sheet below, and the list of bots. Hidden while no connected computer has bots on. */
export function BotButtons() {
  const navigation = useNavigation();
  const m = useMessages();
  if (useBotComputers().size === 0) return null;
  return (
    <View className="flex-row gap-3 px-5 pt-3">
      <View className="min-w-0 flex-1">
        <Button
          label={m(msg("Start Bot mission"))}
          icon="plus"
          fullWidth
          onPress={() => navigation.navigate("BotMissionStart")}
        />
      </View>
      <Button
        label={m(msg({ context: "page title and button, the bots of every project" })`Bots`)}
        onPress={() => navigation.navigate("Bots")}
      />
    </View>
  );
}

/** Picks a project with an accepted bot team, takes the request, and opens the run it starts. */
export function BotMissionStartSheet() {
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const m = useMessages();
  const computers = useBotComputers();
  const projects = useProjects()
    .filter(
      ({ environmentId, archivedAt, isScratch }) =>
        computers.has(environmentId) && archivedAt == null && isScratch !== true,
    )
    .sort((left, right) => left.title.localeCompare(right.title));
  const draft = useAtomValue(botMissionDraftAtom);
  // A project whose computer went away is no longer listed, so it can't be sent to either.
  const picked = projects.find(
    ({ environmentId, id }) =>
      environmentId === draft.project?.environmentId && id === draft.project.projectId,
  );
  const team = useEnvironmentQuery(
    picked === undefined
      ? null
      : serverEnvironment.botTeam({
          environmentId: picked.environmentId,
          input: { projectId: picked.id },
        }),
  );
  const canStart = useAtomValue(
    picked === undefined
      ? notPermittedAtom
      : serverEnvironment.startWorkflowRun.permissionAtom(picked.environmentId),
  );
  const start = useAtomCommand(serverEnvironment.startWorkflowRun, { reportFailure: false });
  const verification = team.data?.verification ?? null;
  const blocked =
    picked === undefined
      ? projects.length === 0
        ? m(msg("No computer with Bots on has an open project."))
        : m(msg("Pick a project first."))
      : !canStart
        ? m(msg("You don't have permission to start missions on this computer."))
        : team.error !== null
          ? team.error
          : verification === null
            ? m(msg("Checking the project's bot team…"))
            : botTeamProblem(verification, m);
  const submit = async () => {
    const run = await startBotMission(registry, uuidv4, start, m);
    // Closed meanwhile: the run is in the Workflows list behind it.
    if (run === null || !navigation.isFocused()) return;
    navigation.dispatch(StackActions.replace("WorkflowRun", run));
  };
  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      header={
        <SheetHeader title={m(msg("Start Bot mission"))} onClose={() => navigation.goBack()} />
      }
      footer={
        <Button
          label={m(msg("Start mission"))}
          tone="primary"
          fullWidth
          disabled={blocked !== null || draft.prompt.trim() === "" || draft.sending}
          loading={draft.sending}
          onPress={() => void submit()}
        />
      }
    >
      <TextInput
        multiline
        accessibilityLabel={m(msg("What should the team do?"))}
        placeholder={m(msg("What should the team do?"))}
        className="max-h-48 min-h-24"
        textAlignVertical="top"
        value={draft.prompt}
        editable={!draft.sending}
        onChangeText={(prompt) => editBotMission(registry, { prompt })}
      />
      {draft.error === null ? null : (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {draft.error}
        </Text>
      )}
      <Text className="px-1 text-sm text-foreground-muted">
        {blocked ??
          (verification?.status === "accepted"
            ? m(
                msg`Team: ${{ names: verification.settings.makers.map(({ name }) => name).join(", ") }}`,
              )
            : null)}
      </Text>
      {/* A team can be accepted on another device while this is open. */}
      {picked === undefined || team.isPending || verification?.status === "accepted" ? null : (
        <Button label={m(msg("Check again"))} size="compact" onPress={team.refresh} />
      )}
      {projects.length === 0 ? null : (
        <ListSection title={m(msg("Project"))} separated>
          {projects.map((project) => (
            <ListChoiceRow
              key={`${project.environmentId}:${project.id}`}
              label={project.title}
              description={`${computers.get(project.environmentId)} · ${project.workspaceRoot}`}
              selected={project === picked}
              disabled={draft.sending}
              onPress={() =>
                editBotMission(registry, {
                  project: { environmentId: project.environmentId, projectId: project.id },
                })
              }
            />
          ))}
        </ListSection>
      )}
    </FitSheet>
  );
}
