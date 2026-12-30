import type { ITerminalAddon, Terminal } from "@xterm/xterm";

/**
 * Many terminals on many Screens, and the WebView in between.
 *
 * WebKit keeps 16 WebGL contexts per page, so not every terminal can hold one.
 * A terminal without one falls to xterm's DOM renderer, which is the expensive
 * part of a Screen switch, not the GPU: the DOM renderer adds two <style>
 * elements to the page when it is made and removes them when it goes, with
 * rules ending in `span` and `div`, so each one makes WebKit rebuild the page's
 * style resolver and restyle every element. Handing the GPU renderer back on
 * every switch did that for every terminal of both Screens: measured on a
 * workbench of 15 Screens and 40 terminals, a whole-page restyle of ~15k
 * elements (~80ms) plus the renderer swaps (~35ms) in every switch. A DOM
 * terminal on a hidden Screen that is still printing also repaints every row
 * per line, measuring each glyph against a box of width 0 (xtermjs/xterm.js#6208).
 *
 * So a terminal keeps its GPU renderer for its whole life. The ones shown most
 * recently keep a live context, up to GPU_BUDGET; past that the least recently
 * shown one that is off display has its context suspended (WEBGL_lose_context,
 * which frees the slot) and restored when it is shown again. The renderer
 * survives the suspension; only a loss we did not ask for falls back to the
 * DOM renderer.
 *
 * Three things a switch must get right, each seen in WebKit (2026-12-28):
 * - It is decided once, for all terminals together. Each terminal hears of a
 *   switch on its own, in the order they were made; deciding as each one
 *   heard suspended terminals of the Screen being shown, whose turn had not
 *   come yet, to make room for the others of that same Screen.
 * - A context is restored only after the browser has said it is lost: asked
 *   before, the restore is refused, and the terminal stayed blank until
 *   addon-webgl gave up three seconds later and fell back to the DOM renderer.
 * - A lost context draws nothing, and restoring one takes a frame or more.
 *   While its context is lost a terminal reports itself pending, and its pane
 *   shows a skeleton until the first frame drawn with the restored context.
 *   Suspension happens off display, so the skeleton is already there in the
 *   frame the Screen is shown.
 */

interface GpuAddon extends ITerminalAddon {
  onContextLoss(listener: () => void): unknown;
}

/** Live contexts terminals may hold at once: WebKit's 16 less a few for other
 *  GPU views (a molecule, a mesh). */
export const GPU_BUDGET = 12;

/** Longest a pane shows its skeleton after its context is restored. */
const FIRST_DRAW_MAX_MS = 1_000;

export interface TerminalGpu {
  /** On display: GPU renderer, its context live. */
  show(): void;
  /** Off display: the context stays live until another terminal needs the room. */
  hide(): void;
  /** The terminal is going: renderer and context released. */
  release(): void;
}

interface Slot {
  shown: boolean;
  /** Counted against the budget: its context is live, or on its way back. */
  live: boolean;
  /** No GPU renderer to be had; the DOM renderer draws it. */
  failed: boolean;
  lastShown: number;
  /** False when the context cannot be suspended; it then stays live. */
  suspend(): boolean;
  /** Make the renderer, or bring its context back. */
  resume(): void;
}

const slots = new Set<Slot>();
let clock = 0;
let scheduled = false;

/** After every terminal has heard of a switch: suspend the least recently
 *  shown off display until the terminals shown fit the budget, then bring
 *  those back. Suspending first keeps WebKit from taking a context itself. */
function settle(): void {
  scheduled = false;
  const live = [...slots].filter((s) => s.live);
  const wanted = [...slots].filter((s) => s.shown && !s.live && !s.failed);
  const idle = live.filter((s) => !s.shown).sort((a, b) => a.lastShown - b.lastShown);
  let over = live.length + wanted.length - GPU_BUDGET;
  for (const s of idle) {
    if (over <= 0) break;
    if (s.suspend()) over--;
  }
  for (const s of wanted) s.resume();
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(settle);
}

/** For the tests. */
export function resetTerminalGpu(): void {
  slots.clear();
  clock = 0;
  scheduled = false;
}

/**
 * `onPending`: true while the terminal's context is lost and it draws nothing,
 * false once the context is back and the terminal has drawn a frame with it.
 */
export function terminalGpu(
  term: Terminal,
  create: () => GpuAddon,
  onPending: (pending: boolean) => void = () => {},
): TerminalGpu {
  let addon: GpuAddon | null = null;
  let lose: WEBGL_lose_context | null = null;
  let canvas: HTMLCanvasElement | null = null;
  /** Where the context is: the browser says when it is lost and restored. */
  let context: "live" | "losing" | "lost" | "restoring" = "live";
  // Waiting for the first frame drawn with a restored context.
  let firstDraw: { dispose(): void } | null = null;
  let firstDrawTimer: ReturnType<typeof setTimeout> | undefined;
  const stopWaiting = () => {
    firstDraw?.dispose();
    firstDraw = null;
    clearTimeout(firstDrawTimer);
  };
  const restore = () => {
    if (context !== "lost" || !slot.live) return;
    context = "restoring";
    // Asynchronous: addon-webgl rebuilds its state on `webglcontextrestored`.
    lose?.restoreContext();
  };
  const onLost = () => {
    stopWaiting();
    context = "lost";
    onPending(true);
    // Wanted back already (shown again before the loss landed). After the
    // event: the browser allows a restore only once its listeners are done.
    if (slot.live) setTimeout(restore);
  };
  const onRestored = () => {
    context = "live";
    // Left again while the restore was on its way.
    if (!slot.live) {
      context = "losing";
      lose?.loseContext();
      return;
    }
    // addon-webgl handles this event first and asks for a redraw, which xterm
    // draws when the terminal is in view; the skeleton goes in that same frame.
    // A second at most, so nothing can leave it up for good.
    stopWaiting();
    const drawn = () => {
      stopWaiting();
      if (slot.live && addon) onPending(false);
    };
    firstDraw = term.onRender(drawn);
    firstDrawTimer = setTimeout(drawn, FIRST_DRAW_MAX_MS);
  };
  const release = () => {
    const held = addon;
    const ext = lose;
    const wasLive = context === "live";
    addon = null;
    lose = null;
    slot.live = false;
    slots.delete(slot);
    stopWaiting();
    canvas?.removeEventListener("webglcontextlost", onLost);
    canvas?.removeEventListener("webglcontextrestored", onRestored);
    canvas = null;
    // The DOM renderer, or nothing at all, draws from here on.
    onPending(false);
    if (!held) return;
    held.dispose();
    // Detaching the canvas leaves its context alive until it is collected,
    // still counted against the 16; addon-webgl only frees it itself from
    // 0.20.0-beta.326 (xtermjs/xterm.js#6069).
    if (wasLive) ext?.loseContext();
  };
  const make = () => {
    if (!term.element) return;
    const before = new Set(term.element.querySelectorAll("canvas"));
    try {
      const next = create();
      // addon-webgl gives up on a lost context after 3s and says so here. A
      // suspension is ours and will be restored; any other loss falls back.
      next.onContextLoss(() => {
        if (slot.live) release();
      });
      term.loadAddon(next);
      addon = next;
    } catch {
      // No WebGL here; the DOM renderer is already in place.
      slot.failed = true;
      return;
    }
    // The context the addon made; asking again returns it, not a new one.
    // The addon adds a 2D layer canvas too, usually first: asked for WebGL2
    // it answers null (it already has a 2D context), so the first canvas
    // that answers is the renderer's. Taking the first new canvas got the
    // layer, so no context was ever released or suspended.
    let gl: WebGL2RenderingContext | null = null;
    for (const c of term.element.querySelectorAll("canvas")) {
      if (before.has(c)) continue;
      gl = c.getContext("webgl2") as WebGL2RenderingContext | null;
      if (gl) {
        canvas = c;
        break;
      }
    }
    lose = gl?.getExtension("WEBGL_lose_context") ?? null;
    canvas?.addEventListener("webglcontextlost", onLost);
    canvas?.addEventListener("webglcontextrestored", onRestored);
    context = "live";
    slot.live = true;
  };
  const slot: Slot = {
    shown: false,
    live: false,
    failed: false,
    lastShown: 0,
    suspend() {
      if (!slot.live || !lose) return false;
      slot.live = false;
      if (context === "live") {
        context = "losing";
        lose.loseContext();
      }
      // Losing or lost already: nothing to do. Restoring: lost again when the
      // restore lands (onRestored).
      return true;
    },
    resume() {
      if (!addon) return make();
      slot.live = true;
      // Live, or losing (onLost brings it back), or restoring: nothing to do.
      restore();
    },
  };
  slots.add(slot);
  return {
    show() {
      slot.shown = true;
      slot.lastShown = ++clock;
      schedule();
    },
    hide() {
      slot.shown = false;
      schedule();
    },
    release,
  };
}

/**
 * A paused terminal (off display) still repaints every row on each scroll,
 * through its selection, and its DOM renderer measures every glyph doing so
 * (xtermjs/xterm.js#6208, open). Held back while paused instead: the resume
 * path already repaints a selection marked as needing it.
 */
export function deferPausedSelectionRepaint(term: Terminal): void {
  const service = (term as unknown as { _core?: { _renderService?: RenderServiceInternals } })._core
    ?._renderService;
  if (!service || typeof service.handleSelectionChanged !== "function" || !service._selectionState) return;
  const original = service.handleSelectionChanged.bind(service);
  service.handleSelectionChanged = (start, end, columnSelectMode) => {
    if (!service._isPaused) return original(start, end, columnSelectMode);
    Object.assign(service._selectionState, { start, end, columnSelectMode });
    service._needsSelectionRefresh = true;
    service._needsFullRefresh = true;
  };
}

/** xterm's RenderService, the fields the patch above reads (6.1.0 beta). */
interface RenderServiceInternals {
  _isPaused: boolean;
  _needsSelectionRefresh: boolean;
  _needsFullRefresh: boolean;
  _selectionState: { start: unknown; end: unknown; columnSelectMode: boolean };
  handleSelectionChanged(start: unknown, end: unknown, columnSelectMode: boolean): void;
}
