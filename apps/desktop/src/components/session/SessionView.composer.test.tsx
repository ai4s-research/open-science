import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { SessionView } from "./SessionView";
import { makeLeaf, useLayoutStore } from "@/lib/layout";
import { useRuntimeStore } from "@/lib/runtime";

// COPYCAT RULE: both stores are module-global — restore what this file found.
const RUNTIME = useRuntimeStore.getState();
const LAYOUT = useLayoutStore.getState();
afterEach(() => {
  useRuntimeStore.setState(RUNTIME, true);
  useLayoutStore.setState(LAYOUT, true);
});

async function renderAcpTurn(queued = false) {
  const leaf = makeLeaf("ses_acp");
  useLayoutStore.setState({
    groups: [{ id: "screen-a", name: "", tree: leaf, focusedLeafId: leaf.id, zoomedLeafId: null }],
    activeGroupId: "screen-a",
    tree: leaf,
    focusedLeafId: leaf.id,
    zoomedLeafId: null,
    ephemeralGroupId: null,
  });
  useRuntimeStore.setState({
    status: "ready",
    currentId: "ses_acp",
    sessions: [{ id: "ses_acp", title: "Claude", directory: "/ws" }],
    acpSessions: { ses_acp: { agentId: "cli-claude-code", title: "Claude", directory: "/ws" } },
    threads: {
      ses_acp: {
        loaded: true,
        blocks: [{ kind: "user", text: "First" }],
        index: {},
      },
    },
    sendingSessions: { ses_acp: true },
    runningSessions: { ses_acp: true },
    queuedPrompts: queued ? { ses_acp: [{ id: "q1", text: "Waiting" }] } : {},
  });
  await act(async () => {
    render(
      <MemoryRouter>
        <SessionView sessionId="ses_acp" leafId={leaf.id} focused />
      </MemoryRouter>,
    );
  });
}

describe("composer during an ACP turn", () => {
  it("stays live and queues Enter instead of locking the whole turn", async () => {
    await renderAcpTurn();
    const input = screen.getByLabelText("Ask anything");
    fireEvent.change(input, { target: { value: "After this" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useRuntimeStore.getState().queuedPrompts["ses_acp"]?.map((q) => q.text)).toEqual([
      "After this",
    ]);
  });

  it("queues Cmd/Ctrl+Enter too, since ACP cannot steer mid-turn", async () => {
    await renderAcpTurn();
    const input = screen.getByLabelText("Ask anything");
    fireEvent.change(input, { target: { value: "After this" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(useRuntimeStore.getState().queuedPrompts["ses_acp"]?.map((q) => q.text)).toEqual([
      "After this",
    ]);
  });

  it("withholds the mid-turn steer button on a queued message", async () => {
    await renderAcpTurn(true);
    expect(screen.queryByLabelText("Steer in now")).toBeNull();
    expect(screen.getByLabelText("Remove queued message")).toBeInTheDocument();
  });
});
