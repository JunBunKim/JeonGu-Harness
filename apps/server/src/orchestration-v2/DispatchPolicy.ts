import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DispatchDecision,
} from "@t3tools/contracts/orchestrationV2";
import { EnvironmentId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { JEONGU_BRAND } from "@t3tools/shared/jeonguBrand";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { type CatalogModel, findCatalogModel } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { checkJeonGuMigrations } from "../jeongu/JeonGuMigrations.ts";
import { checkMigrations } from "../persistence/Migrations.ts";
import {
  stripClaudeBackendDecoration,
  stripClaudeContextWindowSuffix,
} from "../provider/ClaudeModelCatalog.ts";
import { BUNDLED_MODEL_MANIFEST } from "../provider/ModelManifest.ts";

export const DISPATCH_POLICY_FILE = "orchestration-policy.json";

const EFFORT_OPTION_IDS = ["effort", "reasoningEffort", "thought_level"] as const;
const EffortName = Schema.Literals([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultrathink",
]);

// The row rules of `validate_policy.py`; `tier` and other keys the server does not use are ignored.
const PolicyRow = Schema.Struct({
  providerDriver: Schema.Literals(["claudeAgent", "codex", "antigravity"]),
  effortOption: Schema.Literals(EFFORT_OPTION_IDS),
  defaultEffort: Schema.optionalKey(Schema.NullOr(EffortName)),
  requireExplicitEffort: Schema.optionalKey(Schema.Boolean),
  lockedEffort: Schema.optionalKey(EffortName),
  allowedEfforts: Schema.Array(EffortName).check(Schema.isMinLength(1)),
  // Any value decodes, so a malformed opt-in never invalidates the file; only `true` opts in.
  allowPersistent: Schema.optionalKey(Schema.Unknown),
}).check(
  Schema.makeFilter((row) => {
    const allowed = row.allowedEfforts;
    const defaultEffort = row.defaultEffort ?? null;
    if (new Set(allowed).size !== allowed.length) return "allowedEfforts lists an effort twice";
    if ((row.requireExplicitEffort === true) !== (defaultEffort === null)) {
      return "defaultEffort must be null exactly when requireExplicitEffort is true";
    }
    if (defaultEffort !== null && !allowed.includes(defaultEffort)) {
      return "defaultEffort must be one of allowedEfforts";
    }
    const lock = row.lockedEffort;
    if (
      lock !== undefined &&
      (defaultEffort !== lock || allowed.length !== 1 || allowed[0] !== lock)
    ) {
      return "lockedEffort must equal defaultEffort and be the only allowed effort";
    }
    return true;
  }),
);

const PolicyTierNumber = Schema.Literals([1, 2, 3, 4]);
const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

const PolicyTierRoute = Schema.Struct({
  model: NonEmptyString,
  effort: EffortName,
  fallbackModel: Schema.optionalKey(NonEmptyString),
  fallbackEffort: Schema.optionalKey(EffortName),
});

const PolicyTierEntry = Schema.Struct({
  tier: PolicyTierNumber,
  // Any value decodes, so a malformed description never blocks delegation; `standingRules.ts` checks it.
  description: Schema.optionalKey(Schema.Unknown),
  models: Schema.Record(Schema.String, PolicyTierRoute),
});

const PolicyTiers = Schema.Record(Schema.String, PolicyTierEntry).check(
  Schema.makeFilter((tiers) => {
    const entries = Object.values(tiers);
    return (
      new Set(entries.map((entry) => entry.tier)).size === entries.length ||
      "tiers lists a tier number twice"
    );
  }),
);

const AutomaticDelegation = Schema.Struct({
  projectId: ProjectId,
  environmentId: EnvironmentId,
  peerProjectId: ProjectId,
  linkedAt: TrimmedNonEmptyString,
});
const isAutomaticDelegation = Schema.is(AutomaticDelegation);
const PolicyFile = Schema.Struct({
  automaticDelegation: Schema.optionalKey(Schema.Unknown),
  crossProviderOmittedModel: Schema.Literals(["refuse", "upstream"]),
  models: Schema.Record(Schema.String, PolicyRow),
  prohibitedModels: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  manualOnlyModels: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  tiers: Schema.optionalKey(PolicyTiers),
});

export type DispatchPolicyTierNumber = 1 | 2 | 3 | 4;

export interface DispatchPolicyTierRoute {
  readonly model: string;
  readonly effort: string;
  readonly fallbackModel?: string;
  readonly fallbackEffort?: string;
}

export interface DispatchPolicyTier {
  readonly name: string;
  readonly tier: DispatchPolicyTierNumber;
  readonly description?: unknown;
  readonly models: ReadonlyMap<string, DispatchPolicyTierRoute>;
}

export interface DispatchPolicyModel {
  readonly providerDriver: string;
  readonly effortOption: string;
  readonly defaultEffort: string | null;
  readonly requireExplicitEffort: boolean;
  readonly allowedEfforts: ReadonlyArray<string>;
  readonly lockedEffort?: string;
}

export interface DispatchPolicy {
  readonly automaticDelegation?: typeof AutomaticDelegation.Type;
  readonly crossProviderOmittedModel: "refuse" | "upstream";
  readonly models: ReadonlyMap<string, DispatchPolicyModel>;
  readonly prohibitedModels?: ReadonlySet<string>;
  readonly manualOnlyModels?: ReadonlySet<string>;
  readonly tiers?: ReadonlyMap<DispatchPolicyTierNumber, DispatchPolicyTier>;
}

/**
 * `persistent` is allowed only through `allowPersistent: true` on these Codex rows, never in
 * `allowedEfforts`: servers without this opt-in ignore the key and keep enforcing the row.
 */
const PERSISTENT_MODELS: ReadonlySet<string> = new Set(["gpt-6.3-astra"]);

const effectiveAllowedEfforts = (slug: string, row: typeof PolicyRow.Type): ReadonlyArray<string> =>
  row.allowPersistent === true &&
  PERSISTENT_MODELS.has(slug) &&
  row.providerDriver === "codex" &&
  row.lockedEffort === undefined
    ? [...row.allowedEfforts, "persistent"]
    : row.allowedEfforts;

const toTiers = (
  tiers: NonNullable<(typeof PolicyFile.Type)["tiers"]>,
): ReadonlyMap<DispatchPolicyTierNumber, DispatchPolicyTier> =>
  new Map(
    Object.entries(tiers).map(([name, entry]) => [
      entry.tier,
      {
        name,
        tier: entry.tier,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        models: new Map(
          Object.entries(entry.models).map(([slot, route]) => [
            slot,
            {
              model: route.model,
              effort: route.effort,
              ...(route.fallbackModel === undefined ? {} : { fallbackModel: route.fallbackModel }),
              ...(route.fallbackEffort === undefined
                ? {}
                : { fallbackEffort: route.fallbackEffort }),
            },
          ]),
        ),
      },
    ]),
  );

const toPolicy = (file: typeof PolicyFile.Type): DispatchPolicy => ({
  ...(isAutomaticDelegation(file.automaticDelegation) && {
    automaticDelegation: file.automaticDelegation,
  }),
  crossProviderOmittedModel: file.crossProviderOmittedModel,
  models: new Map(
    Object.entries(file.models).map(([slug, row]) => [
      slug,
      {
        providerDriver: row.providerDriver,
        effortOption: row.effortOption,
        defaultEffort: row.defaultEffort ?? null,
        requireExplicitEffort: row.requireExplicitEffort ?? false,
        allowedEfforts: effectiveAllowedEfforts(slug, row),
        ...(row.lockedEffort === undefined ? {} : { lockedEffort: row.lockedEffort }),
      },
    ]),
  ),
  ...(file.prohibitedModels && { prohibitedModels: new Set(file.prohibitedModels) }),
  ...(file.manualOnlyModels && { manualOnlyModels: new Set(file.manualOnlyModels) }),
  ...(file.tiers === undefined ? {} : { tiers: toTiers(file.tiers) }),
});

const decodePolicyFile = Schema.decodeUnknownResult(PolicyFile);
const decodePolicyJson = Schema.decodeUnknownResult(Schema.fromJsonString(PolicyFile));

/** All or nothing: any invalid row makes the whole file invalid. */
export const decodeDispatchPolicy = (raw: unknown): DispatchPolicy | undefined =>
  Result.match(decodePolicyFile(raw), { onFailure: () => undefined, onSuccess: toPolicy });

export type DispatchPolicyState =
  | { readonly kind: "Loaded"; readonly policy: DispatchPolicy }
  /** No policy file, and SQLite records none ever seen here: upstream defaults apply. */
  | { readonly kind: "Unconfigured" }
  | { readonly kind: "MissingAfterConfigured"; readonly path: string }
  | { readonly kind: "Invalid"; readonly path: string; readonly reason: string }
  /** SQLite could not say whether a policy file was ever seen here. */
  | { readonly kind: "Unconfirmed"; readonly path: string; readonly reason: string };

type Reader = { readonly read: Effect.Effect<DispatchPolicyState> };
const UNWIRED = { kind: "Unconfirmed", path: DISPATCH_POLICY_FILE, reason: "no reader" } as const;

export class DispatchPolicyReader extends Context.Reference<Reader>(
  "t3/orchestration-v2/DispatchPolicy/DispatchPolicyReader",
  { defaultValue: () => ({ read: Effect.succeed(UNWIRED) }) },
) {}

export const layerUncheckedForTest = Layer.succeed(DispatchPolicyReader, {
  read: Effect.succeed({ kind: "Unconfigured" as const }),
});

const RESET = `run \`${JEONGU_BRAND.cliName} dispatch-policy reset\` in an owner terminal`;

/** Why nothing may run in `state`, or undefined when work may proceed. */
export const refusalOf = (state: DispatchPolicyState): string | undefined => {
  switch (state.kind) {
    case "Loaded":
    case "Unconfigured":
      return undefined;
    case "MissingAfterConfigured":
      return `Dispatch policy missing at ${state.path} (fail-closed). Restore the file, or ${RESET} to run without one.`;
    case "Invalid":
      return `Dispatch policy invalid (${state.reason}) at ${state.path} (fail-closed). Repair the file, or move it away and then ${RESET}.`;
    case "Unconfirmed":
      return `Dispatch policy unconfirmed (${state.reason}) at ${state.path} (fail-closed).`;
  }
};

export function resolveDispatchPolicy(
  r: Reader,
): Effect.Effect<DispatchPolicy | undefined, string> {
  return Effect.flatMap(r.read, (s) => {
    if (s.kind === "Loaded") return Effect.succeed(s.policy);
    const refusal = refusalOf(s);
    return refusal === undefined ? Effect.undefined : Effect.fail(refusal);
  });
}

const makeReader = Effect.fn("DispatchPolicyReader.make")(function* (policyPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);
  let cached: { readonly text: string; readonly policy: DispatchPolicyState } | undefined;
  // A file was seen that SQLite has not latched yet.
  let pendingObservedFile = false;
  let lastWarning: string | undefined;

  const refused = (kind: "Invalid" | "Unconfirmed", reason: string): DispatchPolicyState => ({
    kind,
    path: policyPath,
    reason,
  });

  const warnOnce = Effect.fnUntraced(function* (state: DispatchPolicyState) {
    const warning = refusalOf(state);
    if (warning === lastWarning) return;
    lastWarning = warning;
    if (warning !== undefined) yield* Effect.logWarning(warning);
  });

  // Read every time, because a reset runs in another process.
  const confirmLatch = Effect.fnUntraced(function* () {
    const rows = yield* sql`SELECT id FROM jeongu_dispatch_policy_state WHERE id = 1`.pipe(
      sql.withTransaction,
      Effect.provideService(SqlClient.BeginTransaction, "BEGIN"),
      NodeSqliteClient.readOnly,
    );
    if (rows.length === 0) {
      cached = undefined;
      if (!pendingObservedFile) return false;
      yield* sql`
        INSERT INTO jeongu_dispatch_policy_state (id, latched_at)
        VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT (id) DO NOTHING
      `.pipe(sql.withTransaction);
    }
    pendingObservedFile = false;
    return true;
  });

  const load = Effect.fn("DispatchPolicyReader.load")(function* (text: string) {
    const decoded = decodePolicyJson(text);
    if (Result.isFailure(decoded)) return refused("Invalid", decoded.failure.message);
    const policy = toPolicy(decoded.success);
    yield* Effect.logInfo(
      `Dispatch policy loaded from ${policyPath}: ${policy.models.size} models.`,
    );
    return { kind: "Loaded" as const, policy };
  });

  const readState = Effect.fn("DispatchPolicyReader.read")(function* () {
    const file = yield* fileSystem.readFileString(policyPath).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.result,
    );
    const text = Result.getOrUndefined(file);
    if (text === undefined) cached = undefined;
    else pendingObservedFile = true;
    // Nothing was read, so this must not latch a fresh install.
    if (Result.isFailure(file)) return refused("Invalid", file.failure.message);
    const latched = yield* Effect.result(confirmLatch());
    if (Result.isFailure(latched)) return refused("Unconfirmed", latched.failure.message);
    if (text === undefined) {
      return latched.success
        ? { kind: "MissingAfterConfigured" as const, path: policyPath }
        : { kind: "Unconfigured" as const };
    }
    // Compared by content: an edit can keep the file's size and time.
    if (cached?.text === text) return cached.policy;
    const policy = yield* load(text);
    cached = { text, policy };
    return policy;
  }, lock.withPermits(1));

  // Checked before the lock: a caller holding the writer would deadlock with a read waiting for it.
  const read = Effect.serviceOption(sql.transactionService).pipe(
    Effect.flatMap((outer) =>
      Option.isSome(outer)
        ? fileSystem.exists(policyPath).pipe(
            Effect.map((exists) => {
              pendingObservedFile ||= exists;
            }),
            Effect.ignore,
            Effect.as(refused("Unconfirmed", "inside a transaction")),
          )
        : readState(),
    ),
    Effect.tap(warnOnce),
  );
  // Latches a file that is already there before anything asks for it.
  yield* read;
  return { read };
});

const LATCH_MIGRATION = 13;

/** The latch as another process may read it. Fails on a database this build cannot run, and never migrates it. */
export const readDispatchPolicyLatch = Effect.fn("DispatchPolicy.readLatch")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* checkMigrations();
  const tables =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'jeongu_dispatch_policy_state'`;
  if (tables.length === 0 && (yield* checkJeonGuMigrations()).latest < LATCH_MIGRATION) {
    return false;
  }
  // Fails when a migrated database has lost the table, as it does for the server.
  const rows = yield* sql`SELECT id FROM jeongu_dispatch_policy_state WHERE id = 1`;
  return rows.length > 0;
});

/** What the reader would report, for another process to show: it never latches or creates anything. */
export const inspectDispatchPolicy = Effect.fn("DispatchPolicy.inspect")(function* (paths: {
  readonly stateDir: string;
  readonly dbPath: string;
}): Effect.fn.Return<DispatchPolicyState, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = (yield* Path.Path).join(paths.stateDir, DISPATCH_POLICY_FILE);
  const file = yield* fileSystem.readFileString(path).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.result,
  );
  if (Result.isFailure(file)) return { kind: "Invalid", path, reason: file.failure.message };
  const latch = yield* Effect.gen(function* () {
    if (!(yield* fileSystem.exists(paths.dbPath))) return false;
    return yield* readDispatchPolicyLatch().pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: paths.dbPath, readonly: true })),
    );
  }).pipe(Effect.result);
  if (Result.isFailure(latch)) return { kind: "Unconfirmed", path, reason: latch.failure.message };
  if (file.success === undefined) {
    return latch.success ? { kind: "MissingAfterConfigured", path } : { kind: "Unconfigured" };
  }
  const decoded = decodePolicyJson(file.success);
  return Result.isFailure(decoded)
    ? { kind: "Invalid", path, reason: decoded.failure.message }
    : { kind: "Loaded", policy: toPolicy(decoded.success) };
});

export const layerFromPath = (path: string) => Layer.effect(DispatchPolicyReader, makeReader(path));

export const layer = Layer.effect(
  DispatchPolicyReader,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeReader(path.join(stateDir, DISPATCH_POLICY_FILE));
  }),
);

const quoted = (values: ReadonlyArray<string>, separator: string) =>
  values.map((value) => `"${value}"`).join(separator);

export const policyRow = (
  policy: DispatchPolicy | undefined,
  driver: string,
  canonicalModel: string,
) => {
  const row = policy?.models.get(canonicalModel);
  return row?.providerDriver === driver ? row : undefined;
};

export { findCatalogModel };

/**
 * The canonical slug `model` resolves to in `catalog`, and the policy row that holds it there.
 * Acceptance and run start both match rows through this, with the run's workspace models.
 */
export const policyModel = (
  policy: DispatchPolicy | undefined,
  catalog: { readonly driver: string; readonly models: ReadonlyArray<CatalogModel> },
  model: string,
) => {
  const canonicalModel = findCatalogModel(catalog.models, model)?.slug ?? model;
  return { canonicalModel, row: policyRow(policy, catalog.driver, canonicalModel) };
};

const selectedEffort = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  id: string | undefined,
) => {
  const option = id === undefined ? undefined : options?.find((candidate) => candidate.id === id);
  return option && { id: option.id, value: String(option.value) };
};

// ACP applies options in sequence, so a later duplicate must not undo a locked effort.
const matchesLock = (options: ModelSelection["options"], id: string, value: string) =>
  options?.every((option) => option.id !== id || option.value === value);

export const unnamedSwitchRefusal = (
  policy: DispatchPolicy | undefined,
  instanceId: string,
  modelChoices: ReadonlyArray<string>,
): string | undefined =>
  policy?.crossProviderOmittedModel === "refuse"
    ? `Name target.model when delegating to ${instanceId}. Choices: ${modelChoices.join(", ")}.`
    : undefined;

export const checkTurnStartModelPolicy = (input: {
  readonly policy: DispatchPolicy | undefined;
  readonly driver: string;
  readonly models?: ReadonlyArray<CatalogModel> | undefined;
  readonly model?: string | undefined;
  readonly canonicalModel: string;
  readonly remoteModelResolved?: boolean;
  readonly isNonDirectRun: boolean;
}): string | undefined => {
  const { policy, driver, canonicalModel, model = canonicalModel, models = [] } = input;
  const prohibited = policy?.prohibitedModels;
  const manual = input.isNonDirectRun ? policy?.manualOnlyModels : undefined;
  if (!prohibited?.size && !manual?.size) return undefined;

  // Broaden restriction matching only. Effort locks still use the exact policyModel row.
  const candidates = new Set([model, canonicalModel]);
  if (driver === "claudeAgent") {
    const bundled = BUNDLED_MODEL_MANIFEST.providers?.claudeAgent?.models ?? [];
    for (const seed of [model, canonicalModel]) {
      const wire = stripClaudeContextWindowSuffix(seed);
      const slug = stripClaudeBackendDecoration(wire);
      candidates
        .add(wire)
        .add(slug)
        .add(slug.replace(/-\d{8}$/, ""));
    }
    for (const id of candidates) {
      // A peer's catalog owns its ids. Still check the id itself and any wire decorations.
      if (input.remoteModelResolved && (id === model || id === canonicalModel)) continue;
      candidates.add(findCatalogModel(models, id)?.slug ?? id);
      candidates.add(findCatalogModel(bundled, id)?.slug ?? id);
    }
  }
  const ids = Array.from(candidates, (id) => id.toLowerCase());
  const matches = (entry: string) => {
    const key = entry.toLowerCase();
    return ids.some((id) => id === key || (driver === "antigravity" && id.startsWith(`${key}-`)));
  };
  const blocked = prohibited && [...prohibited].find(matches);
  if (blocked) return `${blocked} is prohibited by the dispatch policy and cannot run.`;
  const restricted = manual && [...manual].find(matches);
  if (restricted)
    return `${restricted} is manual-only under the dispatch policy and cannot run on delegated, scheduled, or workflow runs.`;
  if (driver === "antigravity" && canonicalModel.toLowerCase() === ANTIGRAVITY_DEFAULT_MODEL) {
    return `${ANTIGRAVITY_DEFAULT_MODEL} cannot be verified against the dispatch policy; select an explicit Antigravity model.`;
  }
  return undefined;
};

type DispatchOutcome =
  | {
      readonly kind: "accept";
      readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
      readonly dispatch: OrchestrationV2DispatchDecision;
      readonly warning?: string;
    }
  | { readonly kind: "refuse"; readonly message: string };

/**
 * Applies the policy row for a `delegate_task` or `t3_thread_launch` target to its final options:
 * fills an omitted effort, or refuses one the row does not allow. Never rewrites an effort the
 * call carries.
 */
export const decideDispatch = (input: {
  readonly policy: DispatchPolicy | undefined;
  readonly surface?: "delegate_task" | "t3_thread_launch";
  readonly driver: string;
  readonly instanceId: string;
  readonly model: string;
  readonly canonicalModel: string;
  readonly remoteModelResolved?: boolean;
  readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly explicitOptionIds: ReadonlySet<string>;
  readonly genuineInheritance: boolean;
  readonly reasoningOptionId: string | undefined;
  readonly canFill: (id: string, value: string) => boolean;
}): DispatchOutcome => {
  const { options, model, canonicalModel, instanceId } = input;
  const surface = input.surface ?? "delegate_task";
  const refusal = checkTurnStartModelPolicy({ ...input, isNonDirectRun: true });
  if (refusal !== undefined) return { kind: "refuse", message: refusal };
  const row = policyRow(input.policy, input.driver, canonicalModel);
  const effortId =
    row?.effortOption ??
    input.reasoningOptionId ??
    options?.find((option) => (EFFORT_OPTION_IDS as ReadonlyArray<string>).includes(option.id))?.id;
  const effort = selectedEffort(options, effortId);
  const accept = (
    acceptedOptions: ReadonlyArray<ProviderOptionSelection> | undefined,
    acceptedEffort: { readonly id: string; readonly value: string } | undefined,
    effortSource: OrchestrationV2DispatchDecision["effortSource"],
    warning?: string,
  ): DispatchOutcome => ({
    kind: "accept",
    options: acceptedOptions,
    dispatch: { model, effort: acceptedEffort ?? null, effortSource },
    ...(warning === undefined ? {} : { warning }),
  });
  const carried = () =>
    effort === undefined
      ? accept(options, undefined, "provider-default")
      : accept(options, effort, input.explicitOptionIds.has(effort.id) ? "explicit" : "inherited");

  if (!row) return carried();
  const option = row.effortOption;
  const fill = (value: string) => {
    const filled = { id: option, value };
    return accept([...(options ?? []), filled], filled, "policy-default");
  };

  if (row.lockedEffort !== undefined) {
    const lock = row.lockedEffort;
    if (effort !== undefined) {
      return matchesLock(options, option, lock)
        ? carried()
        : {
            kind: "refuse",
            message:
              surface === "t3_thread_launch"
                ? `${canonicalModel} runs only at ${option} "${lock}". Pass modelSelection.options with { id: "${option}", value: "${lock}" }.`
                : `${canonicalModel} runs only at ${option} "${lock}". Pass target.options.${option}: "${lock}".`,
          };
    }
    return input.canFill(option, lock)
      ? fill(lock)
      : {
          kind: "refuse",
          message: `${canonicalModel} cannot run at ${option} "${lock}" on ${instanceId}; its model list does not offer it.`,
        };
  }

  if (row.requireExplicitEffort) {
    const explicit = effort !== undefined && input.explicitOptionIds.has(effort.id);
    if (effort === undefined || (!explicit && !input.genuineInheritance)) {
      return {
        kind: "refuse",
        message:
          surface === "t3_thread_launch"
            ? `${canonicalModel} needs an explicit ${option} in modelSelection.options: one of ${quoted(row.allowedEfforts, ", ")}.`
            : `${canonicalModel} needs an explicit target.options.${option}: one of ${quoted(row.allowedEfforts, ", ")}.`,
      };
    }
    if (explicit && !row.allowedEfforts.includes(effort.value)) {
      return {
        kind: "refuse",
        message: `${canonicalModel} runs at ${option} ${quoted(row.allowedEfforts, " or ")}, not "${effort.value}". Pass one of them.`,
      };
    }
    return carried();
  }

  if (effort === undefined && row.defaultEffort !== null) {
    if (input.canFill(option, row.defaultEffort)) return fill(row.defaultEffort);
    return accept(
      options,
      undefined,
      "provider-default",
      `${canonicalModel} on ${instanceId} does not offer ${option} "${row.defaultEffort}"; it runs at the provider's default effort.`,
    );
  }
  return carried();
};

export type ReconcileRemoteDispatchOutcome =
  | { readonly kind: "ok"; readonly dispatch: OrchestrationV2DispatchDecision }
  | { readonly kind: "mismatch"; readonly message: string };

/**
 * Reconciles the receiver's launched selection against the sender's pre-launch dispatch decision so
 * linked receipts remain truthful when sender and receiver policies differ.
 */
export const reconcileRemoteDispatch = (input: {
  readonly policy: DispatchPolicy | undefined;
  readonly driver: string | undefined;
  readonly canonicalModel: string;
  readonly dispatch: OrchestrationV2DispatchDecision;
  readonly launchedModel: string;
  readonly remoteModelResolved?: boolean;
  readonly launchedOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly reasoningOptionId?: string | undefined;
}): ReconcileRemoteDispatchOutcome => {
  const refusal = checkTurnStartModelPolicy({
    policy: input.policy,
    driver: input.driver ?? "remote",
    model: input.launchedModel,
    canonicalModel:
      input.launchedModel === input.dispatch.model ? input.canonicalModel : input.launchedModel,
    remoteModelResolved: input.remoteModelResolved === true,
    isNonDirectRun: true,
  });
  if (refusal !== undefined) return { kind: "mismatch", message: refusal };
  const row =
    input.driver === undefined
      ? undefined
      : policyRow(input.policy, input.driver, input.canonicalModel);
  const effortId =
    row?.effortOption ??
    input.dispatch.effort?.id ??
    input.reasoningOptionId ??
    input.launchedOptions?.find((option) =>
      (EFFORT_OPTION_IDS as ReadonlyArray<string>).includes(option.id),
    )?.id;
  const launchedEffort = selectedEffort(input.launchedOptions, effortId);
  const senderPermits = (value: string) =>
    row === undefined
      ? true
      : row.lockedEffort !== undefined
        ? value === row.lockedEffort
        : row.allowedEfforts.includes(value);

  if (
    (input.dispatch.effort === null && launchedEffort === undefined) ||
    (input.dispatch.effort !== null &&
      launchedEffort !== undefined &&
      launchedEffort.id === input.dispatch.effort.id &&
      launchedEffort.value === input.dispatch.effort.value)
  ) {
    return { kind: "ok", dispatch: input.dispatch };
  }

  // When the sender had no policy (skipping capability discovery) and sent legacy Claude
  // `effort: "ultracode"`, the receiver normalizes it via `withLegacyUltracodeEffort` to
  // `effort: "xhigh"` plus `ultracode: true`; preserve explicit provenance if sender permits xhigh.
  if (
    input.dispatch.effortSource === "explicit" &&
    input.dispatch.effort?.id === "effort" &&
    input.dispatch.effort.value === "ultracode" &&
    launchedEffort?.id === "effort" &&
    launchedEffort.value === "xhigh" &&
    input.launchedOptions?.some((option) => option.id === "ultracode" && option.value === true) ===
      true &&
    senderPermits("xhigh")
  ) {
    return {
      kind: "ok",
      dispatch: {
        model: input.dispatch.model,
        effort: { id: "effort", value: "xhigh" },
        effortSource: "explicit",
      },
    };
  }

  if (
    input.dispatch.effort === null &&
    input.dispatch.effortSource === "provider-default" &&
    launchedEffort !== undefined &&
    senderPermits(launchedEffort.value)
  ) {
    return {
      kind: "ok",
      dispatch: {
        model: input.dispatch.model,
        effort: launchedEffort,
        effortSource: "policy-default",
      },
    };
  }

  const expected =
    input.dispatch.effort === null
      ? "provider default effort"
      : `${input.dispatch.effort.id} "${input.dispatch.effort.value}"`;
  const actual =
    launchedEffort === undefined ? "no effort" : `${launchedEffort.id} "${launchedEffort.value}"`;
  return {
    kind: "mismatch",
    message: `Remote launch of ${input.canonicalModel} returned ${actual}, which cannot be reconciled with ${expected}.`,
  };
};

const optionKey = (option: ProviderOptionSelection) => JSON.stringify([option.id, option.value]);

const sameSelection = (left: ModelSelection, right: ModelSelection) => {
  if (left.instanceId !== right.instanceId || left.model !== right.model) return false;
  const leftKeys = new Set((left.options ?? []).map(optionKey));
  const rightKeys = new Set((right.options ?? []).map(optionKey));
  return leftKeys.size === rightKeys.size && [...leftKeys].every((key) => rightKeys.has(key));
};

/**
 * Whether the task's accepted record can change `checkDelegatedRun`'s verdict: only an effort
 * outside `allowedEfforts` on a row that requires an explicit one can be exempt as inherited.
 */
export const delegatedRunNeedsAcceptedTask = (
  row: DispatchPolicyModel | undefined,
  selection: ModelSelection,
): boolean => {
  if (row?.requireExplicitEffort !== true) return false;
  const effort = selectedEffort(selection.options, row.effortOption);
  return effort !== undefined && !row.allowedEfforts.includes(effort.value);
};

/**
 * Why an agent run of a delegated child may not start on `selection`. Only an Astra effort
 * inherited at acceptance, on the selection the task was accepted with, is exempt; nothing is filled.
 */
export const checkDelegatedRun = (input: {
  readonly policy: DispatchPolicy | undefined;
  readonly driver: string;
  readonly canonicalModel: string;
  readonly selection: ModelSelection;
  readonly accepted:
    | {
        readonly selection: ModelSelection;
        readonly effortSource: OrchestrationV2DispatchDecision["effortSource"];
      }
    | undefined;
}): string | undefined => {
  const { canonicalModel, selection, accepted } = input;
  const row = policyRow(input.policy, input.driver, canonicalModel);
  if (!row) return undefined;
  const option = row.effortOption;
  const effort = selectedEffort(selection.options, option);
  if (row.lockedEffort !== undefined) {
    return effort !== undefined && matchesLock(selection.options, option, row.lockedEffort)
      ? undefined
      : `${canonicalModel} runs only at ${option} "${row.lockedEffort}". Set ${option} to "${row.lockedEffort}" on this thread before it runs.`;
  }
  if (!row.requireExplicitEffort) return undefined;
  if (effort === undefined) {
    return `${canonicalModel} needs an explicit ${option}: one of ${quoted(row.allowedEfforts, ", ")}. Set one on this thread before it runs.`;
  }
  if (!delegatedRunNeedsAcceptedTask(row, selection)) return undefined;
  if (accepted?.effortSource === "inherited" && sameSelection(selection, accepted.selection)) {
    return undefined;
  }
  return `${canonicalModel} runs at ${option} ${quoted(row.allowedEfforts, " or ")}, not "${effort.value}". Set one of them on this thread before it runs.`;
};

/** A child T3 created for `delegate_task`, here or from a linked environment. */
export const isAppOwnedDelegatedChild = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "creationSource" | "delegatedFrom">,
): boolean =>
  (thread.lineage.relationshipToParent === "subagent" &&
    thread.creationSource === "mcp" &&
    thread.lineage.workflowStep !== true) ||
  // MCP-launched threads store `delegatedFrom: null` at runtime.
  thread.delegatedFrom != null;

/** A thread created for a workflow agent step. */
export const isWorkflowAgentThread = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "workflowRun">,
): boolean => thread.workflowRun != null || thread.lineage.workflowStep === true;
