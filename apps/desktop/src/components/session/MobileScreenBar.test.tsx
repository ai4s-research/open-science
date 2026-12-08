import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { insertLeaf, makeContentLeaf, makeLeaf, useLayoutStore } from "@/lib/layout";
import { resetParkedDrafts } from "@/lib/composerStash";
import { MobileScreenBar } from "./MobileScreenBar";

const conversation = makeLeaf("session-a");
const shell = makeContentLeaf({ kind: "terminal", name: "build" });
const notes = makeContentLeaf({ kind: "terminal", name: "notes" });
const split = insertLeaf(conversation, conversation.id, "right", shell);

// jsdom has no PointerEvent: without one the coordinates of a swipe are lost.
if (typeof window.PointerEvent === "undefined") {
  window.PointerEvent = class extends MouseEvent {} as unknown as typeof PointerEvent;
}

beforeEach(() => {
  resetParkedDrafts();
  useLayoutStore.setState({
    groups: [
      { id: "screen-a", name: "Analysis", tree: split, focusedLeafId: shell.id, zoomedLeafId: null },
      { id: "screen-b", name: "Results", tree: notes, focusedLeafId: notes.id, zoomedLeafId: null },
    ],
    activeGroupId: "screen-a",
    tree: split,
    focusedLeafId: shell.id,
    zoomedLeafId: null,
    ephemeralGroupId: null,
  });
});

function bar(target: HTMLElement | null = null) {
  return render(<MobileScreenBar onToolSlot={() => {}} paneMenuTarget={() => target} />);
}

const title = () => screen.getByRole("button", { name: "Switch screen" });

function swipe(el: HTMLElement, dx: number) {
  fireEvent.pointerDown(el, { clientX: 200, clientY: 20 });
  fireEvent.pointerMove(el, { clientX: 200 + dx, clientY: 22 });
  fireEvent.pointerUp(el, { clientX: 200 + dx, clientY: 22 });
  fireEvent.click(el);
}

describe("MobileScreenBar (phone)", () => {
  it("names the pane on display and the Screen it is in, in one bar", () => {
    bar();
    expect(title()).toHaveTextContent("build");
    expect(title()).toHaveTextContent("Analysis");
  });

  it("opens a sheet of every Screen and its panes, and a tap shows that pane", async () => {
    bar();
    await userEvent.click(title());
    const sheet = screen.getByRole("dialog", { name: "Switch screen" });
    expect(within(sheet).getByText("Analysis")).toBeInTheDocument();
    expect(within(sheet).getByText("Results")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: /build/ })).toHaveAttribute("aria-current", "true");

    await userEvent.click(within(sheet).getByRole("button", { name: /notes/ }));
    const st = useLayoutStore.getState();
    expect(st.activeGroupId).toBe("screen-b");
    expect(st.focusedLeafId).toBe(notes.id);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("walks to the neighbouring pane on a sideways swipe, across Screens, without opening the sheet", () => {
    bar();
    swipe(title(), -80);
    expect(useLayoutStore.getState().activeGroupId).toBe("screen-b");
    expect(useLayoutStore.getState().focusedLeafId).toBe(notes.id);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    swipe(title(), 80);
    expect(useLayoutStore.getState().activeGroupId).toBe("screen-a");
    expect(useLayoutStore.getState().focusedLeafId).toBe(shell.id);

    swipe(title(), 80);
    expect(useLayoutStore.getState().focusedLeafId).toBe(conversation.id);
  });

  it("opens the pane's own menu from ⋯", async () => {
    const target = document.createElement("div");
    const onMenu = vi.fn();
    target.addEventListener("contextmenu", onMenu);
    bar(target);
    await userEvent.click(screen.getByRole("button", { name: "Session actions" }));
    expect(onMenu).toHaveBeenCalledTimes(1);
  });
});
