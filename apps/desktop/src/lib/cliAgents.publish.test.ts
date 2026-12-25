import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const publishAcpAgents = vi.fn(async (_agents: unknown) => {});
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("./tauri", () => ({
  isTauri: true,
  publishAcpAgents: (agents: unknown) => publishAcpAgents(agents),
}));

const { CLI_AGENTS, publishAcpAgentList, useDetectedAgents } = await import("./cliAgents");

const catalog = (id: string) => CLI_AGENTS.find((a) => a.id === id)!;

beforeEach(() => {
  window.localStorage.clear();
  invoke.mockReset();
  publishAcpAgents.mockClear();
});

describe("publishing the agents a web client may pick", () => {
  it("offers the installed catalog agents and the user's own commands, nothing stale", async () => {
    const codex = catalog("cli-codex");
    // Seeded directly: saving through acpAgents would publish on its own.
    window.localStorage.setItem(
      "ai4s.acp.agents.v1",
      JSON.stringify([
        // A catalog entry whose program has left the PATH.
        { id: "cli-codex", name: "Codex", command: codex.command, args: codex.args },
        // A user's entry that only re-runs a catalog command.
        { id: "my-codex", name: "My Codex", command: codex.command, args: codex.args },
        { id: "mine", name: "My agent", command: "my-agent", args: ["--acp"] },
      ]),
    );
    invoke.mockImplementation(async (cmd: string) => (cmd === "detect_commands" ? ["claude"] : undefined));

    // Re-probing is the path that publishes; it also resets the shared probe.
    await useDetectedAgents.getState().redetect();
    await vi.waitFor(() => expect(publishAcpAgents).toHaveBeenCalled());

    const claude = catalog("cli-claude-code");
    expect(publishAcpAgents).toHaveBeenLastCalledWith([
      { id: claude.id, name: claude.name, command: claude.command, args: claude.args },
      { id: "mine", name: "My agent", command: "my-agent", args: ["--acp"] },
    ]);
  });

  it("swallows a bridge failure", async () => {
    invoke.mockResolvedValue([]);
    publishAcpAgents.mockRejectedValueOnce(new Error("bridge down"));
    await useDetectedAgents.getState().redetect();
    await vi.waitFor(() => expect(publishAcpAgents).toHaveBeenCalledWith([]));
    // No unhandled rejection: a direct call returns nothing to await.
    expect(publishAcpAgentList()).toBeUndefined();
  });
});
