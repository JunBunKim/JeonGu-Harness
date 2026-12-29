import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { JEONGU_SAFETY_FLOOR_STATE_FILENAME } from "./antigravityInterrogateHook.ts";
import { readSafetyFloorMirror } from "./claudeSafetyFloor.mjs";
import { SafetyFloorSettingsService } from "./SafetyFloorSettingsService.ts";

/** Reads the folder in force on every call: null unless the saved mirror agrees with the policy. */
export const makeDocumentsWorkFolderReader = Effect.fn("JeonGu.makeDocumentsWorkFolderReader")(
  function* (stateDir: string) {
    const safetyFloor = yield* SafetyFloorSettingsService;
    const mirrorPath = (yield* Path.Path).join(stateDir, JEONGU_SAFETY_FLOOR_STATE_FILENAME);
    return () => {
      const policy = safetyFloor.getLivePolicy();
      return policy !== null && readSafetyFloorMirror(mirrorPath) === policy ? policy : null;
    };
  },
);
