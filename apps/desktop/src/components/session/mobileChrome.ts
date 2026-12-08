import { createContext } from "react";

/**
 * Where a pane on a phone puts the tools its own header row would hold. The
 * phone has one bar for everything (MobileScreenBar); a pane that finds this
 * slot hides its header and renders its tools there instead.
 */
export const MobileToolSlot = createContext<HTMLElement | null>(null);

/** A pane's own menu (rename, close…) is the right-click menu on the element
 *  carrying this attribute; the phone bar's ⋯ opens it. */
export const PANE_MENU_ATTR = "data-pane-menu";
