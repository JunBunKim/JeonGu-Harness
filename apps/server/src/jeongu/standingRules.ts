import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { DispatchPolicy, DispatchPolicyTier } from "../orchestration-v2/DispatchPolicy.ts";

const BEGIN_MARKER = "<!-- BEGIN T3 STANDING RULES -->";
const END_MARKER = "<!-- END T3 STANDING RULES -->";
const TIERS_PLACEHOLDER = "<!-- T3_POLICY_TIERS -->";

export class StandingRulesError extends Schema.TaggedError<StandingRulesError>()(
  "StandingRulesError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

const refuse = (reason: string) => Result.fail(new StandingRulesError({ reason }));

type Column = "Claude" | "Codex" | "Gemini";
const COLUMNS: ReadonlyArray<Column> = ["Claude", "Codex", "Gemini"];
const BINDING_ORDER: ReadonlyArray<Column> = ["Codex", "Claude", "Gemini"];
const DRIVER_COLUMNS: ReadonlyMap<string, Column> = new Map([
  ["claudeAgent", "Claude"],
  ["codex", "Codex"],
  ["antigravity", "Gemini"],
]);
const SLOT_COLUMNS: ReadonlyMap<string, Column> = new Map([
  ["claude", "Claude"],
  ["routineClaude", "Claude"],
  ["probeClaude", "Claude"],
  ["codex", "Codex"],
  ["gemini", "Gemini"],
]);

const isCellText = (text: string) => text.trim() !== "" && !/[|\r\n]/.test(text);

const tierDescription = ({ tier, description }: DispatchPolicyTier) =>
  typeof description === "string" && isCellText(description)
    ? Result.succeed(description)
    : refuse(`Tier ${tier} needs a non-empty, single-line description without "|".`);

/**
 * The routing bullet and tier table, byte for byte what `policy_sync.py` prints. It refuses a tier
 * whose primary model or efforts the policy's own `models` entries do not back.
 */
export const renderPolicyTierBlock = (policy: DispatchPolicy, policyPath: string) =>
  Result.gen(function* () {
    if (!policy.tiers?.size) return yield* refuse("The dispatch policy has no tiers.");
    const effortOptions = new Map<Column, string>();
    const rows: Array<string> = [];

    for (const tier of [...policy.tiers.values()].toSorted((a, b) => a.tier - b.tier)) {
      const description = yield* tierDescription(tier);
      if (!tier.models.size) return yield* refuse(`Tier ${tier.tier} lists no models.`);
      const cells = new Map<Column, Array<string>>();

      for (const [slot, route] of tier.models) {
        const where = `Tier ${tier.tier} slot "${slot}"`;
        const column = SLOT_COLUMNS.get(slot);
        const primary = policy.models.get(route.model);
        if (!column) return yield* refuse(`${where} is not a known slot.`);
        if (!primary) return yield* refuse(`${where}: ${route.model} has no models entry.`);
        if (![route.model, route.fallbackModel ?? route.model].every(isCellText)) {
          return yield* refuse(
            `${where}: a model name must be non-blank, on one line, without "|".`,
          );
        }
        if (route.fallbackModel === undefined && route.fallbackEffort !== undefined) {
          return yield* refuse(`${where} has a fallbackEffort without a fallbackModel.`);
        }
        // A fallback without its own models entry follows the primary's effort rules, but not its lock.
        const listed = policy.models.get(route.fallbackModel ?? "");
        if (listed?.lockedEffort !== undefined && listed.lockedEffort !== route.fallbackEffort) {
          return yield* refuse(
            `${where}: ${route.fallbackModel} runs only at ${listed.lockedEffort}.`,
          );
        }
        const fallback = listed ?? primary;

        for (const [row, effort] of [
          [primary, route.effort],
          [fallback, route.fallbackEffort],
        ] as const) {
          if (DRIVER_COLUMNS.get(row.providerDriver) !== column) {
            return yield* refuse(`${where} names a ${row.providerDriver} model.`);
          }
          if (effort !== undefined && !row.allowedEfforts.includes(effort)) {
            return yield* refuse(`${where}: effort ${effort} is not allowed.`);
          }
          if ((effortOptions.get(column) ?? row.effortOption) !== row.effortOption) {
            return yield* refuse(`${column} tier models disagree on effortOption.`);
          }
          effortOptions.set(column, row.effortOption);
        }

        const names = cells.get(column) ?? [];
        names.push(
          `\`${route.model}\` (\`${route.effort}\`${primary.lockedEffort ? " only" : ""})`,
        );
        if (route.fallbackModel !== undefined) {
          const effort = route.fallbackEffort === undefined ? "" : ` (\`${route.fallbackEffort}\`)`;
          names.push(`\`${route.fallbackModel}\`${effort}`);
        }
        cells.set(column, names);
      }
      // oxlint-disable-next-line t3code/no-em-dash-copy -- `policy_sync.py` prints this for an empty slot
      const columns = COLUMNS.map((column) => cells.get(column)?.join(" / ") ?? "—");
      rows.push(`  | Tier ${tier.tier} | ${description} | ${columns.join(" | ")} |`);
    }

    const bindings = BINDING_ORDER.flatMap((column) => {
      const option = effortOptions.get(column);
      return option === undefined ? [] : [`\`${option}\` for ${column}`];
    }).join(", ");
    return [
      `- Route delegated work by tier (\`${policyPath.replaceAll("\\", "/")}\` is authoritative for defaults and locks) and pass explicit \`model\` and the selected slot's effort (${bindings}) whenever changing provider or model on \`delegate_task\`, or omit the effort option when a selected fallback omits \`fallbackEffort\`:`,
      `  | Tier | Work | ${COLUMNS.join(" | ")} |`,
      "  |---|---|---|---|---|",
      ...rows,
    ].join("\n");
  });

/** Where `marker` sits, when it appears exactly once and fills its whole line. */
const soleLineIndex = (text: string, marker: string) => {
  const [before, after, ...more] = text.split(marker);
  return before !== undefined &&
    after !== undefined &&
    more.length === 0 &&
    (before === "" || before.endsWith("\n")) &&
    /^(?:\r?\n|$)/.test(after)
    ? before.length
    : undefined;
};

export const renderStandingRulesDocument = (
  template: string,
  policy: DispatchPolicy,
  policyPath: string,
) =>
  Result.gen(function* () {
    const text = template.replaceAll("\r\n", "\n");
    const at = soleLineIndex(text, TIERS_PLACEHOLDER);
    if (at === undefined) {
      return yield* refuse(`The template needs exactly one ${TIERS_PLACEHOLDER} on its own line.`);
    }
    const tiers = yield* renderPolicyTierBlock(policy, policyPath);
    const body = text.slice(0, at) + tiers + text.slice(at + TIERS_PLACEHOLDER.length);
    // Checked after substitution, because a tier description can carry a marker too.
    for (const marker of [BEGIN_MARKER, END_MARKER]) {
      if (body.includes(marker)) return yield* refuse(`The rules must not contain ${marker}.`);
    }
    return `${BEGIN_MARKER}\n${body}${body.endsWith("\n") ? "" : "\n"}${END_MARKER}\n`;
  });

/** Puts `renderedBlock` in place of the marked block, or at the end when there is none. */
export const mergeStandingRulesBlock = (
  original: string,
  renderedBlock: string,
): Result.Result<string, StandingRulesError> => {
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const block = renderedBlock.trimEnd().replaceAll(/\r?\n/g, newline);
  if (!original.includes(BEGIN_MARKER) && !original.includes(END_MARKER)) {
    const separator = original === "" || original.endsWith("\n") ? "" : newline;
    return Result.succeed(original + separator + block + newline);
  }
  const begin = soleLineIndex(original, BEGIN_MARKER);
  const end = soleLineIndex(original, END_MARKER);
  if (begin === undefined || end === undefined || end < begin) {
    return refuse("The standing-rules markers must be one BEGIN line followed by one END line.");
  }
  return Result.succeed(original.slice(0, begin) + block + original.slice(end + END_MARKER.length));
};
