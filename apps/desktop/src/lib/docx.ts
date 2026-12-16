// A docx link goes wherever the file says. As a plain <a href> in the app
// window, a `javascript:` target would run in the app and a web address would
// take the window away from the app. So the window never follows one: a web
// link opens in the browser, a bookmark scrolls within the document, and any
// other target does nothing.
import { openExternal } from "@/lib/tauri";

/** Takes the href off every link docx-preview rendered into `page` and handles
 *  the clicks itself. Returns what removes the handler. */
export function holdLinks(page: HTMLElement): () => void {
  for (const a of page.querySelectorAll("a[href]")) {
    a.setAttribute("data-href", a.getAttribute("href") ?? "");
    a.removeAttribute("href");
  }
  const onClick = (e: MouseEvent) => {
    const href = (e.target as Element | null)?.closest?.("a[data-href]")?.getAttribute("data-href");
    if (!href) return;
    if (href.startsWith("#")) {
      // Bookmarks are spans with the bookmark's name as id, in the same root.
      const root = page.getRootNode() as Document | ShadowRoot;
      root.getElementById(href.slice(1))?.scrollIntoView({ block: "start" });
    } else if (/^https?:\/\//i.test(href)) {
      void openExternal(href);
    }
  };
  page.addEventListener("click", onClick);
  return () => page.removeEventListener("click", onClick);
}
