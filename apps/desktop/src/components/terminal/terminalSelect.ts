import type { Terminal } from "@xterm/xterm";

/**
 * Keeps the input method out of a mouse selection.
 *
 * While a field takes text, WebKit on macOS hands every mouse event to the
 * input method first and passes it on to the page only once the input method
 * answers. The system's and third party Chinese input methods (WeType here)
 * answer each by asking the page which character is under the pointer
 * (`characterIndexForPoint`), a round trip to the page that the event waits
 * on. Dragging a selection queued one such trip per move, and the highlight
 * stuck behind the pointer (2026-11-18: smooth with the ABC layout, stuck
 * with WeType; a screen recording showed it frozen at a spot the pointer had
 * left a second before).
 *
 * xterm's text field is what takes text, so it lets go as soon as the left
 * button goes down (after xterm's own press handler, which focuses it), and
 * takes the keyboard back on release. Waiting for the first move is too late:
 * that move is itself stuck behind the input method.
 *
 * The terminal keeps the user's focus all the while, so a program that asked
 * for focus reports must not hear of it: `ownFocusChange` is true while xterm
 * reports this letting go and taking back. Told, Codex dropped every click,
 * a press, focus lost, focus back, a release, and its links did nothing.
 */
export function keepInputMethodOutOfDrags(
  container: HTMLElement,
  textarea: HTMLTextAreaElement,
  focus: () => void,
): { dispose: () => void; ownFocusChange: () => boolean } {
  let pressed = false;
  let released = false;
  let own = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // xterm reports a focus change from inside the blur or focus that makes it.
  const quietly = (change: () => void) => {
    own = true;
    try {
      change();
    } finally {
      own = false;
    }
  };
  const release = () => {
    if (!pressed || document.activeElement !== textarea) return;
    released = true;
    quietly(() => textarea.blur());
  };
  const onUp = () => {
    window.removeEventListener("mousedown", release);
    window.removeEventListener("pointermove", release, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onUp, true);
    clearTimeout(timer);
    pressed = false;
    if (released) quietly(focus);
    released = false;
  };
  const onDown = (e: PointerEvent) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    pressed = true;
    released = false;
    // Bubbling mousedown on window runs after xterm's handlers; the timer
    // covers a press whose mousedown xterm stops from bubbling.
    window.addEventListener("mousedown", release);
    timer = setTimeout(release, 0);
    // Anything that focuses the field again mid-drag is undone on the next move.
    window.addEventListener("pointermove", release, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
  };
  container.addEventListener("pointerdown", onDown, true);
  return {
    dispose: () => {
      container.removeEventListener("pointerdown", onDown, true);
      onUp();
    },
    ownFocusChange: () => own,
  };
}

/** xterm's mouse buttons (`CoreMouseButton` in xterm 6.1.0 beta). */
const MOUSE_RIGHT = 2;
const MOUSE_NONE = 3;
const MOUSE_WHEEL = 4;

/** xterm internals patched by `keepSelectionInMouseApps` (pinned by unit tests). */
interface MouseSelectionInternals {
  coreService?: {
    triggerDataEvent(data: string, wasFromUserInput?: boolean): void;
  };
  _mouseService?: {
    _triggerMouseEvent(event: { button: number; action: number }): boolean;
  };
  _selectionService?: {
    shouldForceSelection(event: MouseEvent): boolean;
    rightClickSelect(event: MouseEvent): void;
  };
}

/**
 * Makes native terminal selection usable in programs that enable SGR all-motion
 * mouse reporting (`CSI ?1000h ?1002h ?1003h ?1006h`, such as Codex and pi).
 *
 * Without this, forcing a selection in xterm 6.1 fails in three ways:
 * - Every pointer hover (`?1003h`, `MOUSE_NONE`) and wheel tick (`MOUSE_WHEEL`)
 *   is sent through `coreService.triggerDataEvent(encoded, true)`, which fires
 *   `onUserInput` and immediately clears the selection the moment the pointer
 *   moves a single cell after release.
 * - Right-clicking to open the pane's Copy menu sends `MOUSE_RIGHT` through
 *   `onUserInput` (clearing the selection before the menu opens), and macOS
 *   xterm's `rightClickSelectsWord` then replaces it with the word under the
 *   pointer.
 * - On macOS xterm only accepts Option+drag to bypass mouse tracking, ignoring
 *   Shift+drag (the convention in Ghostty, Kitty, Alacritty, WezTerm and tmux).
 *
 * Call right after `term.open(...)`, once xterm has built its mouse and
 * selection services.
 */
export function keepSelectionInMouseApps(term: Terminal, isMac: boolean): void {
  const core = (term as unknown as { _core?: MouseSelectionInternals })._core;
  const mouse = core?._mouseService;
  const coreService = core?.coreService;
  const selection = core?._selectionService;

  if (
    mouse &&
    coreService &&
    typeof mouse._triggerMouseEvent === "function" &&
    typeof coreService.triggerDataEvent === "function"
  ) {
    const origTrigger = mouse._triggerMouseEvent.bind(mouse);
    const origData = coreService.triggerDataEvent.bind(coreService);
    let nonClearing = false;
    coreService.triggerDataEvent = (data, wasFromUserInput) =>
      origData(data, nonClearing ? false : wasFromUserInput);
    mouse._triggerMouseEvent = (event) => {
      // Right-clicking with a selection opens OSD's Copy menu; keep the click
      // out of the program and leave the selection intact.
      if (event.button === MOUSE_RIGHT && term.hasSelection()) return false;
      if (event.button !== MOUSE_NONE && event.button !== MOUSE_WHEEL) return origTrigger(event);
      nonClearing = true;
      try {
        return origTrigger(event);
      } finally {
        nonClearing = false;
      }
    };
  }

  if (selection && typeof selection.rightClickSelect === "function") {
    const origRightClick = selection.rightClickSelect.bind(selection);
    selection.rightClickSelect = (event) => {
      // Never replace an existing selection when right-clicking to open Copy.
      if (term.hasSelection()) return;
      origRightClick(event);
    };
  }

  if (isMac && selection && typeof selection.shouldForceSelection === "function") {
    const origForce = selection.shouldForceSelection.bind(selection);
    selection.shouldForceSelection = (event) =>
      origForce(event) || (event.button === 0 && (event.altKey || event.shiftKey));
  }
}

/** Max base64 length accepted from OSC 52 (~1.1 MiB decoded UTF-8). */
const OSC52_MAX_ENCODED_LEN = 1_500_000;
const BASE64_BODY = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decodes the base64 payload of an OSC 52 clipboard write as UTF-8, or null
 *  if empty, oversized, or malformed. */
export function decodeOsc52Text(payload: string): string | null {
  const clean = payload.replace(/\s+/g, "");
  if (!clean || clean.length > OSC52_MAX_ENCODED_LEN || clean.length % 4 === 1 || !BASE64_BODY.test(clean)) {
    return null;
  }
  const padded = clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4));
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Handles OSC 52 clipboard writes (`ESC ] 52 ; <selection> ; <base64> BEL/ST`)
 * so TUIs running over SSH, inside tmux, or falling back to OSC 52 (Codex, pi)
 * write straight to the system clipboard.
 *
 * Clipboard read queries (`?`) are always ignored so a remote program cannot
 * read the user's clipboard. Writes are accepted only while `allow()` holds
 * (the pane is visible and controlled by this view).
 */
export function registerOsc52Clipboard(
  term: Terminal,
  write: (text: string) => void | Promise<void>,
  allow: () => boolean,
): { dispose: () => void } {
  const disposable = term.parser?.registerOscHandler?.(52, (data) => {
    const sep = data.indexOf(";");
    if (sep < 0) return true;
    const payload = data.slice(sep + 1);
    if (!payload || payload === "?" || !allow()) return true;
    const text = decodeOsc52Text(payload);
    if (text !== null) void Promise.resolve(write(text)).catch(() => undefined);
    return true;
  });
  return { dispose: () => disposable?.dispose() };
}
