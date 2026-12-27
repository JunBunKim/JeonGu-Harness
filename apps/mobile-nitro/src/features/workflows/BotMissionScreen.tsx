import { useAtomValue } from "@effect/atom-react";
import { makeRoomDrafts } from "@t3tools/client-runtime/state/jeongu-drafts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRef, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { FieldRow, Note, SettingsPage, ValueRow } from "../settings/controls.tsx";
import { startBotMission } from "./botMission.logic.ts";
import {
  type BotMissionProject,
  botMissionProjectsAtom,
  canStartBotMissionAtom,
} from "./botMission.ts";
import { workflowQueryError } from "./WorkflowStepCard.tsx";

// Kept in memory only, which is enough to outlive the sheet.
const memoryOnly = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const missionDrafts = makeRoomDrafts(() => memoryOnly, randomUUID);

/** Starts a mission for a project's accepted bot team, then shows its run. */
export function BotMissionScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const projects = useAtomValue(botMissionProjectsAtom);
  const canStart = useAtomValue(canStartBotMissionAtom);
  const [picked, setPicked] = useState<string | null>(null);
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const starting = useRef(false);
  const project =
    projects.find(({ key }) => key === picked) ?? (projects.length === 1 ? projects[0] : undefined);

  const start = async ({ key, environmentId, projectId }: BotMissionProject) => {
    if (starting.current) return;
    starting.current = true;
    setStartingKey(key);
    setFailure(null);
    const result = await startBotMission(missionDrafts, key, (input) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.startWorkflowRun,
        { environmentId, input: { projectId, ...input } },
        { reportFailure: false },
      ),
    ).finally(() => {
      starting.current = false;
      setStartingKey(null);
    });
    if (result === null) return;
    if (result._tag === "Success") {
      // Closed while it was starting: the run is in the list.
      if (navigation.isFocused())
        navigation.replace("WorkflowRun", {
          environmentId,
          runId: result.value.runId,
          title: mNow(msg("Bot mission")),
        });
      return;
    }
    const message = commandError(result);
    if (message !== null) setFailure({ key, message });
    // The team may be what changed.
    appAtomRegistry.refresh(serverEnvironment.botTeam({ environmentId, input: { projectId } }));
  };

  return (
    <SettingsPage lazy>
      {projects.length === 0 ? (
        <Note key="none">
          {canStart
            ? m(
                msg(
                  "There is no project to start a mission in. Add one on a computer with Bots on first.",
                ),
              )
            : m(
                msg(
                  "Bots need a connected computer with both Bots and Workflows on. Turn them on there, in Settings → Labs.",
                ),
              )}
        </Note>
      ) : (
        <GroupedSection key="project">
          <ValueRow
            label={m(msg("Project"))}
            value={project?.title ?? m(msg("Choose project"))}
            chevron="down"
            disabled={startingKey !== null}
            menu={
              <MenuOverlay
                accessibilityTitle={m(msg("Choose project"))}
                items={projects.map(({ key, label }) => ({
                  id: key,
                  title: label,
                  group: "project",
                  on: key === project?.key,
                }))}
                onSelect={setPicked}
              />
            }
          />
        </GroupedSection>
      )}
      {project === undefined ? null : (
        <MissionForm
          key={project.key}
          project={project}
          starting={startingKey === project.key}
          error={failure?.key === project.key ? failure.message : null}
          onStart={() => void start(project)}
        />
      )}
    </SettingsPage>
  );
}

function MissionForm(props: {
  readonly project: BotMissionProject;
  readonly starting: boolean;
  readonly error: string | null;
  readonly onStart: () => void;
}) {
  const m = useMessages();
  const { key, label, environmentId, projectId } = props.project;
  const { text } = useSyncExternalStore(missionDrafts.subscribe, () => missionDrafts.read(key));
  const teamAtom = serverEnvironment.botTeam({ environmentId, input: { projectId } });
  const teamResult = useAtomValue(teamAtom);
  const team = AsyncResult.getOrElse(teamResult, () => null)?.verification;
  const failed = teamResult._tag === "Failure" ? workflowQueryError(teamResult.cause, m) : null;
  const accepted = failed === null && team?.status === "accepted";
  return (
    <View layout={{ gap: 16 }}>
      <View layout={{ gap: 6 }}>
        <Note>{label}</Note>
        {failed !== null ? (
          <>
            <Note tone="danger">{failed}</Note>
            <Button
              tone="text"
              label={m(msg("Retry"))}
              onPress={() => appAtomRegistry.refresh(teamAtom)}
            />
          </>
        ) : team === undefined ? (
          <Note>{m(msg("Checking its bot team…"))}</Note>
        ) : team.status === "accepted" ? (
          <Note>
            {m(msg`Bots: ${{ names: team.settings.makers.map(({ name }) => name).join(", ") }}`)}
          </Note>
        ) : (
          <Note tone="danger">
            {team.status === "none"
              ? m(msg("This project has no accepted bot team. Accept one in a setup chat first."))
              : m(
                  msg`The bot team changed since it was accepted. Review it in a setup chat. ${{ reasons: team.reasons.join(" ") }}`,
                )}
          </Note>
        )}
      </View>
      <GroupedSection>
        <FieldRow
          placeholder={m(msg("What should the team do?"))}
          defaultValue={text}
          multiline
          disabled={props.starting}
          onChange={(next) => missionDrafts.edit(key, next)}
        />
      </GroupedSection>
      {props.error === null ? null : <Note tone="danger">{props.error}</Note>}
      <Button
        label={props.starting ? m(msg("Starting…")) : m(msg("Start mission"))}
        tone="primary"
        fullWidth
        disabled={props.starting || !accepted || text.trim() === ""}
        onPress={props.onStart}
      />
    </View>
  );
}
