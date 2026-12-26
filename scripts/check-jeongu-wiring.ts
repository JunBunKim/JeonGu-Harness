import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";
import ts from "typescript-legacy";

const VERIFICATION_HELPERS = [
  "sqliteRetention.ts:explainCompactionQueryPlan",
  "testDiffGuard.ts:analyzePostMergeOutcomes",
  "turn1TokenBudget.ts:FORBIDDEN_MINIMAL_DYNAMIC_MARKERS",
  "turn1TokenBudget.ts:TURN1_TOKEN_CEILINGS",
  "turn1TokenBudget.ts:measureUtf8Text",
  "turn1TokenBudget.ts:buildMinimalClaudeDynamicAppend",
  "turn1TokenBudget.ts:decodeDefaultClaudeSettings",
  "turn1TokenBudget.ts:measureTurn1PromptBudget",
  "turn1TokenBudget.ts:checkTurn1TokenCeilings",
];
const DEFERRED_OR_SIBLING_OWNED = [
  "settlementHolds.ts:resolveJeonGuSettlementDecision",
  "settlementHolds.ts:upsertSettlementHold",
  "settlementHolds.ts:releaseSettlementHold",
  "StandingRulesService.ts:layer",
  "botDraftCheck.ts:botDraftCheckLabel",
  "botDraftCheck.ts:computeDraftDigest",
  "botDraftCheck.ts:runBotDraftCheck",
  "botDraftDelivery.ts:BotDraftCandidate",
  "botDraftDelivery.ts:sealBotDraftCandidate",
  "botDraftDelivery.ts:applyVerifiedBotDraft",
  "botDraftDeliveryLog.ts:BotDraftDeliveryResult",
];

export function checkJeonGuWiring() {
  const root = "apps/server/src/jeongu/";
  const exclude =
    "node_modules,dist,build,.*/**,testkit,stories,benchmarks,tests,__tests__,*.test.*,*.spec.*,*.story.*,*.d.*"
      .split(",")
      .map((pattern) => "**/" + pattern);
  const files = new Set(
    ts.sys.readDirectory(".", ".ts,.mts,.cts,.js,.mjs,.cjs,.tsx,.jsx".split(","), exclude, [
      "apps",
      "packages",
    ]),
  );
  const options = {
    module: ts.ModuleKind.Preserve,
    types: [],
    noLib: true,
    noResolve: true,
    allowJs: true,
  };
  const host = ts.createCompilerHost(options);
  // Resolve the runtime module itself even when claudeSafetyFloor.d.mts is also present.
  host.fileExists = (path) => !path.endsWith(".d.mts") && ts.sys.fileExists(path);
  // Follow imports back to callers so the checker only binds the relevant part of the workspace.
  const callers = new Map<string, string[]>();
  for (const file of files) {
    const source = ts.sys.readFile(file);
    if (source === undefined) throw new Error("Cannot read " + file);
    for (const ref of ts.preProcessFile(source, true, true).importedFiles) {
      if (!ref.fileName.startsWith(".")) continue;
      const resolved = ts.resolveModuleName(ref.fileName, file, options, {
        fileExists: (f) => files.has(f),
        readFile: () => undefined,
      }).resolvedModule;
      if (!resolved) continue;
      const key = resolved.resolvedFileName;
      const list = callers.get(key) ?? [];
      list.push(file);
      callers.set(key, list);
    }
  }
  const targets = new Set([...files].filter((file) => file.startsWith(root)));
  for (const file of targets) for (const caller of callers.get(file) ?? []) targets.add(caller);
  const program = ts.createProgram([...targets], options, host);
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles();
  const allowed = new Set([...VERIFICATION_HELPERS, ...DEFERRED_OR_SIBLING_OWNED]);
  const errors: string[] = [];
  const uses = new Map<ts.Symbol, Set<string>>();
  for (const file of sources) {
    function visit(node: ts.Node): void {
      if (
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        (ts.isPartOfTypeNode(node) && !file.fileName.startsWith(root))
      )
        return;
      const inType = ts.isPartOfTypeNode(node);
      const localTypeQuery = inType && ts.isTypeQueryNode(node.parent);
      if (
        (ts.isIdentifier(node) && (!inType || localTypeQuery)) ||
        (!inType && ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent))
      ) {
        let symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent)
          : checker.getSymbolAtLocation(node);
        while (symbol) {
          if (
            symbol.declarations?.some(
              (d) => d.getSourceFile() === file && node.pos >= d.pos && node.end <= d.end,
            ) ||
            (localTypeQuery &&
              (Boolean(symbol.flags & ts.SymbolFlags.Alias) ||
                !symbol.declarations?.some((d) => d.getSourceFile() === file)))
          )
            break;
          const refs = uses.get(symbol) ?? new Set<string>();
          if (refs.has(file.fileName)) break;
          refs.add(file.fileName);
          uses.set(symbol, refs);
          symbol =
            symbol.flags & ts.SymbolFlags.Alias
              ? checker.getImmediateAliasedSymbol(symbol)
              : undefined;
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  for (const file of sources) {
    const path = file.fileName.slice(root.length);
    if (
      !file.fileName.startsWith(root) ||
      !/\.(?:ts|mjs|mts)$/.test(path) ||
      /(^|\/)workflow/i.test(path) ||
      path.endsWith("Cli.ts")
    )
      continue;
    const mod = checker.getSymbolAtLocation(file);
    if (!mod) continue;
    for (const symbol of checker.getExportsOfModule(mod)) {
      const decl = symbol.declarations?.[0];
      if (!decl || ts.isTypeOnlyExportDeclaration(decl)) continue;
      const alias = symbol.flags & ts.SymbolFlags.Alias;
      const value = alias ? checker.getAliasedSymbol(symbol) : symbol;
      if (!(value.flags & ts.SymbolFlags.Value)) continue;
      const key = path + ":" + symbol.name;
      const refs = uses.get(symbol) ?? new Set<string>();
      const local = alias && checker.getImmediateAliasedSymbol(symbol);
      const usedLocally = local && uses.get(local)?.has(file.fileName);
      if (allowed.delete(key)) {
        if ([...refs].some((f) => f !== file.fileName))
          errors.push(key + " stale allowlist: has a production caller");
      } else if (!refs.size && !usedLocally) {
        errors.push(key + " no production caller");
      }
    }
  }
  for (const key of allowed) errors.push(key + " stale allowlist: missing export");

  return errors;
}

if (import.meta.main) {
  const command = Command.make("check-jeongu-wiring", {}, () =>
    Effect.suspend(() => {
      const errors = checkJeonGuWiring();
      return errors.length ? Effect.fail(errors.join("\n")) : Effect.void;
    }),
  );
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
