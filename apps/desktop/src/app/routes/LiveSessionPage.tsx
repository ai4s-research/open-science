import { startTransition, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useRuntimeStore } from "@/lib/runtime";
import { findLeaf, leaves, recentScreens, useLayoutStore } from "@/lib/layout";
import { projectIdForGroup } from "@/lib/projectScope";
import { useIsMobile } from "@/lib/useIsMobile";
import { Leaf, PaneTree } from "@/components/session/PaneTree";
import { GroupTabs } from "@/components/session/GroupTabs";
import { EmptyGroup } from "@/components/session/EmptyGroup";
import { MobileScreenBar } from "@/components/session/MobileScreenBar";
import { MobileToolSlot, PANE_MENU_ATTR } from "@/components/session/mobileChrome";

/** How many screens are kept alive at once, the active one and the ones
 *  visited before it, every one of them warm (see `screenVisibility`). A warm
 *  Screen costs no layout while hidden, and returning to one keeps its layout,
 *  where one rebuilt from `display: none` or from scratch costs 30-250ms of
 *  layout in the frame that shows it. Twenty covers a workbench of fifteen
 *  Screens in rotation (2026-12-28); past it the least recent is dropped, and
 *  rebuilding it later loses nothing that matters: unsent text, scroll
 *  positions, threads and running turns all live outside the components. */
const MOUNTED_SCREENS = 20;

/**
 * Live agent surface. Owns the split-layout ↔ runtime plumbing: it keeps the
 * URL and the single directory-scoped stream (`openSession`) in step with the
 * FOCUSED pane, and renders either a single session (one pane, or the web /
 * phone fallback where tiling can't work) or the ghostty-style pane tree.
 *
 * Per-session concerns (thread, composer, right pane) live in SessionView; this
 * wrapper never reads them, so a background pane's SSE folds don't repaint it.
 */
/**
 * How a Screen is hidden: kept mounted and warm, so switching back is instant.
 * It must be BOTH `invisible` and `content-visibility: hidden`.
 * `content-visibility` alone skips its layout, the point of keeping it warm
 * cheaply, but the element still takes part in HIT TESTING, so a warm Screen
 * sat over the live one as an invisible sheet that swallowed every wheel,
 * click and keystroke: the conversation would not scroll and no terminal would
 * take input. `visibility: hidden` is what makes a subtree untouchable.
 */
export function screenVisibility(isActive: boolean): { className: string; style?: React.CSSProperties } {
  return isActive
    ? { className: "absolute inset-0" }
    : { className: "absolute inset-0 invisible", style: { contentVisibility: "hidden" } };
}

/** The panes of `leafIds` still waiting to be shown, the focused one first. */
export function revealOrder(leafIds: string[], focused: string | null, shown: ReadonlySet<string>): string[] {
  const waiting = leafIds.filter((id) => !shown.has(id));
  return focused && waiting.includes(focused) ? [focused, ...waiting.filter((id) => id !== focused)] : waiting;
}

export function LiveSessionPage() {
  const params = useParams();
  const navigate = useNavigate();
  const location = useLocation();

  const tree = useLayoutStore((s) => s.tree);
  const groups = useLayoutStore((s) => s.groups);
  const activeGroupId = useLayoutStore((s) => s.activeGroupId);
  const focusedLeafId = useLayoutStore((s) => s.focusedLeafId);
  const pruneSessions = useLayoutStore((s) => s.pruneSessions);
  const focusedLeaf = tree && focusedLeafId ? findLeaf(tree, focusedLeafId) : null;
  const focusedSid = focusedLeaf?.sessionId ?? null;

  const status = useRuntimeStore((s) => s.status);
  const switching = useRuntimeStore((s) => s.switching);
  const sessions = useRuntimeStore((s) => s.sessions);
  const workspace = useRuntimeStore((s) => s.workspace);
  // Turns and compactions alike: either can end while its folder's stream is shut.
  const runningCount = useRuntimeStore(
    (s) => Object.keys(s.runningSessions).length + Object.keys(s.compactingSessions).length,
  );
  const openSession = useRuntimeStore((s) => s.openSession);
  const loadHistory = useRuntimeStore((s) => s.loadHistory);
  const resetDraftView = useRuntimeStore((s) => s.resetDraftView);
  const reconcileRunning = useRuntimeStore((s) => s.reconcileRunning);
  const syncPaneStreams = useRuntimeStore((s) => s.syncPaneStreams);

  const connected = status === "ready" || switching;
  const sessionDir = sessions.find((s) => s.id === focusedSid)?.directory;

  const isMobile = useIsMobile();
  // Tiling can't work on a phone — show the focused pane alone (the tree is
  // kept, so it returns when there's room again). Wider than that, desktop or
  // web, we ALWAYS render the tree, even for a lone pane, so it stays a drop
  // target for docking the first dragged-in session.
  const singlePane = isMobile;

  // Every DISTINCT folder shown across the panes — background streams keep the
  // non-foreground ones live so different projects stream concurrently. In the
  // single-pane fallback only the focused pane renders, so no background streams
  // are wanted (the foreground stream covers it).
  const paneDirs = useMemo(() => {
    if (singlePane || !tree) return [];
    const dirs = new Set<string>();
    for (const l of leaves(tree)) {
      if (!l.sessionId) continue;
      const d = sessions.find((s) => s.id === l.sessionId)?.directory;
      if (d) dirs.add(d);
    }
    return [...dirs];
  }, [singlePane, tree, sessions]);
  const paneDirsKey = paneDirs.join("|");
  useEffect(() => {
    syncPaneStreams(paneDirs);
    // Re-runs on pane-set, folder-resolution, and foreground-folder changes
    // (syncPaneStreams excludes whatever folder the foreground stream covers).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneDirsKey, workspace, connected, syncPaneStreams]);

  // URL → focus: sidebar navigation / deep-links / reload land the target
  // session in a pane. If another pane already shows it, focus THAT pane rather
  // than duplicating it into the focused one; otherwise bind it onto the focused
  // pane. Read fresh layout state so this reacts only to real URL changes.
  const urlId = params.sessionId ?? null;
  useEffect(() => {
    // A bare "/live" names no session, so it says nothing about any pane. It is
    // where every launch lands (the index route redirects here), and binding
    // that "nothing" onto the focused pane turned the restored conversation
    // into a new draft on every relaunch. Whoever wants a draft makes one
    // before navigating here (/new, /clear, "New").
    if (!urlId) return;
    const st = useLayoutStore.getState();
    const leaf = st.tree && st.focusedLeafId ? findLeaf(st.tree, st.focusedLeafId) : null;
    if (leaf?.sessionId === urlId) return;
    // Already shown in the ACTIVE group → just focus that pane.
    if (st.tree) {
      const inActive = leaves(st.tree).find((l) => l.sessionId === urlId);
      if (inActive) {
        st.focusLeaf(inActive.id);
        return;
      }
    }
    // Shown in ANOTHER group (e.g. Back after a group switch) → switch to that
    // group and focus it, rather than clobbering the active group's pane.
    for (const g of st.groups) {
      if (g.id === st.activeGroupId || !g.tree) continue;
      const hit = leaves(g.tree).find((l) => l.sessionId === urlId);
      if (hit) {
        st.setActiveGroup(g.id);
        st.focusLeaf(hit.id);
        return;
      }
    }
    // Brand-new target: fill an empty group, else bind onto the active focus.
    if (!st.tree || !st.focusedLeafId) {
      st.reset(urlId);
      return;
    }
    st.bindSession(st.focusedLeafId, urlId);
  }, [urlId]);

  // focus → URL: reflect the focused session in the address bar (switching
  // panes, or a draft's first send binding a new id). Only ever navigates TO a
  // real session, never back to bare "/live" — so it can never clobber a
  // deep-linked/reloaded URL before URL→focus binds it (the loop the old
  // single-pane page avoided by reading the param directly). Draft transitions
  // (/new, /clear) navigate to "/live" explicitly where they happen. Push (not
  // replace) so a new conversation adds a history entry (Back works).
  useEffect(() => {
    if (!focusedSid) return;
    // The effect above may have just moved the focus in this same commit (a
    // link to a session other than the restored layout's): this render's
    // value is then stale, and following it sent the address — and the link —
    // back to the old session. The next render brings the new one.
    const st = useLayoutStore.getState();
    const now = st.tree && st.focusedLeafId ? findLeaf(st.tree, st.focusedLeafId)?.sessionId : null;
    if (now !== focusedSid) return;
    const want = `/live/${focusedSid}`;
    if (location.pathname !== want) navigate(want);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedSid]);

  // Load history for every OTHER visible pane (the focused one loads via
  // openSession). Without this a restored/tiled background pane shows a skeleton
  // until clicked. loadHistory no-ops when already loaded, so this is cheap.
  useEffect(() => {
    if (!connected || singlePane || !tree) return;
    for (const l of leaves(tree)) {
      if (l.sessionId && l.sessionId !== focusedSid) void loadHistory(l.sessionId);
    }
  }, [tree, connected, singlePane, focusedSid, loadHistory]);

  // focus → runtime: bind the single directory-scoped stream to the focused
  // session (cross-folder opens restart the sidecar). A draft focus resets to a
  // blank draft only if a real session was current — never wiping a just-written
  // /clear thread (currentId is already null then).
  useEffect(() => {
    if (focusedSid) {
      void openSession(focusedSid);
    } else if (useRuntimeStore.getState().currentId) {
      // View-only reset: re-blanking a pane must not reroute the next session
      // out of the project the user picked (#69).
      resetDraftView();
    }
  }, [focusedSid, connected, sessionDir, openSession, resetDraftView]);

  // One backstop poll for the whole layout: if any pane's session.idle or
  // compaction end was lost (SSE reconnect windows, a folder off screen),
  // re-check the server so no spinner outlives its turn.
  useEffect(() => {
    if (runningCount === 0) return;
    const timer = window.setInterval(() => void reconcileRunning(), 15_000);
    return () => window.clearInterval(timer);
  }, [runningCount, reconcileRunning]);

  // Drop tiled panes whose session was deleted, collapsing toward one pane.
  // The list is only a recent window (and can come back partial while the
  // runtime starts), so a pane's session missing from it is asked about
  // directly; only a confirmed deletion closes the pane.
  useEffect(() => {
    if (sessions.length === 0) return;
    const listed = new Set(sessions.map((s) => s.id));
    const missing = new Set<string>();
    for (const g of useLayoutStore.getState().groups) {
      if (!g.tree) continue;
      for (const l of leaves(g.tree)) if (l.sessionId && !listed.has(l.sessionId)) missing.add(l.sessionId);
    }
    if (missing.size === 0) return;
    let cancelled = false;
    void useRuntimeStore
      .getState()
      .findDeletedSessions([...missing])
      .then((gone) => {
        if (!cancelled && gone.size > 0) pruneSessions(gone);
      });
    return () => {
      cancelled = true;
    };
  }, [sessions, pruneSessions]);

  // File Screens under their projects once both lists are in: Screens saved
  // before Screens had projects, and those of a project that was removed.
  const projects = useRuntimeStore((s) => s.projects);
  const projectsLoaded = useRuntimeStore((s) => s.projectsLoaded);
  // Orphans only on the first complete list: later lists can lag a project
  // that is being created (see `reconcileProjects`); in-app removals are
  // handled where they happen (`releaseProject`).
  const orphansJudged = useRef(false);
  useEffect(() => {
    if (!projectsLoaded) return;
    const orphans = !orphansJudged.current;
    orphansJudged.current = true;
    useLayoutStore
      .getState()
      .reconcileProjects(
        new Set(projects.map((p) => p.id)),
        (g) => projectIdForGroup(g, sessions, projects),
        orphans,
      );
  }, [projectsLoaded, projects, sessions]);

  // Screens the user has been in lately, newest first — the ones kept mounted.
  const [recent, setRecent] = useState<string[]>([activeGroupId]);
  useEffect(() => {
    setRecent((r) => recentScreens(r, activeGroupId, MOUNTED_SCREENS));
  }, [activeGroupId]);
  // The active screen is always in, even on the render before the effect above
  // has seen it. A closed screen falls out on its own with `groups`.
  const live = useMemo(
    () => [activeGroupId, ...recent].filter((id, i, all) => all.indexOf(id) === i)
      .filter((id) => groups.some((g) => g.id === id)),
    [activeGroupId, recent, groups],
  );
  const mounted = useMemo(() => new Set(live), [live]);
  // The Screen on display changes in the frame of the click. Telling the panes
  // of both Screens which one is on display re-renders every conversation in
  // them (40-100ms for one with a long thread, measured 2026-12-28), so that
  // follows as a transition, which React interrupts for the next click.
  const shownGroupId = useDeferredValue(activeGroupId);
  // Panes whose content has been shown. A pane new to the window (on a Screen
  // visited for the first time, or just added) is a skeleton in the frame of
  // the click, and its content comes after that frame is painted, one pane per
  // frame, the focused one first: building a conversation and laying out its
  // thread is the expensive part, and all at once it held the next click for
  // hundreds of milliseconds.
  const [shownLeaves, setShownLeaves] = useState<ReadonlySet<string>>(
    () => new Set(tree ? leaves(tree).map((l) => l.id) : []),
  );
  const nextLeaf = useMemo(
    () => revealOrder(tree ? leaves(tree).map((l) => l.id) : [], focusedLeafId, shownLeaves)[0],
    [tree, focusedLeafId, shownLeaves],
  );
  useEffect(() => {
    if (!nextLeaf) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A timeout from inside a frame callback runs after that frame's paint.
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => startTransition(() => setShownLeaves((s) => new Set(s).add(nextLeaf))));
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [nextLeaf]);
  // A Screen dropped past MOUNTED_SCREENS is built again from skeletons.
  useEffect(() => {
    const kept = new Set(groups.filter((g) => mounted.has(g.id) && g.tree).flatMap((g) => leaves(g.tree!).map((l) => l.id)));
    setShownLeaves((s) => ([...s].every((id) => kept.has(id)) ? s : new Set([...s].filter((id) => kept.has(id)))));
  }, [groups, mounted]);
  /** Phone: where the pane on display puts its tools, and the box it is in. */
  const [toolSlot, setToolSlot] = useState<HTMLElement | null>(null);
  const paneBox = useRef<HTMLDivElement>(null);
  // Phone: no tiling. One bar names the pane on display and reaches every
  // other (see MobileScreenBar), then the chosen pane alone, or the onboarding
  // if the Screen is empty. The Screens are the same ones as anywhere else;
  // only one pane of each fits.
  if (singlePane) {
    return (
      <div className="flex h-full min-w-0 flex-col">
        <MobileScreenBar
          onToolSlot={setToolSlot}
          paneMenuTarget={() => paneBox.current?.querySelector<HTMLElement>(`[${PANE_MENU_ATTR}]`) ?? null}
        />
        <div ref={paneBox} className="min-h-0 flex-1">
          {/* The same pane as on the desktop, so a terminal or the file tree
              shows as itself, not as a conversation. */}
          <MobileToolSlot.Provider value={toolSlot}>
            {focusedLeaf ? <Leaf key={focusedLeaf.id} leaf={focusedLeaf} zoom={1} focused active laidOut solo /> : <EmptyGroup />}
          </MobileToolSlot.Provider>
        </div>
      </div>
    );
  }
  // Desktop: the group tab strip owns the window titlebar; below it, the pane
  // tree, or the drag-a-session onboarding for an empty group.
  return (
    <div className="flex h-full min-w-0 flex-col">
      <GroupTabs />
      {/* Every Screen visited lately stays mounted. Switching used to swap the
          whole tree, so each pane was torn down and rebuilt: every message
          re-parsed, every scroll position and unsent line restored from
          scratch. The hidden ones are warm (see `screenVisibility`): they keep
          their layout boxes, so revealing one costs a paint and nothing inside
          it is measured again (see `laidOut`).

          (An earlier attempt kept them PAINTED too, `opacity-0` on its own
          compositing layer, hoping the flip would be compositor-only. The
          probe said otherwise: paint stayed 40-60ms, so WebKit does not keep
          raster for a fully transparent layer.)

          Beyond MOUNTED_SCREENS the oldest is dropped entirely: a workbench can
          accumulate Screens without limit. */}
      <div className="relative min-h-0 flex-1">
        {groups.map((g) => {
          const isActive = g.id === activeGroupId;
          if (!mounted.has(g.id)) return null;
          return (
            <div
              key={g.id}
              // A warm Screen keeps its React state AND its DOM, so switching
              // back is instant. `invisible` did that by keeping it laid out —
              // which meant every reflow of the window (dragging the sidebar,
              // resizing it, resizing the window) re-laid-out every pane of
              // every warm Screen, terminals and editors included. That is what
              // made the sidebar divider crawl.
              //
              // `content-visibility: hidden` keeps the subtree and its state
              // while skipping its layout entirely, which is exactly what a
              // warm-but-hidden Screen wants.
              {...screenVisibility(isActive)}
            >
              {g.tree ? (
                <PaneTree group={g} active={g.id === shownGroupId} laidOut shown={shownLeaves} />
              ) : isActive ? (
                <EmptyGroup />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
