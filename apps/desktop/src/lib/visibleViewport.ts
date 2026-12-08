/**
 * Web client: keep the app inside the part of the page a phone actually shows.
 *
 * `100vh` on a phone is the height with the address bar HIDDEN, so a shell
 * that tall overran the screen: its top scrolled under the address bar and its
 * bottom (the composer) fell below the screen. The on-screen keyboard is worse:
 * it covers the page without resizing it, hiding whatever input is at the bottom.
 *
 * The visual viewport is exactly what is visible, keyboard excluded. Its height
 * and offset go to `--vv-height` / `--vv-top`, which `.app-viewport` (the shell,
 * and the sign-in page) is pinned to, so the whole app moves up with the
 * keyboard instead of being covered by it. When the visible part shrinks, the
 * field being typed in is scrolled back into it.
 *
 * iOS Safari also zooms the page onto any field whose text is under 16 px as it
 * takes focus, and the app's inputs and the terminal's hidden textarea all are.
 * The zoom stays after the keyboard goes, so the page was left magnified and
 * wider than the screen, and the pinned shell no longer matched what was
 * visible. `maximum-scale=1` stops that automatic zoom; iOS still lets the
 * user pinch.
 */
export function installVisibleViewport(): void {
  const vv = typeof window === "undefined" ? undefined : window.visualViewport;
  if (!vv) return;
  if (isAppleTouch()) stopFocusZoom();
  const root = document.documentElement;
  let height = vv.height;
  const update = () => {
    root.style.setProperty("--vv-height", `${vv.height}px`);
    root.style.setProperty("--vv-top", `${vv.offsetTop}px`);
    if (vv.height < height) revealFocusedField();
    height = vv.height;
  };
  update();
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
}

/** iPhone, iPad, or an iPad that reports itself as a Mac. */
function isAppleTouch(): boolean {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

function stopFocusZoom(): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (meta && !meta.content.includes("maximum-scale")) meta.content += ", maximum-scale=1";
}

/** Bring the focused text field back into view once the keyboard has taken its
 *  room. The terminal's textarea is left alone: it is a hidden stand-in at the
 *  cursor, and the terminal refits to the new height on its own. */
function revealFocusedField(): void {
  const el = document.activeElement;
  const typing =
    el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable);
  if (!typing || el.closest(".xterm")) return;
  // After the shell has been laid out at its new height.
  requestAnimationFrame(() => el.scrollIntoView({ block: "nearest" }));
}
