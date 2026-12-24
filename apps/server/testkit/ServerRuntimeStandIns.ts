import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import { CloudManagedEndpointRuntime } from "../src/cloud/ManagedEndpointRuntime.ts";
import { DeviceService } from "../src/device/DeviceService.ts";
import * as McpSessionRegistryTestkit from "../src/mcp/McpSessionRegistry.testkit.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import { PreviewManager } from "../src/preview/Manager.ts";
import { ProjectCloneTracker } from "../src/project/ProjectCloneTracker.ts";
import { ProjectEnrichmentService } from "../src/project/ProjectEnrichmentService.ts";
import { RepositoryIdentityResolver } from "../src/project/RepositoryIdentityResolver.ts";
import { DocumentText } from "../src/provider/DocumentText.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import { AnalyticsService } from "../src/telemetry/AnalyticsService.ts";
import { TerminalManager } from "../src/terminal/Manager.ts";
import { UsageLimitSources } from "../src/usage/UsageLimitSources.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import { VcsStatusBroadcaster } from "../src/vcs/VcsStatusBroadcaster.ts";
import { WorkspaceEntries } from "../src/workspace/WorkspaceEntries.ts";
import { WorkspacePaths } from "../src/workspace/WorkspacePaths.ts";

const unusedTextGeneration = (name: string) => () =>
  Effect.die(`${name} is unused by these provider stand-ins.`);

/** A ready instance that reports `provider` and runs turns on `orchestrationAdapter`. */
export const makeProviderInstance = (
  provider: ServerProvider,
  orchestrationAdapter: ProviderAdapter.ProviderAdapter["Service"],
): ProviderInstance => ({
  instanceId: provider.instanceId,
  driverKind: provider.driver,
  continuationIdentity: {
    driverKind: provider.driver,
    continuationKey: `${provider.driver}:${provider.instanceId}`,
  },
  displayName: provider.instanceId,
  enabled: true,
  snapshot: {
    resolveMaintenance: () =>
      Effect.succeed({ provider: provider.driver, packageName: null, update: null }),
    getSnapshot: Effect.succeed(provider),
    refresh: Effect.succeed(provider),
    streamChanges: Stream.empty,
    applyUsageLimits: () => Effect.void,
  },
  orchestrationAdapter,
  textGeneration: {
    generateTranscriptionPostProcessing: unusedTextGeneration(
      "generateTranscriptionPostProcessing",
    ),
    generateCommitMessage: unusedTextGeneration("generateCommitMessage"),
    generatePrContent: unusedTextGeneration("generatePrContent"),
    generateBranchName: unusedTextGeneration("generateBranchName"),
    generateThreadTitle: unusedTextGeneration("generateThreadTitle"),
    generateReviewGuide: unusedTextGeneration("generateReviewGuide"),
  },
});

/**
 * The services outside orchestration that `server.ts`'s `layerOrchestrationV2Runtime` declares,
 * for tests that run threads on stand-in providers. Workers that watch them see nothing change.
 */
export const layerRuntimeStandIns = Layer.mergeAll(
  Layer.mock(AnalyticsService)({
    status: Effect.succeed({ effectiveTier: "off", configuredTier: "off" }),
    record: () => Effect.succeed(false),
    flush: Effect.void,
  }),
  Layer.mock(CloudManagedEndpointRuntime)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  FeatureFlags.layerTest(),
  ManagedPolicy.layerTest(),
  McpSessionRegistryTestkit.layer,
  Layer.mock(PreviewManager)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectEnrichmentService)({}),
  ProviderInstallationGate.layer,
  Layer.mock(RepositoryIdentityResolver)({ resolve: () => Effect.succeed(null) }),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(TerminalManager)({}),
  Layer.mock(UsageLimitSources)({}),
  Layer.mock(VcsStatusBroadcaster)({ streamBranchChanges: Stream.never }),
  Layer.mock(WorkspaceEntries)({}),
  Layer.mock(WorkspacePaths)({
    normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
  }),
  VcsProcess.layer,
);

/** A registry of fixed `instances` that never change. */
export const layerProviderInstanceRegistry = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: (instanceId) =>
          Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
        listInstances: Effect.succeed(instances),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: PubSub.subscribe(changes),
      });
    }),
  );
