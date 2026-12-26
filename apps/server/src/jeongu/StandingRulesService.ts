import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as DispatchPolicy from "../orchestration-v2/DispatchPolicy.ts";
import * as StandingRules from "./standingRules.ts";

const RulesFileList = Schema.fromJsonString(
  Schema.Array(Schema.Unknown).check(Schema.isMinLength(1)),
);
const decodeRulesFileList = Schema.decodeEffect(RulesFileList);
const RULES_FILE_NAMES: ReadonlyArray<string> = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];

interface RulesFile {
  readonly path: string;
  /** `refused` when the file's own text cannot take the rules, such as a torn marker pair. */
  readonly status: "in-step" | "drifted" | "refused";
  readonly reason?: string;
}

type StandingRulesReport =
  | { readonly status: "unconfigured" }
  | { readonly status: "inspected"; readonly files: ReadonlyArray<RulesFile> };

export class StandingRulesService extends Context.Service<
  StandingRulesService,
  {
    /**
     * Whether each file in `standing-rules-files.json` holds the current rules. Writes nothing, and
     * fails, naming the entry, when any entry is not a plain rules file of its own.
     */
    readonly inspect: () => Effect.Effect<
      StandingRulesReport,
      StandingRules.StandingRulesError | PlatformError.PlatformError
    >;
  }
>()("t3/jeongu/StandingRulesService") {}

const refuse = (reason: string) => new StandingRules.StandingRulesError({ reason });

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const reader = yield* DispatchPolicy.DispatchPolicyReader;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const windows = (yield* HostProcess.Platform) === "win32";
  const pathKey = (file: string) => (windows ? file.toLowerCase() : file);
  const listPath = path.join(stateDir, "standing-rules-files.json");

  /** The exact text, BOM included. Bytes that a rewrite could not reproduce are refused. */
  const readText = Effect.fn("StandingRulesService.readText")(function* (file: string) {
    const bytes = yield* fs.readFile(file);
    return yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      catch: () => refuse(`${file} is not valid UTF-8.`),
    });
  });

  /** The file `entry` names, when it is spelled as the disk spells it and is nothing but a file. */
  const resolveEntry = Effect.fn("StandingRulesService.resolveEntry")(function* (entry: string) {
    const reject = (reason: string) => refuse(`${listPath}: "${entry}" ${reason}`);
    const name = path.basename(entry);
    if (!RULES_FILE_NAMES.includes(name)) {
      return yield* reject(`must name one of ${RULES_FILE_NAMES.join(", ")}.`);
    }
    // Checked before the disk is touched, so a network or device path is never opened.
    if (!(windows ? /^[a-z]:[\\/]/i.test(entry) : path.isAbsolute(entry))) {
      return yield* reject("must be a full path on a local drive.");
    }
    // `realPath` folds `..` before it follows links, which would hide the link before it.
    if (entry.split(/[\\/]/).includes("..")) return yield* reject('must not contain "..".');
    const folder = yield* fs
      .realPath(path.dirname(entry))
      .pipe(
        Effect.mapError(() => reject("is in a folder that does not exist or cannot be opened.")),
      );
    const file = path.join(folder, name);
    if (pathKey(file) !== pathKey(path.normalize(entry))) {
      return yield* reject(`goes through a link or a second name for ${file}.`);
    }
    const parent = yield* fs
      .lstat(folder)
      .pipe(Effect.mapError(() => reject("is in a folder that cannot be read.")));
    if (parent.type !== "Directory") return yield* reject("is not inside a folder.");
    // `lstat` still sees a dangling link, which every following read reports as a missing file.
    const target = yield* fs.lstat(file).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.mapError(() => reject("cannot be read.")),
    );
    if (target && !(target.type === "File" && Option.getOrElse(target.nlink, () => 1n) <= 1n)) {
      return yield* reject("is a link, or is not a regular file.");
    }
    return file;
  });

  const resolveList = Effect.fn("StandingRulesService.resolveList")(function* (list: string) {
    const entries = yield* decodeRulesFileList(list).pipe(
      Effect.mapError(() => refuse(`${listPath} must be a JSON list of full file paths.`)),
    );
    const files = new Map<string, string>();
    for (const [index, entry] of entries.entries()) {
      if (typeof entry !== "string") {
        return yield* refuse(`${listPath}: entry ${index + 1}, counting from 1, is not text.`);
      }
      const file = yield* resolveEntry(entry);
      if (files.has(pathKey(file))) {
        return yield* refuse(`${listPath}: "${entry}" lists the same file twice.`);
      }
      files.set(pathKey(file), file);
    }
    return [...files.values()];
  });

  const renderBlock = Effect.fn("StandingRulesService.renderBlock")(function* (template: string) {
    const policy = yield* Effect.mapError(DispatchPolicy.resolveDispatchPolicy(reader), refuse);
    if (policy === undefined) return yield* refuse("The dispatch policy is not loaded.");
    const policyPath = path.join(stateDir, "orchestration-policy.json");
    return yield* Effect.fromResult(
      StandingRules.renderStandingRulesDocument(template, policy, policyPath),
    );
  });

  const compare = Effect.fn("StandingRulesService.compare")(function* (
    file: string,
    block: string,
  ) {
    const current = yield* readText(file).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
    );
    const merged = yield* Effect.fromResult(StandingRules.mergeStandingRulesBlock(current, block));
    return merged === current ? "in-step" : "drifted";
  });

  const inspect = Effect.fn("StandingRulesService.inspect")(function* () {
    const templatePath = path.join(stateDir, "standing-rules.md");
    if (!((yield* fs.exists(templatePath)) && (yield* fs.exists(listPath)))) {
      return { status: "unconfigured" } as const;
    }
    const targets = yield* resolveList(yield* readText(listPath));
    const block = yield* renderBlock(yield* readText(templatePath));
    const files = yield* Effect.forEach(targets, (file) =>
      Effect.match(compare(file, block), {
        onFailure: ({ message }) => ({ path: file, status: "refused", reason: message }) as const,
        onSuccess: (status) => ({ path: file, status }) as const,
      }),
    );
    return { status: "inspected", files } as const;
  });

  return StandingRulesService.of({ inspect });
});

export const layer = Layer.provide(Layer.effect(StandingRulesService, make), DispatchPolicy.layer);
