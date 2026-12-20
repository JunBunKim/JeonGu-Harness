import { useAtom, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { normalizeProjectPathForComparison as normPath } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { lazy, Suspense } from "react";
import { DraftId } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { isTerminalFocused } from "~/lib/terminalFocus";
import * as RightPanel from "~/rightPanelStore";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { RightPanelTabs } from "../RightPanelTabs";
import { activeReviewPanelTargetAtom, type ReviewCardData } from "./reviewCard.logic";

const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const NOOP = () => undefined;
const store = () => RightPanel.useRightPanelStore.getState();
const idOf = (x: { readonly id: string }) => x.id;
type PendingMap = ReadonlyMap<string, string>;
const setPending = (m: PendingMap, k: string, v: string, on: boolean) => {
  if (on ? m.get(k) === v : !m.has(k)) return m;
  const next = new Map(m);
  return on ? next.set(k, v) : (next.delete(k), next);
};
export const reviewPanelPendingKeysAtom = Atom.make<PendingMap>(new Map()).pipe(Atom.keepAlive);
export const pendingReviewSessionKey = (e: EnvironmentId, r: string, p: string) =>
  `${e}\0${r}\0${p}`;
export const pendingReviewFileKey = (e: EnvironmentId, r: string, p: string) => {
  const rel = p.split(/[\\/]/).filter((s) => s && s !== ".");
  return `${e}:${normPath(`${r.replace(/[\\/]+$/u, "")}/${rel.join("/")}`)}`;
};
export const hasPendingReviewFiles = (
  m: PendingMap,
  e: EnvironmentId,
  r: ReviewCardData | null,
) => {
  if (!r?.projectRoot || m.size === 0) return false;
  const a = new Set(m.values());
  return [...r.items, ...r.pinnedInputs].some(
    (f) => f.pathSafe && a.has(pendingReviewFileKey(e, r.projectRoot, f.path)),
  );
};
const TABS_STATIC = {
  widthStorageKey: "t3code:bots-review-panel-width",
  defaultWidth: 440,
  previewSessions: {},
  desktopByTabId: {},
  terminalLabelsById: new Map<string, string>(),
  getShortcutContext: () => ({
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  }),
  browserAvailable: false,
  terminalAvailable: false,
  diffAvailable: false,
  filesAvailable: false,
  pullRequestAvailable: false,
  pullRequestsAvailable: false,
  deviceAvailable: false,
  onCopyFilePath: NOOP,
  onAddBrowser: NOOP,
  onAddBrowserInProfile: NOOP,
  onAddTerminal: NOOP,
  onAddDiff: NOOP,
  onAddFiles: NOOP,
  onAddPullRequest: NOOP,
  onAddPullRequests: NOOP,
  onAddDevice: NOOP,
};

function useActiveReviewPanel(envId: EnvironmentId, qKey: string | null) {
  const t = useAtomValue(activeReviewPanelTargetAtom);
  const cwd = qKey && t?.environmentId === envId && t.questionKey === qKey ? t.cwd : null;
  const ref = cwd && qKey ? RightPanel.makeBotsPanelRef(envId, `${cwd}:${qKey}`) : null;
  const { isOpen, surfaces, activeSurfaceId } = RightPanel.useRightPanelStore((s) =>
    RightPanel.selectThreadRightPanelState(s.byThreadKey, ref),
  );
  const sel = surfaces.find((x) => x.id === activeSurfaceId) ?? surfaces[0];
  return { cwd, ref, surfaces, sf: ref && cwd && isOpen && sel?.kind === "file" ? sel : null };
}
export const useReviewSheetState = (e: EnvironmentId, qk: string | null) => {
  const wide = useMediaQuery("xl");
  const { ref, sf } = useActiveReviewPanel(e, qk);
  return { open: !wide && sf !== null, close: () => ref && store().closeAllSurfaces(ref) };
};
type PanelProps = {
  environmentId: EnvironmentId;
  activeQuestionKey: string | null;
  workspaceMutationId: string | null;
};
export function ReviewFilePanel(p: PanelProps) {
  const gt = useGT();
  const [e, qk, inlineWide] = [p.environmentId, p.activeQuestionKey, useMediaQuery("xl")];
  const { cwd, ref, surfaces, sf } = useActiveReviewPanel(e, qk);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const editors = useAtomValue(serverEnvironment.configValueAtom(e));
  const [pendingKeys, setPendingKeys] = useAtom(reviewPanelPendingKeysAtom);
  if (!sf || !ref || !cwd || !qk) return null;
  const k = (r: string) => pendingReviewFileKey(e, cwd, r);
  const active = new Set(pendingKeys.values());
  const pendingIds = new Set(
    surfaces.filter((x) => x.kind === "file" && active.has(k(x.relativePath))).map(idOf),
  );
  const s = store();
  const content = (
    <RightPanelTabs
      {...TABS_STATIC}
      mode={inlineWide ? "inline" : "sheet"}
      keybindings={keybindings}
      surfaces={surfaces}
      pendingSurfaceIds={pendingIds}
      environmentId={e}
      activeSurfaceId={sf.id}
      onActivate={(x) => s.activateSurface(ref, x.id)}
      onCloseSurface={(x) => s.closeSurface(ref, x.id)}
      onCloseSelectedSurfaces={(xs) => s.closeSurfaces(ref, xs.map(idOf))}
      onCloseOtherSurfaces={(x) => s.closeOtherSurfaces(ref, x.id)}
      onCloseSurfacesToRight={(x) => s.closeSurfacesToRight(ref, x.id)}
      onCloseAllSurfaces={() => s.closeAllSurfaces(ref)}
    >
      <Suspense fallback={null}>
        <FilePreviewPanel
          key={`${e}:${normPath(cwd)}:${qk}`}
          environmentId={e}
          cwd={cwd}
          projectName={cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd}
          threadRef={ref}
          composerDraftTarget={DraftId.make(`bots-review:${e}:${qk}`)}
          keybindings={keybindings}
          availableEditors={editors?.availableEditors ?? []}
          openInShortcutEnabled
          relativePath={sf.relativePath}
          revealLine={sf.revealLine}
          revealRequestId={sf.revealRequestId}
          onOpenFile={(rel, mode) => s.openFile(ref, rel, undefined, mode)}
          onNavigateFolder={(rel, tr, keep) => s.navigateFolder(ref, sf.id, rel, tr, keep)}
          folderTrail={sf.folderTrail}
          onPendingChange={(f, on) =>
            setPendingKeys((prev) => setPending(prev, pendingReviewSessionKey(e, cwd, f), k(f), on))
          }
          selectedFilePending={pendingIds.has(sf.id)}
          workspaceMutationId={p.workspaceMutationId}
        />
      </Suspense>
    </RightPanelTabs>
  );
  if (inlineWide) return content;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={gt`Review file preview`}
      tabIndex={-1}
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[min(480px,100vw)] border-l bg-background shadow-xl"
    >
      {content}
    </div>
  );
}
