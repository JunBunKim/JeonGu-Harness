import { assert, it } from "@effect/vitest";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as CodexClient from "effect-codex-app-server/client";

import { parseCodexSkillsListResponse } from "./CodexProvider.ts";

import {
  codexSkillPlugin,
  parseCodexPluginListResponse,
  readCodexInstalledPlugins,
  readCodexWorkspaceCatalog,
  withWorkspaceCatalog,
} from "./codexPluginCatalog.ts";

const codexPluginSummary = (input: {
  readonly id: string;
  readonly name: string;
  readonly installed: boolean;
  readonly enabled: boolean;
}) => ({
  ...input,
  authPolicy: "ON_USE" as const,
  installPolicy: "AVAILABLE" as const,
  source: { type: "local" as const, path: `/plugins/${input.name}` },
});

class FakeCodexError extends Schema.TaggedError<FakeCodexError>()("FakeCodexError", {
  message: Schema.String,
}) {}

/** A Codex app-server client that answers `skills/list` and `plugin/list` from fixtures. */
function fakeClient(options: { readonly pluginList: "answer" | "fail" }) {
  const requests: Array<{ method: string; params: unknown }> = [];
  const client = {
    request: (method: string, params: unknown) =>
      Effect.suspend((): Effect.Effect<unknown, FakeCodexError> => {
        requests.push({ method, params });
        if (method === "plugin/list") {
          return options.pluginList === "fail"
            ? Effect.fail(new FakeCodexError({ message: "Method not found" }))
            : Effect.succeed({
                marketplaces: [
                  {
                    name: "local",
                    plugins: [
                      codexPluginSummary({
                        id: "tool@local",
                        name: "tool",
                        installed: true,
                        enabled: true,
                      }),
                    ],
                  },
                ],
              });
        }
        return Effect.succeed({
          data: [
            {
              cwd: "/repo",
              errors: [],
              skills: [
                {
                  name: "review",
                  description: "",
                  path: "/repo/review/SKILL.md",
                  enabled: true,
                  scope: "repo",
                },
              ],
            },
          ],
        });
      }),
  } as unknown as CodexClient.CodexAppServerClient["Service"];
  return { client, requests };
}

it("names a skill's plugin from its cache folder on Windows paths too", () => {
  assert.deepStrictEqual(
    codexSkillPlugin(
      " superpowers@openai-curated ",
      String.raw`C:\Users\t\.codex\plugins\cache\openai-curated\superpowers\1.2.0\skills\x\SKILL.md`,
    ),
    { id: "superpowers@openai-curated", name: "superpowers" },
  );
  // The id alone when the cache folder is a different plugin, and nothing without an id.
  assert.deepStrictEqual(
    codexSkillPlugin("a@m", "/home/t/.codex/plugins/cache/m/b/1.0.0/skills/x/SKILL.md"),
    { id: "a@m" },
  );
  assert.strictEqual(codexSkillPlugin(undefined, "/x/SKILL.md"), undefined);
  assert.strictEqual(codexSkillPlugin("", "/x/SKILL.md"), undefined);
});

it("keeps installed Codex plugins with or without skills, on or off, by id", () => {
  assert.deepStrictEqual(
    parseCodexPluginListResponse({
      marketplaces: [
        {
          name: "openai-curated",
          plugins: [
            codexPluginSummary({
              id: "superpowers@openai-curated",
              name: "superpowers",
              installed: true,
              enabled: true,
            }),
            // Listed in the marketplace but never installed.
            codexPluginSummary({
              id: "linear@openai-curated",
              name: "linear",
              installed: false,
              enabled: false,
            }),
          ],
        },
        {
          name: "team-market",
          plugins: [
            // Same registered name from another marketplace stays its own row.
            codexPluginSummary({
              id: "superpowers@team-market",
              name: "superpowers",
              installed: true,
              enabled: false,
            }),
            // A hook-only plugin has no skills to own, and is still listed.
            codexPluginSummary({
              id: "format-on-save@team-market",
              name: "format-on-save",
              installed: true,
              enabled: true,
            }),
          ],
        },
      ],
    }),
    [
      { id: "format-on-save@team-market", name: "format-on-save", enabled: true },
      { id: "superpowers@openai-curated", name: "superpowers", enabled: true },
      { id: "superpowers@team-market", name: "superpowers", enabled: false },
    ],
  );
});

it("narrows a Codex machine snapshot to a folder without keeping its home-only plugin list", () => {
  const machine: Pick<ServerProvider, "skills" | "plugins"> & { readonly version: string } = {
    version: "1.0.0",
    skills: [],
    plugins: [{ id: "home@local", enabled: true }],
  };
  assert.deepStrictEqual(withWorkspaceCatalog(machine, { skills: [] }), {
    version: "1.0.0",
    skills: [],
  });
  assert.deepStrictEqual(
    withWorkspaceCatalog(machine, { skills: [], plugins: [{ id: "repo@x", enabled: false }] }),
    { version: "1.0.0", skills: [], plugins: [{ id: "repo@x", enabled: false }] },
  );
});

it.effect("asks Codex for local marketplaces only, adding the folder when given", () =>
  Effect.gen(function* () {
    const { client, requests } = fakeClient({ pluginList: "answer" });
    assert.deepStrictEqual(yield* readCodexInstalledPlugins(client), [
      { id: "tool@local", name: "tool", enabled: true },
    ]);
    yield* readCodexInstalledPlugins(client, "/repo");
    assert.deepStrictEqual(
      requests.map((request) => request.params),
      [
        { marketplaceKinds: ["local"], forceRefetch: false },
        { marketplaceKinds: ["local"], forceRefetch: false, cwds: ["/repo"] },
      ],
    );
  }),
);

it.effect("reads a folder's skills and plugins, and leaves plugins out when Codex fails", () =>
  Effect.gen(function* () {
    const answering = fakeClient({ pluginList: "answer" });
    const catalog = yield* readCodexWorkspaceCatalog(
      answering.client,
      "/repo",
      true,
      parseCodexSkillsListResponse,
    );
    assert.deepStrictEqual(catalog, {
      skills: [{ name: "review", path: "/repo/review/SKILL.md", enabled: true, scope: "repo" }],
      plugins: [{ id: "tool@local", name: "tool", enabled: true }],
    });
    // A forced reload reaches skills/list; a normal read does not ask for one.
    assert.deepStrictEqual(
      answering.requests.find((request) => request.method === "skills/list")?.params,
      { cwds: ["/repo"], forceReload: true },
    );

    const failing = fakeClient({ pluginList: "fail" });
    const withoutPlugins = yield* readCodexWorkspaceCatalog(
      failing.client,
      "/repo",
      false,
      parseCodexSkillsListResponse,
    );
    assert.isFalse("plugins" in withoutPlugins);
    assert.deepStrictEqual(
      failing.requests.find((request) => request.method === "skills/list")?.params,
      { cwds: ["/repo"] },
    );
  }),
);
