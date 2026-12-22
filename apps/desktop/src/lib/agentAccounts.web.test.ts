import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./tauri", () => ({ isTauri: false }));
vi.mock("./webMode", () => ({ isGatewayWeb: true, gatewayGet: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("the web client must not use Tauri IPC");
  },
}));

const { useAccountsStore } = await import("./agentAccounts");
const { gatewayGet } = await import("./webMode");
const { setWebAcpAgents } = await import("./acpAgents");
const get = vi.mocked(gatewayGet);

beforeEach(() => {
  get.mockReset();
  useAccountsStore.setState({ byKind: {} });
  setWebAcpAgents([{ id: "cli-claude-code", name: "Claude Code" }]);
});

describe("accounts in the web client", () => {
  it("are listed by the gateway, with the label standing in for the identity", async () => {
    get.mockResolvedValue({
      accounts: {
        claude: [{ id: "acct-1", label: "erin@example.com" }, { id: "acct-2" }, { id: "" }, { label: "no id" }],
      },
    });
    await useAccountsStore.getState().load("claude");
    expect(get).toHaveBeenCalledWith("/v1/acp/agents");
    expect(useAccountsStore.getState().byKind.claude).toEqual({
      default: null,
      accounts: [
        { id: "acct-1", kind: "claude", addedAtMs: 0, orgName: "erin@example.com" },
        { id: "acct-2", kind: "claude", addedAtMs: 0 },
      ],
    });
  });

  it("leave the store alone when the gateway lists no accounts", async () => {
    get.mockResolvedValue({ agents: [] });
    await useAccountsStore.getState().load("claude");
    expect(useAccountsStore.getState().byKind).toEqual({});
  });

  it("leave the store alone when the gateway lists none of that kind", async () => {
    get.mockResolvedValue({ accounts: { claude: [{ id: "acct-1" }] } });
    await useAccountsStore.getState().load("codex");
    expect(useAccountsStore.getState().byKind).toEqual({});
  });

  it("ask nothing when the desktop offers no agents", async () => {
    setWebAcpAgents([]);
    await useAccountsStore.getState().load("claude");
    expect(get).not.toHaveBeenCalled();
    expect(useAccountsStore.getState().byKind).toEqual({});
  });

  it("leave the store alone when the gateway refuses", async () => {
    get.mockRejectedValue(new Error("HTTP 403"));
    await expect(useAccountsStore.getState().load("claude")).resolves.toBeUndefined();
    expect(useAccountsStore.getState().byKind).toEqual({});
  });
});
