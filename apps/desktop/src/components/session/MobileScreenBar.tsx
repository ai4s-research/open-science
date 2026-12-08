import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronDown,
  FileText,
  FolderTree,
  MessageSquare,
  MoreHorizontal,
  NotebookPen,
  PanelLeft,
  Presentation,
  Terminal as TerminalIcon,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  groupLabel,
  leaves,
  projectGroups,
  selectActiveProjectId,
  terminalName,
  useLayoutStore,
  type LayoutGroup,
  type PaneLeaf,
} from "@/lib/layout";
import { startSessionScreen, useRuntimeStore } from "@/lib/runtime";
import { useUiStore } from "@/lib/store";
import { cn } from "@/lib/cn";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  closeNeedsConfirm,
  isPlaceholderTitle,
  LayoutSourceSwitcher,
  ProjectSwitcher,
  useActiveProjectPath,
  usePaneNames,
} from "./GroupTabs";

/** How far a sideways swipe on the title must go to move to the next pane. */
const SWIPE_PX = 40;

export function paneIcon(leaf: PaneLeaf): LucideIcon {
  if (leaf.artifact) return Presentation;
  switch (leaf.content?.kind) {
    case "terminal":
      return TerminalIcon;
    case "files":
      return FolderTree;
    case "notebook":
      return NotebookPen;
    case "editor":
      return FileText;
    default:
      return MessageSquare;
  }
}

/** Every pane of the project's Screens in order, which is the order a swipe walks. */
function flatPanes(groups: LayoutGroup[]): { group: LayoutGroup; leaf: PaneLeaf }[] {
  return groups.flatMap((group) => (group.tree ? leaves(group.tree).map((leaf) => ({ group, leaf })) : []));
}

/**
 * The phone's one bar, in place of the Screen strip, the pane chips and each
 * pane's own header.
 *
 * Three rows of chrome cost a phone a hundred pixels above every terminal and
 * conversation, and a Screen of one pane still showed two of them. This bar
 * names what is on display (the pane, and under it the Screen it is in) and
 * leaves everything else one tap away: the title opens a sheet of every Screen
 * and its panes, a sideways swipe on it moves to the neighbouring pane, the
 * pane's tools sit at the right, and ⋯ opens the pane's own menu.
 */
export function MobileScreenBar({
  onToolSlot,
  paneMenuTarget,
}: {
  /** The element pane tools should render into. */
  onToolSlot: (el: HTMLElement | null) => void;
  /** The pane on display, whose own menu ⋯ opens. */
  paneMenuTarget: () => HTMLElement | null;
}) {
  const { t } = useTranslation(["session", "nav"]);
  const allGroups = useLayoutStore((s) => s.groups);
  const projectId = useLayoutStore(selectActiveProjectId);
  const groups = projectGroups(allGroups, projectId);
  const activeGroupId = useLayoutStore((s) => s.activeGroupId);
  const tree = useLayoutStore((s) => s.tree);
  const focusedLeafId = useLayoutStore((s) => s.focusedLeafId);
  const setSidebarCollapsed = useUiStore((s) => s.setSidebarCollapsed);
  const names = usePaneNames();
  const running = useRuntimeStore((s) => s.runningSessions);
  const [open, setOpen] = useState(false);

  const fallback = (n: number) => t("group.defaultName", { n });
  const screenName = (g: LayoutGroup) =>
    groupLabel(g, groups.indexOf(g), fallback, names.describe, names.sessionTitle, t("nav:history.draft"), t("home.tab"));
  const sessions = useRuntimeStore((s) => s.sessions);
  /** In full: the bar and the sheet are a row each, not a tab among tabs. */
  const paneName = (leaf: PaneLeaf): string => {
    const c = leaf.content;
    if (c?.kind === "terminal") return c.name || terminalName(c, t("terminal.title"));
    if (c) return names.describe(c) ?? t("live.header.untitled");
    if (leaf.artifact) return leaf.artifact.presentation?.title || leaf.artifact.filename;
    if (!leaf.sessionId) return t("nav:history.draft");
    const title = sessions.find((x) => x.id === leaf.sessionId)?.title;
    return title && !isPlaceholderTitle(title) ? title : t("live.header.untitled");
  };
  const busy = (leaf: PaneLeaf) => !leaf.content && !leaf.artifact && !!leaf.sessionId && !!running[leaf.sessionId];

  const group = groups.find((g) => g.id === activeGroupId);
  const panes = tree ? leaves(tree) : [];
  const leaf = panes.find((l) => l.id === focusedLeafId) ?? panes[0];
  const flat = flatPanes(groups);
  const at = leaf ? flat.findIndex((p) => p.leaf.id === leaf.id) : -1;
  // Only a conversation and a terminal have a menu of their own to open.
  const hasMenu = !!leaf && !leaf.artifact && (!leaf.content || leaf.content.kind === "terminal");

  const show = (groupId: string, leafId: string) => {
    const st = useLayoutStore.getState();
    if (st.activeGroupId !== groupId) st.setActiveGroup(groupId);
    st.focusLeaf(leafId);
  };

  // A sideways swipe on the title walks the panes; a tap opens the sheet.
  // Where the finger came down and where it was last seen: the swipe is
  // measured to the last move, which is where the finger really lifted.
  const swipe = useRef<{ x: number; y: number; lastX: number; lastY: number; moved: boolean } | null>(null);
  // Set by a swipe, so the click that ends it does not also open the sheet.
  const swiped = useRef(false);
  const onDown = (e: ReactPointerEvent) => {
    swipe.current = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false };
    swiped.current = false;
  };
  const onMove = (e: ReactPointerEvent) => {
    const s = swipe.current;
    if (!s) return;
    s.lastX = e.clientX;
    s.lastY = e.clientY;
    if (Math.abs(e.clientX - s.x) > 10) s.moved = true;
  };
  const onUp = () => {
    const s = swipe.current;
    swipe.current = null;
    if (!s?.moved) return;
    swiped.current = true;
    const dx = s.lastX - s.x;
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < Math.abs(s.lastY - s.y)) return;
    const next = flat[at + (dx < 0 ? 1 : -1)];
    if (next) show(next.group.id, next.leaf.id);
  };
  const onTitleClick = () => {
    if (!swiped.current) setOpen(true);
  };

  const openPaneMenu = (button: HTMLElement) => {
    const target = paneMenuTarget();
    if (!target) return;
    const r = button.getBoundingClientRect();
    target.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.right, clientY: r.bottom }),
    );
  };

  const Icon = leaf ? paneIcon(leaf) : MessageSquare;
  return (
    <>
      <div className="flex h-[52px] shrink-0 select-none items-center gap-0.5 border-b border-faint bg-bg px-1.5">
        <button
          onClick={() => setSidebarCollapsed(false)}
          aria-label={t("nav:sidebar.expand")}
          className="grid h-10 w-10 shrink-0 place-items-center rounded-input text-text active:bg-surface-2"
        >
          <PanelLeft size={19} strokeWidth={1.5} />
        </button>
        <button
          aria-label={t("group.switcher")}
          aria-haspopup="dialog"
          aria-expanded={open}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={() => (swipe.current = null)}
          onClick={onTitleClick}
          className="flex h-11 min-w-0 flex-1 touch-pan-y flex-col items-center justify-center rounded-input px-1 active:bg-surface-2"
        >
          <span className="flex max-w-full items-center gap-1.5 text-[15px] font-semibold leading-tight text-text">
            {leaf && busy(leaf) && <span aria-hidden className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />}
            <Icon size={14} strokeWidth={1.75} className="shrink-0 text-muted" />
            <span className="truncate">{leaf ? paneName(leaf) : group ? screenName(group) : ""}</span>
            <ChevronDown size={13} strokeWidth={2} className="shrink-0 text-muted" />
          </span>
          {group && leaf && (
            <span className="mt-0.5 flex max-w-full items-center gap-1.5 text-[11.5px] leading-tight text-muted">
              <span className="truncate">{screenName(group)}</span>
              {panes.length > 1 && (
                <span aria-hidden className="flex shrink-0 gap-[3px]">
                  {panes.map((p) => (
                    <i key={p.id} className={cn("block h-1 w-1 rounded-full", p.id === leaf.id ? "bg-text" : "bg-border")} />
                  ))}
                </span>
              )}
            </span>
          )}
        </button>
        <div ref={onToolSlot} className="flex shrink-0 items-center gap-0.5 empty:hidden" />
        {hasMenu ? (
          <button
            onClick={(e) => openPaneMenu(e.currentTarget)}
            aria-label={t("live.header.paneMenu")}
            className="grid h-10 w-10 shrink-0 place-items-center rounded-input text-text active:bg-surface-2"
          >
            <MoreHorizontal size={19} strokeWidth={1.75} />
          </button>
        ) : (
          // Keeps the title centred when there is no menu.
          <span aria-hidden className="w-10 shrink-0" />
        )}
      </div>
      {open && (
        <SwitcherSheet
          groups={groups}
          current={leaf?.id ?? null}
          screenName={screenName}
          paneName={paneName}
          busy={busy}
          onPick={(groupId, leafId) => {
            setOpen(false);
            show(groupId, leafId);
          }}
          onClose={() => setOpen(false)}
          projectId={projectId}
        />
      )}
    </>
  );
}

/** Every Screen of the project with its panes, from the bottom of the screen
 *  where a thumb reaches; and the ways to start a new one. */
function SwitcherSheet({
  groups,
  current,
  screenName,
  paneName,
  busy,
  onPick,
  onClose,
  projectId,
}: {
  groups: LayoutGroup[];
  current: string | null;
  screenName: (g: LayoutGroup) => string;
  paneName: (leaf: PaneLeaf) => string;
  busy: (leaf: PaneLeaf) => boolean;
  onPick: (groupId: string, leafId: string) => void;
  onClose: () => void;
  projectId: string;
}) {
  const { t } = useTranslation(["session", "nav"]);
  const addGroup = useLayoutStore((s) => s.addGroup);
  const closeGroup = useLayoutStore((s) => s.closeGroup);
  const ephemeralGroupId = useLayoutStore((s) => s.ephemeralGroupId);
  const cwd = useActiveProjectPath();
  const [shown, setShown] = useState(false);
  const [confirmClose, setConfirmClose] = useState<string | null>(null);

  // Slide in on the frame after mounting; Escape closes.
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(true));
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const start = (make: () => void) => {
    onClose();
    make();
  };
  const action = "flex items-center gap-1.5 text-[14px] text-text active:opacity-60";

  return createPortal(
    <div className="fixed inset-0 z-40" role="dialog" aria-modal="true" aria-label={t("group.switcher")}>
      <div
        onClick={onClose}
        className={cn("absolute inset-0 bg-black/25 transition-opacity duration-200", shown ? "opacity-100" : "opacity-0")}
      />
      <div
        className={cn(
          "absolute inset-x-0 bottom-0 flex max-h-[78%] flex-col rounded-t-[20px] bg-bg pb-[max(16px,env(safe-area-inset-bottom))] shadow-pop",
          "transition-transform duration-300 ease-[cubic-bezier(.2,.8,.2,1)]",
          shown ? "translate-y-0" : "translate-y-full",
        )}
      >
        <div aria-hidden className="mx-auto mb-1 mt-2 h-1 w-9 rounded-full bg-border" />
        <div className="flex items-center gap-1 px-4 pb-1">
          <ProjectSwitcher labeled />
          <LayoutSourceSwitcher labeled />
        </div>
        <div className="min-h-0 overflow-y-auto pb-2">
          {groups.map((g) => {
            const panes = g.tree ? leaves(g.tree) : [];
            return (
              <section key={g.id}>
                <div className="flex items-center justify-between pb-1 pl-5 pr-2 pt-4">
                  <h3 className="truncate text-[12.5px] font-semibold text-text">{screenName(g)}</h3>
                  {!(groups.length === 1 && !g.tree) && (
                    <button
                      onClick={() => (closeNeedsConfirm(g, ephemeralGroupId) ? setConfirmClose(g.id) : closeGroup(g.id))}
                      aria-label={t("group.close")}
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-input text-muted active:bg-surface-2"
                    >
                      <X size={14} strokeWidth={1.5} />
                    </button>
                  )}
                </div>
                {panes.map((leaf, i) => {
                  const on = leaf.id === current;
                  const Icon = paneIcon(leaf);
                  return (
                    <button
                      key={leaf.id}
                      onClick={() => onPick(g.id, leaf.id)}
                      aria-current={on || undefined}
                      className="relative flex h-[46px] w-full items-center gap-3 px-5 text-left text-[14.5px] active:bg-surface-2"
                    >
                      {i > 0 && <span aria-hidden className="absolute left-[50px] right-0 top-0 border-t border-faint" />}
                      <Icon size={16} strokeWidth={1.75} className={cn("shrink-0", on ? "text-accent" : "text-muted")} />
                      <span className={cn("min-w-0 flex-1 truncate", on && "font-semibold")}>{paneName(leaf)}</span>
                      {busy(leaf) && <span aria-hidden className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />}
                      {on && <Check size={16} strokeWidth={2.25} className="shrink-0 text-accent" />}
                    </button>
                  );
                })}
              </section>
            );
          })}
        </div>
        <div className="flex items-center gap-6 border-t border-border px-5 pt-3.5">
          <button className={action} onClick={() => start(() => void startSessionScreen(projectId))}>
            <MessageSquare size={15} strokeWidth={1.75} />
            {t("nav:projects.newSession")}
          </button>
          {/* eslint-disable-next-line i18next/no-literal-string -- PaneContent kind, not UI copy */}
          <button className={action} onClick={() => start(() => addGroup({ kind: "terminal", cwd }))}>
            <TerminalIcon size={15} strokeWidth={1.75} />
            {t("terminal.new")}
          </button>
          {/* eslint-disable-next-line i18next/no-literal-string -- PaneContent kind, not UI copy */}
          <button className={action} onClick={() => start(() => addGroup({ kind: "files" }))}>
            <FolderTree size={15} strokeWidth={1.75} />
            {t("nav:items.files")}
          </button>
        </div>
      </div>
      {confirmClose && (
        <ConfirmDialog
          title={t("group.confirmCloseScreen.title")}
          body={t("group.confirmCloseScreen.body")}
          confirmLabel={t("group.confirmCloseScreen.action")}
          onConfirm={() => {
            closeGroup(confirmClose);
            setConfirmClose(null);
          }}
          onCancel={() => setConfirmClose(null)}
        />
      )}
    </div>,
    document.body,
  );
}
