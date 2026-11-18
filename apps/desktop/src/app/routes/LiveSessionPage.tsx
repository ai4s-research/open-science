import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useRuntimeStore } from "@/lib/runtime";
import { findLeaf, leaves, recentScreens, useLayoutStore } from "@/lib/layout";
import { projectIdForGroup } from "@/lib/projectScope";
import { useIsMobile } from "@/lib/useIsMobile";
import { cn } from "@/lib/cn";
import { Leaf, PaneTree } from "@/components/session/PaneTree";
import { GroupTabs } from "@/components/session/GroupTabs";
import { EmptyGroup } from "@/components/session/EmptyGroup";
import { MobileScreenBar } from "@/components/session/MobileScreenBar";
import { MobileToolSlot, PANE_MENU_ATTR } from "@/components/session/mobileChrome";

/** How many screens are kept alive at once (the active one plus the last nine
 *  visited) — enough that a working set of screens is always instant to switch
 *  between. An older screen is rebuilt on the click that returns to it, so the
 *  memory a whole screen's DOM holds stays bounded however many the workbench
 *  accumulates. Rebuilding loses nothing that matters: unsent text, scroll
 *  positions, threads and running turns all live outside the components. */
const MOUNTED_SCREENS = 10;

/** How many of those keep their LAYOUT (see the render below). Measured on a
 *  real workbench, this is the difference between a switch that costs ~3ms of
 *  React and one that costs 30-250ms rebuilding layout, so it covers the
 *  screens actually in rotation. It is still well under the mount cap because
 *  layout is not free: a window resize re-lays out every warm screen, and a
 *  background turn streaming into one costs layout it would not pay while
 *  display:none. */
const WARM_SCREENS = 5;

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
 * How a Screen is hidden, which is three different states.
 *
 * - Active: on display.
 * - Warm: kept mounted so switching back is instant. It must be BOTH
 *   `invisible` and `content-visibility: hidden`. `content-visibility` alone
 *   skips its layout — the point of keeping it warm cheaply — but the element
 *   still takes part in HIT TESTING, so a warm Screen sat over the live one as
 *   an invisible sheet that swallowed every wheel, click and keystroke: the
 *   conversation would not scroll and no terminal would take input.
 *   `visibility: hidden` is what makes a subtree untouchable.
 * - Cold: `display: none`, nothing kept at all.
 */
export function screenVisibility(
  isActive: boolean,
  isWarm: boolean,
): { className: string; style?: React.CSSProperties } {
  return {
    className: cn("absolute inset-0", isWarm && "invisible", !isActive && !isWarm && "hidden"),
    style: isWarm ? { contentVisibility: "hidden" } : undefined,
  };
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
  /** Kept laid out and painted, so revealing one is a compositor change. */
  const warm = useMemo(() => new Set(live.slice(0, WARM_SCREENS)), [live]);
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
      {/* Three tiers, by how recently the user was in a screen. Switching used
          to swap the whole tree, so each pane was torn down and rebuilt — every
          message re-parsed, every scroll position and unsent line restored from
          scratch. Now:

          WARM (the active screen and the last few before it) keep their layout,
          hidden with `visibility` — so revealing one costs a paint, and nothing
          inside it has to be measured again (see `laidOut`). `display:none`
          instead throws away the layout boxes of a whole screen, and rebuilding
          them lands in the frame that reveals it. Measured on a real workbench:
          keeping the layout roughly halves the React phase of a switch, because
          the pane's own measurements stop forcing layout mid-commit.

          (An earlier attempt kept them PAINTED too — `opacity-0` on its own
          compositing layer — hoping the flip would be compositor-only. The
          probe said otherwise: paint stayed 40-60ms whether the screen was warm
          or cold, so WebKit does not keep raster for a fully transparent layer.
          Reverted rather than pay GPU memory for nothing.)

          COLD (mounted, older) go `display:none` — no layout at all, so they
          cost nothing while they sit there and while a background turn streams
          into them. The first return to one pays that one-time layout.

          Beyond MOUNTED_SCREENS the oldest is dropped entirely: a mounted
          screen costs memory for as long as it lives, and a workbench can
          accumulate screens without limit. Even that loses nothing that
          matters — unsent text, scroll positions, threads and running turns all
          live outside the components. */}
      <div className="relative min-h-0 flex-1">
        {groups.map((g) => {
          const isActive = g.id === activeGroupId;
          if (!mounted.has(g.id)) return null;
          const isWarm = !isActive && warm.has(g.id);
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
              {...screenVisibility(isActive, isWarm)}
            >
              {g.tree ? (
                <PaneTree group={g} active={isActive} laidOut={isActive || isWarm} />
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
