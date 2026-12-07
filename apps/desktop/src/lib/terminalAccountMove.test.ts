import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeContentLeaf, useLayoutStore, type PaneNode, type TerminalAgent } from "./layout";
import { claudeOffAccount, moveClaudeToAccount } from "./terminalAccountMove";

const invoke = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const claude = (sessionId: string, extra: Partial<TerminalAgent> = {}): TerminalAgent => ({
  kind: "claude",
  sessionId,
  running: true,
  ...extra,
});

function terminals(...agents: (TerminalAgent | undefined)[]) {
  const panes = agents.map((agent) => makeContentLeaf({ kind: "terminal", agent }));
  const tree: PaneNode = { kind: "split", id: "s", dir: "row", sizes: panes.map(() => 1 / panes.length), children: panes };
  useLayoutStore.setState({
    groups: [{ id: "g", name: "", tree, focusedLeafId: panes[0].id, zoomedLeafId: null }],
  });
  return panes.map((p) => p.id);
}

beforeEach(() => invoke.mockClear());

describe("moving terminals' Claude Code to the chosen account", () => {
  it("finds the Claude Code running as another account, and only that", () => {
    const [own, acct, done, codex] = terminals(
      claude("s-own"),
      claude("s-acct", { accountHome: "/a/home" }),
      claude("s-done", { running: false }),
      { kind: "codex", sessionId: "c", running: true },
    );
    expect(claudeOffAccount("/a/home").map((r) => r.leafId)).toEqual([own]);
    expect(claudeOffAccount(null).map((r) => r.leafId)).toEqual([acct]);
    expect(claudeOffAccount("/b/home").map((r) => r.leafId)).toEqual([own, acct]);
    void done;
    void codex;
  });

  it("stops each and resumes its conversation as the new account", async () => {
    const [id] = terminals(claude("s1"));
    const failed = await moveClaudeToAccount(claudeOffAccount("/b/home"), "/b/home");

    expect(failed).toEqual([]);
    expect(invoke.mock.calls[0]).toEqual(["terminal_stop_agent", { id, sessionId: "s1" }]);
    const [command, args] = invoke.mock.calls[1] as [string, { id: string; data: string }];
    expect(command).toBe("terminal_write");
    expect(args.data).toMatch(/CLAUDE_CONFIG_DIR='\/b\/home' claude --resume s1\r$/);
  });

  it("back to the own sign-in resumes with plain claude", async () => {
    terminals(claude("s1", { accountHome: "/a/home" }));
    await moveClaudeToAccount(claudeOffAccount(null), null);
    expect((invoke.mock.calls[1][1] as { data: string }).data).toBe("claude --resume s1\r");
  });

  it("types nothing where the stop failed", async () => {
    terminals(claude("s1"));
    invoke.mockRejectedValueOnce("another session is running there now");
    const failed = await moveClaudeToAccount(claudeOffAccount("/b/home"), "/b/home");
    expect(failed).toEqual([expect.objectContaining({ error: "another session is running there now" })]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
