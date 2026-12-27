import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect } from "react";
import { useResizableWidth } from "../../hooks/useResizableWidth";
import { PreviewPanelShell } from "../preview/PreviewPanelShell";
import { Button } from "../ui/button";
import { Sheet, SheetPopup } from "../ui/sheet";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { closeJeonGuPanel, panelSpace, type useJeonGuPanel } from "./jeonguPanelCoordination";
import { JeonGuRightPanelPreviewTab, type PreviewContext } from "./JeonGuRightPanelPreviewTab";
import { JeonGuRightPanelSecondaryTab } from "./JeonGuRightPanelTabs";

type Tab = ReturnType<typeof useJeonGuPanel>["activeTab"];
const tabs = [
  ["preview", msg({ context: "tab in the Bots side panel" })`Preview`],
  ["bot", msg({ context: "tab in the Bots side panel" })`Bot`],
  ["checks", msg({ context: "tab in the Bots side panel" })`Checks`],
  ["runs", msg({ context: "tab in the Bots side panel" })`Runs`],
] as const;
export type Context = PreviewContext & {
  workspaceRoot?: string | null;
  runId?: string | null;
  botId?: string | null;
  projectId?: ProjectId | null;
  threadId?: ThreadId | null;
  onOpenDecide?: () => void;
};

export function JeonGuRightPanel(
  p: Context & {
    open: boolean;
    activeTab: Tab;
    onTabChange: (tab: Tab) => void;
    onClose: () => void;
    containerWidth: number;
    hasInboxList?: boolean;
    renderSecondaryTab?: (tab: Exclude<Tab, "preview">, context: Context) => ReactNode;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { open, activeTab, onClose } = p;
  const available = panelSpace(p.containerWidth, p.hasInboxList);
  const inline = available >= 440;
  const size = useResizableWidth({
    storageKey: "t3code:jeongu-panel-width",
    defaultWidth: 440,
    minWidth: 320,
    maxWidth: Math.max(320, available),
    edge: "left",
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the shared panel store even on same-scope route exits
  useLayoutEffect(() => closeJeonGuPanel, []);
  if (!open) return null;
  const content = (
    <PreviewPanelShell
      mode={inline ? "inline" : "sheet"}
      inlineSize={{ ...size, observeRow: () => () => undefined }}
    >
      <div className="flex shrink-0 items-center justify-between gap-1 overflow-x-auto border-b p-2">
        <ToggleGroup
          aria-label={gt({ context: "side panel on the Bots pages" })`Panel`}
          value={[activeTab]}
        >
          {tabs.map(([tab, label]) => (
            <Toggle key={tab} value={tab} onClick={() => p.onTabChange(tab)}>
              {m(label)}
            </Toggle>
          ))}
        </ToggleGroup>
        <Button size="icon-xs" variant="ghost" aria-label={gt`Close panel`} onClick={onClose}>
          <XIcon />
        </Button>
      </div>
      {activeTab === "preview" ? (
        <JeonGuRightPanelPreviewTab {...p} />
      ) : (
        (p.renderSecondaryTab?.(activeTab, p) ?? (
          <JeonGuRightPanelSecondaryTab tab={activeTab} context={p} />
        ))
      )}
    </PreviewPanelShell>
  );
  if (inline) return content;
  return (
    <Sheet open onOpenChange={(next) => !next && onClose()}>
      <SheetPopup
        aria-label={gt({ context: "side panel on the Bots pages" })`Panel`}
        showCloseButton={false}
        className="w-full max-w-[min(560px,90vw)]"
      >
        {content}
      </SheetPopup>
    </Sheet>
  );
}
