import * as Layer from "effect/Layer";

import { layer } from "../src/jeongu/SafetyFloorSettingsService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";

/** The real service over an empty database: the Documents rule is off and its mirror says so. */
export const layerSafetyFloorSettingsTest = layer.pipe(
  Layer.provide([ManagedPolicy.layerTest(), SqlitePersistence.layerMemory]),
  Layer.orDie,
);
