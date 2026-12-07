import type { ModelSelection } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { opusFloorRefusal } from "./OpusFloor.ts";

/**
 * Judges a selection against its instance's current model list, re-read on every call so a catalog
 * update moves the floor at once. A missing catalog leaves an Opus selection unverified.
 */
export const makeOpusFloorCheck = Effect.gen(function* () {
  const builtWith = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  return Effect.fnUntraced(function* (selection: ModelSelection) {
    const registry = Option.orElse(
      yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
      () => builtWith,
    );
    const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    return opusFloorRefusal(selection, provider?.models ?? []);
  });
});
