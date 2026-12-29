// oxlint-disable effecttsgo/node-builtin-import -- junctions and hard links in a temp folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { rawTieredPolicy } from "../../testkit/DispatchPolicyFixture.ts";
import * as ServerConfig from "../config.ts";
import { decodeDispatchPolicy } from "../orchestration-v2/DispatchPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as StandingRulesService from "./StandingRulesService.ts";
import { renderStandingRulesDocument } from "./standingRules.ts";

const TEMPLATE = "# Rules\n\n<!-- T3_POLICY_TIERS -->\n";

/** `folder/CLAUDE.md` files to list, in a temp folder spelled the way the disk spells it. */
const setup = Effect.gen(function* () {
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  const root = NodeFS.realpathSync.native(baseDir);
  const write = (file: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
    return file;
  };
  write(NodePath.join(stateDir, "orchestration-policy.json"), JSON.stringify(rawTieredPolicy()));
  const { inspect } = yield* StandingRulesService.StandingRulesService;
  return {
    at: (...names: ReadonlyArray<string>) => NodePath.join(root, ...names),
    write,
    writeRules: () => write(NodePath.join(stateDir, "standing-rules.md"), TEMPLATE),
    policyPath: NodePath.join(stateDir, "orchestration-policy.json"),
    inspect: (list?: string) => {
      if (list !== undefined) write(NodePath.join(stateDir, "standing-rules-files.json"), list);
      return Effect.match(inspect(), {
        onFailure: ({ message }) => message,
        onSuccess: (report) =>
          report.status === "unconfigured"
            ? report.status
            : report.files.map(({ status, path }) => `${status} ${path}`),
      });
    },
  };
});

const TestEnv = StandingRulesService.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest("/", { prefix: "standing-rules-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("reports each listed file, and nothing until the rules and the list exist", () =>
  Effect.gen(function* () {
    const { at, write, writeRules, policyPath, inspect } = yield* setup;
    const policy = decodeDispatchPolicy(rawTieredPolicy());
    assert.isDefined(policy);
    const block = Result.getOrThrow(renderStandingRulesDocument(TEMPLATE, policy, policyPath));
    const same = write(at("a", "CLAUDE.md"), `mine\r\n${block.replaceAll("\n", "\r\n")}`);
    const old = write(at("b", "AGENTS.md"), block.replace("# Rules", "# Old rules"));
    const missing = at("b", "GEMINI.md");
    const torn = write(at("c", "CLAUDE.md"), block.slice(0, -10));
    const list = JSON.stringify([same, old, missing, torn]);

    const rules = writeRules();
    NodeFS.writeFileSync(rules, `\uFEFF${TEMPLATE}`, "utf16le");
    assert.strictEqual(yield* inspect(), "unconfigured");
    assert.include(yield* inspect(list), "is not valid UTF-8");
    NodeFS.rmSync(rules);
    assert.strictEqual(yield* inspect(), "unconfigured");
    writeRules();
    assert.deepStrictEqual(yield* inspect(), [
      `in-step ${same}`,
      `drifted ${old}`,
      `drifted ${missing}`,
      `refused ${torn}`,
    ]);
  }).pipe(Effect.provide(TestEnv)),
);

type Fixture = Effect.Success<typeof setup>;

/** Each returns the entry to refuse. The list also holds the good file `ok/CLAUDE.md`. */
const badEntries: Record<string, (fixture: Fixture) => string> = {
  "a relative path": () => "ok/CLAUDE.md",
  "another file name": ({ at, write }) => write(at("ok", "settings.json"), "{}"),
  "a network path": () => "\\\\server\\share\\CLAUDE.md",
  "a device path": ({ at }) => `\\\\.\\${at("ok", "CLAUDE.md")}`,
  "a \\\\?\\ spelling of a listed file": ({ at }) => `\\\\?\\${at("ok", "CLAUDE.md")}`,
  // Lower case on Windows, which ignores case. Elsewhere the same text twice.
  "a second spelling of a listed file": ({ at }) =>
    at("ok", "CLAUDE.md").replace(/^[A-Z]:.*(?=CLAUDE)/, (folder) => folder.toLowerCase()),
  "a hard link to another file": ({ at, write }) => {
    NodeFS.linkSync(write(at("notes.md"), ""), at("CLAUDE.md"));
    return at("CLAUDE.md");
  },
  "a folder reached through a junction": ({ at, write }) => {
    write(at("real", "deep", "CLAUDE.md"), "");
    NodeFS.symlinkSync(at("real"), at("linked"), "junction");
    return at("linked", "deep", "CLAUDE.md");
  },
  "`..` after a junction": ({ at, write }) => {
    write(at("CLAUDE.md"), "");
    NodeFS.mkdirSync(at("real", "deep"), { recursive: true });
    NodeFS.symlinkSync(at("real", "deep"), at("linked"), "junction");
    return [at("linked"), "..", "CLAUDE.md"].join(NodePath.sep);
  },
  "a dangling link in the file's place": ({ at }) => {
    // A junction, because Windows needs extra rights for a file symlink.
    NodeFS.symlinkSync(at("gone"), at("CLAUDE.md"), "junction");
    return at("CLAUDE.md");
  },
  "a folder that does not exist": ({ at }) => at("gone", "CLAUDE.md"),
  "a file in the folder's place": ({ at, write }) => NodePath.join(write(at("x"), ""), "CLAUDE.md"),
  "a folder in the file's place": ({ at, write }) =>
    NodePath.dirname(write(at("AGENTS.md", "x"), "")),
};

it.effect.each(Object.entries(badEntries))("refuses the whole run over %s", ([, makeEntry]) =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    fixture.writeRules();
    const good = fixture.write(fixture.at("ok", "CLAUDE.md"), "");
    const bad = makeEntry(fixture);
    const refusal = yield* fixture.inspect(JSON.stringify([good, bad]));
    assert.isString(refusal);
    assert.include(refusal, `"${bad}"`);
  }).pipe(Effect.provide(TestEnv)),
);

it.effect("refuses a malformed or empty list, and names an entry that is not text", () =>
  Effect.gen(function* () {
    const { at, write, writeRules, inspect } = yield* setup;
    writeRules();
    for (const list of ["{", "[]", '{"files":[]}']) {
      assert.include(yield* inspect(list), "standing-rules-files.json", list);
    }
    const good = write(at("ok", "CLAUDE.md"), "");
    assert.include(yield* inspect(JSON.stringify([good, null])), "entry 2, counting from 1,");
  }).pipe(Effect.provide(TestEnv)),
);
