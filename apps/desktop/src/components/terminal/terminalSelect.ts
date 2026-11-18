/**
 * Keeps the input method out of a mouse selection.
 *
 * While a field takes text, WebKit on macOS hands every mouse event to the
 * input method first, and the system's Chinese and Japanese ones answer each
 * by asking the page which character is under the pointer
 * (`characterIndexForPoint`), a round trip to the page that the event waits
 * on. Over a terminal, its canvas has no text there, and the page walks the
 * document for the nearest character. Dragging a selection queued one such
 * walk per move, and the selection crawled behind the pointer (2026-11-18,
 * sampled: 80% of the page's work during a drag was that lookup).
 *
 * xterm's text field is what takes text, so it lets go once a press starts
 * to drag, and takes the keyboard back on release.
 */
export function keepInputMethodOutOfDrags(
  container: HTMLElement,
  textarea: HTMLTextAreaElement,
  focus: () => void,
): () => void {
  let start: { x: number; y: number } | null = null;
  let released = false;
  const onMove = (e: PointerEvent) => {
    if (!start || released || Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_SLOP_PX) return;
    if (document.activeElement !== textarea) return;
    released = true;
    textarea.blur();
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onUp, true);
    start = null;
    if (released) focus();
    released = false;
  };
  const onDown = (e: PointerEvent) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY };
    released = false;
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
  };
  container.addEventListener("pointerdown", onDown, true);
  return () => {
    container.removeEventListener("pointerdown", onDown, true);
    onUp();
  };
}

/** Movement that makes a press a drag rather than a click. */
const DRAG_SLOP_PX = 3;
