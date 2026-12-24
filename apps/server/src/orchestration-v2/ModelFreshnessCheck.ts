import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  resolveClaudeCatalogModel,
  resolveClaudeModelCatalog,
  resolveClaudeReportedModelSlug,
} from "../provider/ClaudeModelCatalog.ts";
import { findCodexCatalogModel } from "../provider/codexModelCatalog.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { outdatedModelRefusal } from "./ModelFreshness.ts";

// Only Codex and Claude legacy marks gate work. Each id is matched as that driver matches it.
const catalogRetirement = (
  driver: ProviderDriverKind,
  catalog: ModelCatalog.ProviderCatalog | undefined,
  bundled: ModelCatalog.ProviderCatalog | undefined,
): ((id: string) => boolean) | undefined => {
  if (driver === "codex") {
    return (id) =>
      (findCodexCatalogModel(catalog, id) ?? findCodexCatalogModel(bundled, id))?.status ===
      "legacy";
  }
  if (driver !== "claudeAgent") return undefined;
  const claude = catalog && resolveClaudeModelCatalog(catalog);
  const bundledClaude = bundled && resolveClaudeModelCatalog(bundled);
  const find = (source: typeof claude, id: string) =>
    source && resolveClaudeCatalogModel(source, resolveClaudeReportedModelSlug(source, id));
  return (id) => (find(claude, id) ?? find(bundledClaude, id))?.model.isLegacy === true;
};

/**
 * Judges a selection against its instance's model list and its driver's model catalog, both re-read
 * on every call so an update applies at once. A missing list leaves an Opus selection unverified.
 */
export const makeOutdatedModelCheck = Effect.gen(function* () {
  const builtWithRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const builtWithCatalog = yield* Effect.serviceOption(ModelCatalog.ModelCatalog);
  return Effect.fnUntraced(function* (selection: ModelSelection) {
    const registry = Option.orElse(
      yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
      () => builtWithRegistry,
    );
    const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    if (provider?.driver !== "codex" && provider?.driver !== "claudeAgent") {
      return outdatedModelRefusal(selection, provider?.models ?? []);
    }
    const modelCatalog = Option.orElse(
      yield* Effect.serviceOption(ModelCatalog.ModelCatalog),
      () => builtWithCatalog,
    );
    const catalog = Option.isSome(modelCatalog)
      ? yield* modelCatalog.value.current(provider.driver)
      : undefined;
    const bundled = Option.isSome(modelCatalog)
      ? modelCatalog.value.bundled(provider.driver)
      : undefined;
    return outdatedModelRefusal(
      selection,
      provider.models,
      catalogRetirement(provider.driver, catalog, bundled),
    );
  });
});
