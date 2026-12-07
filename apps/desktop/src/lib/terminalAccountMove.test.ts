import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalProbe } from "./layout";
import { agentsOffAccount, moveToAccount } from "./terminalAccountMove";

const invoke = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

/** What the terminals report: the live ones only, whatever the layout keeps. */
const report: Record<string, TerminalProbe> = {
  p1: { cwd: "/w", agent: { kind: "claude", sessionId: "s-own" } },
  p2: { cwd: "/w", agent: { kind: "claude", sessionId: "s-a", accountHome: "/a/home" } },
  p3: { cwd: "/w", agent: { kind: "codex", sessionId: "c-own" } },
  p4: { cwd: "/w", agent: null },
};

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (command: unknown) => (command === "terminal_probe" ? report : undefined));
});

describe("moving terminals' agents to the chosen account", () => {
  it("finds the agent running as another account, and only that agent", async () => {
    expect(await agentsOffAccount("claude", "/a/home")).toEqual([{ id: "p1", sessionId: "s-own" }]);
    expect(await agentsOffAccount("claude", null)).toEqual([{ id: "p2", sessionId: "s-a" }]);
    expect(await agentsOffAccount("codex", "/c/home")).toEqual([{ id: "p3", sessionId: "c-own" }]);
    expect(await agentsOffAccount("codex", null)).toEqual([]);
  });

  it("restarts each with its resume command as the new account", async () => {
    const failed = await moveToAccount("claude", [{ id: "p1", sessionId: "s1" }], "/b/home");
    expect(failed).toEqual([]);
    const [command, args] = invoke.mock.calls[0] as [string, { id: string; sessionId: string; command: string }];
    expect(command).toBe("terminal_restart_agent");
    expect(args.id).toBe("p1");
    expect(args.sessionId).toBe("s1");
    expect(args.command).toMatch(/CLAUDE_CONFIG_DIR='\/b\/home' claude --resume s1$/);
  });

  it("back to the own sign-in resumes by the plain name, which the shell routes", async () => {
    await moveToAccount("codex", [{ id: "p3", sessionId: "c1" }], null);
    expect((invoke.mock.calls[0][1] as { command: string }).command).toBe("codex resume c1");
  });

  it("says which could not be restarted, and why", async () => {
    invoke.mockRejectedValueOnce("the terminal has closed");
    const failed = await moveToAccount("claude", [{ id: "p9", sessionId: "s9" }], "/b/home");
    expect(failed).toEqual([{ id: "p9", error: "the terminal has closed" }]);
  });
});
