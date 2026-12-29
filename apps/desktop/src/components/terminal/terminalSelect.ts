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
