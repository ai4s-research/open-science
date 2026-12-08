import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { insertLeaf, makeContentLeaf, makeLeaf, useLayoutStore } from "@/lib/layout";
import { resetParkedDrafts } from "@/lib/composerStash";
import { MobileScreenBar } from "./MobileScreenBar";

const conversation = makeLeaf("session-a");
const shell = makeContentLeaf({ kind: "terminal", name: "build" });
const notes = makeContentLeaf({ kind: "terminal", name: "notes" });
const split = insertLeaf(conversation, conversation.id, "right", shell);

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

describe("MobileScreenBar (phone)", () => {
  it("names the pane on display and the Screen it is in, in one bar", () => {
    bar();
    expect(title()).toHaveTextContent("build");
    expect(title()).toHaveTextContent("Analysis");
    // Words only: the room goes to the name.
    expect(title().querySelector("svg.lucide-terminal")).toBeNull();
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

  it("opens the pane's own menu from ⋯", async () => {
    const target = document.createElement("div");
    const onMenu = vi.fn();
    target.addEventListener("contextmenu", onMenu);
    bar(target);
    await userEvent.click(screen.getByRole("button", { name: "Session actions" }));
    expect(onMenu).toHaveBeenCalledTimes(1);
  });
});
