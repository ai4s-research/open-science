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
 * survives the suspension; only a loss we did not ask for, on display, falls
 * back to the DOM renderer.
 */

interface GpuAddon extends ITerminalAddon {
  onContextLoss(listener: () => void): unknown;
}

/** Live contexts terminals may hold at once: WebKit's 16 less a few for other
 *  GPU views (a molecule, a mesh). */
export const GPU_BUDGET = 12;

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
  live: boolean;
  lastShown: number;
  /** False when the context cannot be suspended; it then stays live. */
  suspend(): boolean;
}

const slots = new Set<Slot>();
let clock = 0;

/** Suspend the least recently shown live contexts off display until the live
 *  ones fit the budget. */
function makeRoom(): void {
  const live = [...slots].filter((s) => s.live);
  const idle = live.filter((s) => !s.shown).sort((a, b) => a.lastShown - b.lastShown);
  let over = live.length - GPU_BUDGET;
  for (const s of idle) {
    if (over <= 0) break;
    if (s.suspend()) over--;
  }
}

/** For the tests. */
export function resetTerminalGpu(): void {
  slots.clear();
  clock = 0;
}

export function terminalGpu(term: Terminal, create: () => GpuAddon): TerminalGpu {
  let addon: GpuAddon | null = null;
  let lose: WEBGL_lose_context | null = null;
  const slot: Slot = {
    shown: false,
    live: false,
    lastShown: 0,
    suspend() {
      if (!slot.live || !lose) return false;
      slot.live = false;
      lose.loseContext();
      return true;
    },
  };
  const release = () => {
    const held = addon;
    const ext = lose;
    const wasLive = slot.live;
    addon = null;
    lose = null;
    slot.live = false;
    slots.delete(slot);
    if (!held) return;
    held.dispose();
    // Detaching the canvas leaves its context alive until it is collected,
    // still counted against the 16; addon-webgl only frees it itself from
    // 0.20.0-beta.326 (xtermjs/xterm.js#6069).
    if (wasLive) ext?.loseContext();
  };
  return {
    show() {
      slot.shown = true;
      slot.lastShown = ++clock;
      if (addon) {
        if (slot.live) return;
        slot.live = true;
        makeRoom();
        // Asynchronous: addon-webgl rebuilds its state on `webglcontextrestored`.
        lose?.restoreContext();
        return;
      }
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
        if (gl) break;
      }
      lose = gl?.getExtension("WEBGL_lose_context") ?? null;
      slots.add(slot);
      slot.live = true;
      makeRoom();
    },
    hide() {
      slot.shown = false;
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
