// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 Setup Architect defers gt-react translations until post-release
import type { WorkflowScanWorkspaceForSetupResult } from "@t3tools/contracts/workflow";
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
  ["default", "Claude Sonnet 5.5", "Host-enforced read-only"],
  ["fast-gemini", "Gemini 4 Neon", "Detect-and-stop (after the fact)"],
] as const;
const FIELDS = [
  ["id", "ID", "copywriter"],
  ["name", "Display name", "Copywriter"],
  ["job", "One-line job", "Draft product copy"],
  ["roots", "Write roots (comma-separated)", "drafts, copy"],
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
    <section className="flex flex-col gap-4 rounded-xl border bg-card p-4">
      <div className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">Who should coordinate the team?</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {PRESETS.map(([id, name, enforcement]) => (
            <div key={id} className="rounded-lg border bg-muted/20 p-3 text-xs">
              <Button
                size="sm-pill"
                disabled={p.disabled}
                aria-pressed={p.preset === id}
                aria-describedby={`enforcement-${id}`}
                variant={p.preset === id ? "default" : "outline"}
                onClick={() => p.onPreset(id)}
              >
                {name}
              </Button>
              <p id={`enforcement-${id}`} className="mt-1.5 text-muted-foreground">
                {enforcement}
              </p>
            </div>
          ))}
        </div>
        {p.preset === "fast-gemini" && (
          <p role="alert" className="rounded-md bg-warning/10 p-2 text-xs text-warning-foreground">
            Gemini can write a file before cancellation takes effect.
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">
            What should each maker do, and where can approved work go?
          </h2>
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
          <div key={m.rowKey} className="rounded-lg border bg-muted/20 p-3">
            <div className="mb-2 flex min-h-6 items-center justify-between">
              <h3 className="text-xs font-semibold">Maker #{idx + 1}</h3>
              {p.makers.length > 1 && (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={p.disabled}
                  aria-label={`Remove maker ${idx + 1}`}
                  onClick={() => p.onRemoveMaker(idx)}
                >
                  <Trash2Icon className="size-3.5" />
                  Remove
                </Button>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {FIELDS.map(([field, label, placeholder]) => (
                <label key={field} className="grid gap-1 text-xs text-muted-foreground">
                  {label}
                  <Input
                    aria-label={`Maker ${idx + 1} ${label}`}
                    disabled={p.disabled}
                    placeholder={placeholder}
                    value={m[field]}
                    onChange={(e) => p.onUpdateMaker(idx, { [field]: e.target.value })}
                  />
                </label>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">How should drafts be checked?</h2>
        <div className="flex flex-wrap items-center gap-2">
          {checkers.map((chk) => {
            const selected = p.cliCmd === chk.command && sameArgs(p.cliArgs, chk.args);
            return (
              <Button
                key={`${chk.label}:${chk.command}:${chk.args.join("\0")}`}
                size="xs-multiline"
                disabled={p.disabled}
                aria-pressed={selected}
                variant={selected ? "default" : "outline"}
                onClick={() => p.onSelectCli(chk.command, chk.args)}
              >
                <span className="max-w-56 wrap-anywhere">{`CLI: ${chk.label}`}</span>
              </Button>
            );
          })}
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
        <div className="flex flex-wrap gap-2">
          {[false, true].map((critic) => (
            <Button
              key={String(critic)}
              size="sm-pill"
              disabled={p.disabled || !p.cliCmd}
              aria-pressed={Boolean(p.cliCmd) && p.blindCritic === critic}
              variant={p.cliCmd && p.blindCritic === critic ? "default" : "outline"}
              onClick={() => p.onBlindCritic(critic)}
            >
              {critic ? "Cross-family blind critic" : "CLI check only"}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {p.cliCmd
            ? "The optional read-only blind critic reviews drafts after the CLI check passes."
            : checkers.length
              ? "Select a CLI checker first to enable the read-only blind critic."
              : "No CLI checker detected. The read-only blind critic requires a CLI check."}
        </p>
      </div>
    </section>
  );
}
