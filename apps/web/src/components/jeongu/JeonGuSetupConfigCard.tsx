// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 Setup Architect defers gt-react translations until post-release
import type { WorkflowScanWorkspaceForSetupResult } from "@t3tools/contracts";
import type { SetupCoordinatorPreset, SetupTeamBlueprint } from "@t3tools/shared/teamBlueprint";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export type SetupMakerRow = {
  rowKey: string;
  id: string;
  name: string;
  job: string;
  roots: string;
};
const PRESETS = [
  ["default", "Claude Sonnet 5.5 (Host-enforced read-only)"],
  ["fast-gemini", "Gemini 4 Neon (Detect-and-stop)"],
] as const;
const FIELDS = [
  ["id", "id (e.g. copywriter)", "id"],
  ["name", "Display name", "name"],
  ["job", "One-line job", "job"],
] as const;
const sameArgs = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

export function JeonGuSetupConfigCard(p: {
  readonly preset: SetupCoordinatorPreset;
  readonly onPreset: (preset: SetupCoordinatorPreset) => void;
  readonly makers: ReadonlyArray<SetupMakerRow>;
  readonly onAddMaker: () => void;
  readonly onUpdateMaker: (idx: number, patch: Partial<SetupMakerRow>) => void;
  readonly onRemoveMaker: (idx: number) => void;
  readonly blindCritic: boolean;
  readonly onBlindCritic: (enabled: boolean) => void;
  readonly checkers: WorkflowScanWorkspaceForSetupResult["detectedCheckers"];
  readonly saved?: SetupTeamBlueprint | undefined;
  readonly cliCmd: string;
  readonly cliArgs: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onSelectCli: (cmd: string, args: ReadonlyArray<string>) => void;
}) {
  const checkers = [...p.checkers];
  const include = (command: string | undefined, args: readonly string[] = []) => {
    if (command && !checkers.some((c) => c.command === command && sameArgs(c.args, args))) {
      checkers.push({ command, args, label: [command, ...args].join(" ") });
    }
  };
  include(p.saved?.cliCheckCommand, p.saved?.cliCheckArgs);
  include(p.cliCmd, p.cliArgs);
  return (
    <section className="flex flex-col gap-3 rounded-lg border bg-card p-4">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        2. Three questions about your team
      </h2>
      <div className="flex flex-col gap-1.5">
        <div className="text-xs font-medium text-foreground">Who should coordinate the team?</div>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map(([id, lbl]) => (
            <Button
              key={id}
              size="xs"
              disabled={p.disabled}
              variant={p.preset === id ? "default" : "outline"}
              onClick={() => p.onPreset(id)}
            >
              {lbl}
            </Button>
          ))}
        </div>
        {p.preset === "fast-gemini" && (
          <p className="text-xs text-warning">
            Detect-and-stop (after the fact): a write can land before the cancel takes effect.
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-foreground">
            What should each maker do, and where can approved work go?
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={p.disabled || p.makers.length >= 6}
            onClick={p.onAddMaker}
          >
            <PlusIcon className="size-3" />
            Add maker
          </Button>
        </div>
        {p.makers.map((m, idx) => (
          <div key={m.rowKey} className="grid gap-2 rounded-md border p-2.5 sm:grid-cols-4">
            {FIELDS.map(([field, ph, lbl]) => (
              <Input
                key={field}
                aria-label={`Maker ${idx + 1} ${lbl}`}
                disabled={p.disabled}
                placeholder={ph}
                value={m[field]}
                onChange={(e) => p.onUpdateMaker(idx, { [field]: e.target.value })}
              />
            ))}
            <div className="flex items-center gap-1">
              <Input
                aria-label={`Maker ${idx + 1} writeRoots`}
                disabled={p.disabled}
                placeholder="writeRoots (comma-separated)"
                value={m.roots}
                onChange={(e) => p.onUpdateMaker(idx, { roots: e.target.value })}
              />
              {p.makers.length > 1 && (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={p.disabled}
                  aria-label="Remove maker"
                  onClick={() => p.onRemoveMaker(idx)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="text-xs font-medium text-foreground">How should drafts be checked?</div>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            disabled={p.disabled || !p.cliCmd}
            checked={p.blindCritic && Boolean(p.cliCmd)}
            onChange={(e) => p.onBlindCritic(e.target.checked)}
          />
          {p.cliCmd
            ? "Cross-family blind critic (read-only)"
            : "Cross-family blind critic (select a CLI checker first)"}
        </label>
        {checkers.map((chk) => (
          <Button
            key={`${chk.label}:${chk.command}:${chk.args.join("\0")}`}
            size="xs"
            disabled={p.disabled}
            variant={
              p.cliCmd === chk.command && sameArgs(p.cliArgs, chk.args) ? "secondary" : "outline"
            }
            onClick={() => p.onSelectCli(chk.command, chk.args)}
          >
            {`CLI: ${chk.label}`}
          </Button>
        ))}
        {p.cliCmd && (
          <Button
            size="xs"
            variant="ghost"
            disabled={p.disabled}
            onClick={() => p.onSelectCli("", [])}
          >
            Clear CLI check
          </Button>
        )}
      </div>
    </section>
  );
}
