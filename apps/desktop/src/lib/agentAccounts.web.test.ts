import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./tauri", () => ({ isTauri: false }));
vi.mock("./webMode", () => ({
  isGatewayWeb: true,
  gatewayGet: vi.fn(),
  gatewayOrigin: () => "http://gw.test",
  gatewayToken: () => "tok",
}));
vi.mock("./gatewayMux", () => ({ follow: vi.fn() }));
vi.mock("./webSettings", () => ({ postAccountSelect: vi.fn(), deleteAccount: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("the web client must not use Tauri IPC");
  },
}));

const { useAccountsStore, startLogin } = await import("./agentAccounts");
const { gatewayGet } = await import("./webMode");
const { follow } = await import("./gatewayMux");
const { setWebAcpAgents } = await import("./acpAgents");
const { postAccountSelect, deleteAccount } = await import("./webSettings");
const get = vi.mocked(gatewayGet);
const muxFollow = vi.mocked(follow);
const select = vi.mocked(postAccountSelect);
const del = vi.mocked(deleteAccount);

beforeEach(() => {
  get.mockReset();
  muxFollow.mockReset();
  select.mockReset().mockResolvedValue(undefined);
  del.mockReset().mockResolvedValue(undefined);
  useAccountsStore.setState({ byKind: {}, defaults: {} });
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

  it("adopt the desktop's chosen account as the default, replacing a stale pick made here", async () => {
    get.mockResolvedValue({
      accounts: { claude: [{ id: "acct-1", label: "erin@example.com" }] },
      defaults: { claude: "acct-1" },
    });
    await useAccountsStore.getState().load("claude");
    // A web conversation started without a pick runs as the desktop would.
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBe("acct-1");

    // A pick this browser stored earlier yields: picks travel to the desktop
    // through the gateway's select, so a disagreement means the desktop moved
    // on, and the radio must not show a choice the desktop no longer holds.
    useAccountsStore.setState({ defaults: { "cli-claude-code": "acct-9" } });
    await useAccountsStore.getState().load("claude");
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBe("acct-1");

    // No chosen account on the desktop clears a stale local one — even one
    // pointing at an account that no longer exists.
    get.mockResolvedValue({ accounts: { claude: [] }, defaults: {} });
    await useAccountsStore.getState().load("claude");
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBeUndefined();
  });

  it("never push this browser's stored picks back at the desktop on load", async () => {
    // AppShell runs syncTerminalAccounts at mount in web mode too; it must
    // not turn this browser's map into gateway selects — a kind this browser
    // never picked would overwrite the desktop's choice with null.
    useAccountsStore.setState({ defaults: { "cli-claude-code": "acct-1" } });
    const { syncTerminalAccounts } = await import("./agentAccounts");
    await syncTerminalAccounts();
    expect(select).not.toHaveBeenCalled();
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

describe("choosing and removing accounts in the web client", () => {
  it("posts the choice to the desktop, which its terminals follow", async () => {
    await useAccountsStore.getState().setDefault("cli-claude-code", "acct-1");
    expect(select).toHaveBeenCalledWith("claude", "acct-1");
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBe("acct-1");

    // Back to the agent's own sign-in.
    await useAccountsStore.getState().setDefault("cli-claude-code", null);
    expect(select).toHaveBeenLastCalledWith("claude", null);
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBeUndefined();
  });

  it("drops the local pick when the desktop refuses the switch", async () => {
    useAccountsStore.setState({ defaults: { "cli-claude-code": "acct-1" } });
    select.mockRejectedValue(new Error("owner passphrase needed"));
    await expect(useAccountsStore.getState().setDefault("cli-claude-code", "acct-2")).rejects.toThrow(
      "owner passphrase needed",
    );
    // Not acct-2: conversations here must not run on an account the desktop
    // never switched to.
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBe("acct-1");
  });

  it("removes through the gateway and clears a default pointing at the account", async () => {
    get.mockResolvedValue({ accounts: { claude: [] } });
    useAccountsStore.setState({ defaults: { "cli-claude-code": "acct-1" } });
    await useAccountsStore.getState().remove("claude", "acct-1");
    expect(del).toHaveBeenCalledWith("claude", "acct-1");
    // Cleared locally, with no select: the host clears its own selection
    // file when it removes the chosen account, and a second gateway call
    // could be refused (elevation lapsing) and strand a stale pick.
    expect(select).not.toHaveBeenCalled();
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBeUndefined();
    // The list is read again, so the row disappears.
    expect(get).toHaveBeenCalledWith("/v1/acp/agents");
  });

  it("keeps the row and the default when the desktop refuses the removal", async () => {
    useAccountsStore.setState({ defaults: { "cli-claude-code": "acct-1" } });
    del.mockRejectedValue(new Error("an agent is still running as this account — stop it first"));
    await expect(useAccountsStore.getState().remove("claude", "acct-1")).rejects.toThrow("stop it first");
    expect(select).not.toHaveBeenCalled();
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBe("acct-1");
  });
});

describe("a sign-in in the web client", () => {
  /** One mocked fetch answer after another, recording every request. */
  const wireFetch = (answers: Array<{ status: number; body?: unknown }>) => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let i = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        const a = answers[Math.min(i++, answers.length - 1)];
        return {
          ok: a.status < 400,
          status: a.status,
          json: async () => a.body ?? {},
        } as Response;
      }),
    );
    return calls;
  };
  const handler = () => ({ onLine: vi.fn(), onDone: vi.fn() });
  const muxEnd = () => {
    const h = muxFollow.mock.calls[0][1];
    const stop = vi.fn();
    return { h, stop };
  };

  beforeEach(() => {
    vi.unstubAllGlobals();
    muxFollow.mockReturnValue(() => {});
  });

  it("runs on the desktop and relays: start, lines, outcome", async () => {
    const calls = wireFetch([{ status: 200, body: { id: "wl0011223344556677" } }]);
    const h = handler();
    const session = await startLogin("claude", h);
    expect(session.loginId).toBe("wl0011223344556677");
    expect(calls[0].url).toBe("http://gw.test/v1/acp/login");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ kind: "claude" });
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(muxFollow).toHaveBeenCalledWith({ kind: "login", id: "wl0011223344556677" }, expect.anything());

    const { h: mux } = muxEnd();
    mux.onData("Open https://claude.ai/login");
    expect(h.onLine).toHaveBeenCalledWith("Open https://claude.ai/login");
    mux.onEnd("exit", JSON.stringify({ account: { id: "acct-1", kind: "claude", email: "e@x.y", addedAtMs: 5 } }));
    expect(h.onDone).toHaveBeenCalledWith({
      account: { id: "acct-1", kind: "claude", email: "e@x.y", addedAtMs: 5 },
      error: undefined,
      detail: undefined,
    });
  });

  it("signs an existing account in again by naming it", async () => {
    const calls = wireFetch([{ status: 200, body: { id: "wl0011223344556677" } }]);
    await startLogin("claude", handler(), "acct-9");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ kind: "claude", account: "acct-9" });
  });

  it("types the code through the gateway and cancels with DELETE", async () => {
    const calls = wireFetch([{ status: 200, body: { id: "wl0011223344556677" } }, { status: 200 }, { status: 200 }]);
    const session = await startLogin("claude", handler());
    await session.input("code-1");
    expect(calls[1].url).toBe("http://gw.test/v1/acp/login/wl0011223344556677/input");
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ text: "code-1" });
    await session.cancel();
    expect(calls[2].url).toBe("http://gw.test/v1/acp/login/wl0011223344556677");
    expect(calls[2].init?.method).toBe("DELETE");
  });

  it("turns the host's error outcome, and a dropped stream, into results", async () => {
    wireFetch([{ status: 200, body: { id: "wl0011223344556677" } }]);
    const h = handler();
    await startLogin("claude", h);
    const { h: mux } = muxEnd();
    mux.onEnd("exit", JSON.stringify({ error: "wrong-account", detail: "other@x.y" }));
    expect(h.onDone).toHaveBeenCalledWith({ account: undefined, error: "wrong-account", detail: "other@x.y" });
    // Done is done: a later frame must not call again.
    mux.onEnd("drop");
    expect(h.onDone).toHaveBeenCalledTimes(1);
  });

  it("ends the host's sign-in when its own stream drops", async () => {
    const calls = wireFetch([{ status: 200, body: { id: "wl0011223344556677" } }, { status: 200 }]);
    const h = handler();
    await startLogin("claude", h);
    const { h: mux } = muxEnd();
    mux.onEnd("drop");
    expect(h.onDone).toHaveBeenCalledWith({ error: "failed", detail: "the connection to the desktop dropped" });
    // The dropped tab cannot re-attach the feed, so it frees the host's slot.
    expect(calls[1].url).toBe("http://gw.test/v1/acp/login/wl0011223344556677");
    expect(calls[1].init?.method).toBe("DELETE");
  });

  it("refuses to start when the gateway does", async () => {
    wireFetch([{ status: 403, body: { error: "agents are off on the desktop" } }]);
    await expect(startLogin("claude", handler())).rejects.toThrow("agents are off on the desktop");
    expect(muxFollow).not.toHaveBeenCalled();
  });
});
