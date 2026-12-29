/**
 * A synchronized update reaches xterm whole.
 *
 * A program wraps a frame in `CSI ?2026h` and `CSI ?2026l` (DEC mode 2026) so
 * the terminal shows it at once. xterm holds its drawing for a second at
 * most; a large update that takes longer to arrive, as over a phone's link,
 * is then drawn as it comes. agy answers every resize by clearing the
 * scrollback and printing its whole conversation again in one such update,
 * and a phone resizes the terminal each time its keyboard opens or closes:
 * the view ran through the conversation from its first line, and a touch on
 * the way left it up there.
 *
 * So while an update is open, the output after the last one that closed is
 * held, and written in one piece once it closes. From the last close, not
 * from the open: agy clears the screen just before it opens its update, and
 * that clear written alone left the screen blank all the while. An update
 * never closed (its program died) is written after `maxMs` as it is.
 */

const BEGIN = "\x1b[?2026h";
const END = "\x1b[?2026l";

/** Longer than a large update takes over a slow link, short enough that a
 *  program which never closes one does not look frozen. */
export const HOLD_MAX_MS = 3_000;

export function holdSynchronizedUpdates(write: (text: string) => void, maxMs = HOLD_MAX_MS) {
  let held = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const flush = () => {
    stopTimer();
    const text = held;
    held = "";
    if (text) write(text);
  };
  return {
    push(chunk: string) {
      held += chunk;
      const end = held.lastIndexOf(END);
      const closed = end < 0 ? 0 : end + END.length;
      if (!held.includes(BEGIN, closed)) return flush();
      if (closed > 0) {
        // Up to the last close is complete; a new hold starts after it.
        write(held.slice(0, closed));
        held = held.slice(closed);
        stopTimer();
      }
      timer ??= setTimeout(flush, maxMs);
    },
    /** Writes what is held now: the program is gone. */
    flush,
    /** Forgets what is held: the terminal starts over. */
    drop() {
      stopTimer();
      held = "";
    },
  };
}
