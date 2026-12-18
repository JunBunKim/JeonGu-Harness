import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeURL from "node:url";

import { isEntrypoint } from "../entrypoint.ts";
import {
  inspectSettledSubagentToolOutputs,
  type SqliteRetentionInspectionResult,
} from "./sqliteRetention.ts";

export interface SqliteRetentionCliReport extends SqliteRetentionInspectionResult {
  readonly dryRun: true;
  readonly dbPath: string;
  readonly readOnlyUri: string;
}

export function toReadOnlySqliteUri(dbPath: string): string {
  const url = NodeURL.pathToFileURL(dbPath);
  url.searchParams.set("mode", "ro");
  return url.href;
}

export function parseSqliteRetentionCliArgs(argv: ReadonlyArray<string>): {
  readonly dbPath: string;
  readonly dryRun: true;
  readonly now?: DateTime.Utc | undefined;
} {
  let dbPath: string | undefined;
  let dryRun = false;
  let now: DateTime.Utc | undefined;
  const readValue = (flag: string, arg: string, nextIndex: () => number) => {
    const value = arg.includes("=") ? arg.slice(flag.length + 1) : argv[nextIndex()];
    if (!value) throw new Error(`Missing value for ${flag}.`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--db" || arg.startsWith("--db=")) {
      dbPath = readValue("--db", arg, () => ++i);
    } else if (arg === "--now" || arg.startsWith("--now=")) {
      const value = readValue("--now", arg, () => ++i);
      const parsed = DateTime.make(value);
      if (Option.isNone(parsed)) throw new Error(`Invalid ISO timestamp for --now: ${value}`);
      now = parsed.value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!dbPath) throw new Error("Usage: sqliteRetentionCli --db <path> --dry-run [--now <iso>]");
  if (!dryRun) {
    throw new Error("Refusing to run without --dry-run; this CLI inspector is strictly read-only.");
  }
  return { dbPath, dryRun: true, ...(now === undefined ? {} : { now }) };
}

export const inspectDatabaseReadOnly = Effect.fn("SqliteRetentionCli.inspectDatabaseReadOnly")(
  function* (input: { readonly dbPath: string; readonly now?: DateTime.Utc | undefined }) {
    const resolvedPath = (yield* Path.Path).resolve(input.dbPath);
    const readOnlyUri = toReadOnlySqliteUri(resolvedPath);
    const inspection = yield* inspectSettledSubagentToolOutputs({ now: input.now }).pipe(
      Effect.provide(
        NodeSqliteClient.layer({
          filename: readOnlyUri,
          readonly: true,
          readerWorker: false,
          writerWorker: false,
        }),
      ),
    );
    return {
      dryRun: true,
      dbPath: resolvedPath,
      readOnlyUri,
      ...inspection,
    } satisfies SqliteRetentionCliReport;
  },
);

export async function runSqliteRetentionCli(
  argv: ReadonlyArray<string>,
  io?: {
    readonly writeStdout?: (text: string) => void;
    readonly writeStderr?: (text: string) => void;
  },
): Promise<number> {
  const writeStdout = io?.writeStdout ?? ((text: string) => void process.stdout.write(text));
  const writeStderr = io?.writeStderr ?? ((text: string) => void process.stderr.write(text));
  try {
    const args = parseSqliteRetentionCliArgs(argv);
    const report = await Effect.runPromise(
      inspectDatabaseReadOnly({ dbPath: args.dbPath, now: args.now }).pipe(
        Effect.provide(NodePath.layer),
      ),
    );
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    writeStderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  void runSqliteRetentionCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
