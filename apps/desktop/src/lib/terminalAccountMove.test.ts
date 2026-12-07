import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalProbe } from "./layout";
import { useToastStore } from "./toast";
import { afterClaudeSwitch, afterCodexSwitch, restartCodex, restartHere, useCodexNotices, useSwitchReview } from "./terminalAccountMove";

const invoke = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

/** What the terminals report: the live ones only, whatever the layout keeps. */
let report: Record<string, TerminalProbe> = {};
const respawned = () =>
  invoke.mock.calls.filter(([c]) => c === "terminal_respawn").map(([, a]) => a as { id: string; command: string });

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (command: unknown) => (command === "terminal_probe" ? report : undefined));
  useToastStore.setState({ toasts: [] });
  useSwitchReview.setState({ review: null });
  useCodexNotices.setState({}, true);
  report = {
    p1: { cwd: "/w", agent: { kind: "claude", sessionId: "s-own" } },
    p2: { cwd: "/w", agent: { kind: "claude", sessionId: "s-a", accountHome: "/a" } },
    p3: { cwd: "/w", agent: { kind: "claude", sessionId: "s-c", accountHome: "/c" } },
    p4: { cwd: "/w", agent: { kind: "codex", sessionId: "x-own" } },
    p5: { cwd: "/w", agent: { kind: "codex", sessionId: "x-b", accountHome: "/xb" } },
  };
});

const switchClaude = (policy: "ask" | "restart" | "keep") =>
  afterClaudeSwitch({ previousHome: null, nextHome: "/a", nextLabel: "a@x", policy });

describe("a Claude Code switch, as Orca", () => {
  it("never restart: nothing", async () => {
    await switchClaude("keep");
    expect(respawned()).toEqual([]);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("always restart: each session on the account left, in a new shell resuming it", async () => {
    await switchClaude("restart");
    await vi.waitFor(() => expect(respawned()).toEqual([{ id: "p1", command: "claude --resume s-own" }]));
    const [t] = useToastStore.getState().toasts;
    expect(t.message).toBe("Restarting 1 Claude session on a@x");
    // One on yet another account is not moved, only offered for review.
    expect(t.detail).toBe("1 other session wasn't moved.");
    t.actions![0].run();
    expect(useSwitchReview.getState().review?.panes.map((p) => p.id)).toEqual(["p3"]);
  });

  it("restart idle sessions: none can be known idle, so all stay, with Restart now", async () => {
    await switchClaude("ask");
    expect(respawned()).toEqual([]);
    const [t] = useToastStore.getState().toasts;
    expect(t.message).toBe("Switched to a@x");
    expect(t.detail).toBe("1 session is working and stayed running. 1 other session wasn't moved.");
    expect(t.persist).toBe(true);
    expect(t.actions!.map((a) => a.label)).toEqual(["Restart now", "Review"]);
    t.actions![0].run();
    await vi.waitFor(() => expect(respawned()).toEqual([{ id: "p1", command: "claude --resume s-own" }]));
  });

  it("nothing on the account left: nothing to say", async () => {
    await afterClaudeSwitch({ previousHome: "/z", nextHome: "/a", nextLabel: "a@x", policy: "ask" });
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});

describe("a Codex switch, as Orca", () => {
  it("marks each pane whose Codex runs as another account, and restarts one only when asked", async () => {
    await afterCodexSwitch({ nextHome: "/xb", nextLabel: "b@x", labelOf: (h) => (h ? h : "own") });
    expect(Object.keys(useCodexNotices.getState())).toEqual(["p4"]);
    expect(useCodexNotices.getState().p4).toMatchObject({ previous: "own", next: "b@x" });
    expect(respawned()).toEqual([]);
    await restartCodex("p4");
    expect(respawned()).toEqual([{ id: "p4", command: "codex resume x-own" }]);
    expect(useCodexNotices.getState()).toEqual({});
  });
});

describe("restarting a terminal in one click", () => {
  it("starts a new shell in the pane and resumes the agent that ran there", async () => {
    await restartHere("p9", { kind: "agy", sessionId: "5f649300-ca77-4a44-8aea-3afb2ee0f13f" });
    await restartHere("p8", { kind: "claude", sessionId: "s1" });
    await restartHere("p7");
    expect(respawned()).toEqual([
      { id: "p9", command: "agy --conversation 5f649300-ca77-4a44-8aea-3afb2ee0f13f" },
      { id: "p8", command: "claude --resume s1" },
      { id: "p7", command: "" },
    ]);
  });
});
