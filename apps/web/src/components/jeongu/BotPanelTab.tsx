import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";
import { JeonGuRightPanelPreviewTab, type PreviewContext } from "./JeonGuRightPanelPreviewTab";
import { JeonGuRightPanelSecondaryTab } from "./JeonGuRightPanelTabs";

export type BotPanelContext = PreviewContext & {
  workspaceRoot?: string | null;
  runId?: string | null;
  botId?: string | null;
  projectId?: ProjectId | null;
  threadId?: ThreadId | null;
  onOpenDecide?: () => void;
};

/** One Bot tab's contents, filling the flex column of whichever panel shows it. */
export function BotPanelTabContent({
  tab,
  context,
}: {
  tab: "preview" | "bot" | "checks" | "runs";
  context: BotPanelContext;
}): ReactNode {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {tab === "preview" ? (
        <JeonGuRightPanelPreviewTab {...context} />
      ) : (
        <JeonGuRightPanelSecondaryTab tab={tab} context={context} />
      )}
    </div>
  );
}
