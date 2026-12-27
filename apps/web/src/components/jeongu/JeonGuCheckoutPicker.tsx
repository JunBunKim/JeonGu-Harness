import {
  checkoutComputer,
  type ProjectLabel,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { cn } from "../../lib/utils";
import { useEnvironmentConnection } from "../../state/presentation";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { checkoutKey, type resolveSpecialistCheckout } from "./jeonguSpecialistView.logic";

type Checkout = { readonly environmentId: EnvironmentId; readonly workspaceRoot: string };

export function JeonGuCheckoutPicker<M extends Checkout>(p: {
  readonly label: ProjectLabel;
  readonly members: ReadonlyArray<M>;
  readonly checkout: ReturnType<typeof resolveSpecialistCheckout<M>>;
  readonly onCheckout: (member: M) => void;
}) {
  const gt = useGT();
  const { status, member, showPicker } = p.checkout;
  const phase = useEnvironmentConnection(member?.environmentId ?? null).connection?.phase;
  const computerOf = (m: M) =>
    checkoutComputer(p.label, m.environmentId, m.workspaceRoot, m.environmentId);
  const offline = member && phase && phase !== "connected" && phase !== "connecting" && (
    <p
      role="status"
      className={cn(
        "text-xs wrap-anywhere text-warning-foreground",
        !showPicker && "shrink-0 border-b px-4 py-1.5",
      )}
    >
      {gt`${{ computer: computerOf(member) }} is offline. What you see here was loaded earlier.`}
    </p>
  );
  if (!showPicker) return offline || null;
  const labelOf = (m: M) => `${computerOf(m)} · ${m.workspaceRoot}`;
  const empty = status === "choose" ? gt`Choose a computer` : gt`Disconnected checkout`;
  return (
    <div className="shrink-0 border-b bg-muted/15 px-4 py-1.5">
      {offline}
      <Select
        value={member ? checkoutKey(member) : null}
        onValueChange={(v) => {
          const next = p.members.find((m) => checkoutKey(m) === v);
          if (next) p.onCheckout(next);
        }}
      >
        <SelectTrigger
          size="sm"
          className="w-auto max-w-full min-w-0"
          aria-label={gt({ context: "git checkout selector for a project" })`Checkout`}
        >
          <SelectValue>
            <span className="block whitespace-normal wrap-anywhere">
              {member ? labelOf(member) : empty}
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {p.members.map((m) => (
            <SelectItem key={checkoutKey(m)} value={checkoutKey(m)}>
              <span className="block max-w-[80vw] wrap-anywhere">{labelOf(m)}</span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
