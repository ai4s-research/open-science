import type { ITerminalAddon, Terminal } from "@xterm/xterm";

/**
 * Many terminals on many Screens, and the WebView in between.
 *
 * WebKit keeps 16 WebGL contexts per page. One per terminal, every terminal
 * on every Screen held one, so past 16 the oldest were taken back and those
 * terminals fell to xterm's DOM renderer. A DOM terminal on a hidden Screen
 * that is still printing (an agent at work) repaints every row for every new
 * line, measuring each glyph against a box of width 0, which is never cached
 * (xtermjs/xterm.js#6208): a few of them held the main thread, and selecting
 * text in the terminal on display crawled.
 *
 * So the GPU renderer goes only to terminals on display, and is given back
 * when they leave it, and a hidden terminal leaves its selection repaint for
 * when it is shown again.
 */

interface GpuAddon extends ITerminalAddon {
  onContextLoss(listener: () => void): unknown;
}

export interface TerminalGpu {
  /** On display: GPU renderer, if the WebView has a context to give. */
  attach(): void;
  /** Off display: back to the DOM renderer, the context released. */
  release(): void;
}

export function terminalGpu(term: Terminal, create: () => GpuAddon): TerminalGpu {
  let addon: GpuAddon | null = null;
  let gl: WebGL2RenderingContext | null = null;
  const release = () => {
    const held = addon;
    const context = gl;
    addon = null;
    gl = null;
    if (!held) return;
    held.dispose();
    // Detaching the canvas leaves its context alive until it is collected,
    // still counted against the 16; addon-webgl only frees it itself from
    // 0.20.0-beta.326 (xtermjs/xterm.js#6069).
    context?.getExtension("WEBGL_lose_context")?.loseContext();
  };
  return {
    attach() {
      if (addon || !term.element) return;
      const before = new Set(term.element.querySelectorAll("canvas"));
      try {
        const next = create();
        next.onContextLoss(release);
        term.loadAddon(next);
        addon = next;
      } catch {
        // No WebGL here; the DOM renderer is already in place.
        return;
      }
      const canvas = [...term.element.querySelectorAll("canvas")].find((c) => !before.has(c));
      // The context the addon made; asking again returns it, not a new one.
      gl = (canvas?.getContext("webgl2") as WebGL2RenderingContext | null | undefined) ?? null;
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
