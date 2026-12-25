// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned Bot UX V1 checkout picker defers gt-react translations until post-release
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEnvironments } from "../../state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { checkoutKey, type resolveSpecialistCheckout } from "./jeonguSpecialistView.logic";

type Checkout = { readonly environmentId: EnvironmentId; readonly workspaceRoot: string };

export function JeonGuCheckoutPicker<M extends Checkout>(p: {
  readonly members: ReadonlyArray<M>;
  readonly checkout: ReturnType<typeof resolveSpecialistCheckout<M>>;
  readonly onCheckout: (member: M) => void;
}) {
  const { presentationById } = useEnvironments();
  const { status, member, showPicker } = p.checkout;
  if (!showPicker) return null;
  const labelOf = (m: M) =>
    `${presentationById.get(m.environmentId)?.entry.target.label ?? m.environmentId} · ${m.workspaceRoot}`;
  const empty = status === "choose" ? "Choose a computer" : "Disconnected checkout";
  return (
    <div className="shrink-0 border-b bg-muted/15 px-4 py-1.5">
      <Select
        value={member ? checkoutKey(member) : null}
        onValueChange={(v) => {
          const next = p.members.find((m) => checkoutKey(m) === v);
          if (next) p.onCheckout(next);
        }}
      >
        <SelectTrigger
          size="sm"
          className="w-auto max-w-44 min-w-0 sm:max-w-60"
          aria-label="Checkout"
        >
          <SelectValue>{member ? labelOf(member) : empty}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {p.members.map((m) => (
            <SelectItem key={checkoutKey(m)} value={checkoutKey(m)}>
              {labelOf(m)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
