import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./tauri", () => ({ isTauri: false }));
vi.mock("./webMode", () => ({
  isGatewayWeb: true,
  gatewayGet: vi.fn(),
  gatewayOrigin: () => "http://gw.test",
  gatewayToken: () => "tok",
}));
vi.mock("./gatewayMux", () => ({ follow: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("the web client must not use Tauri IPC");
  },
}));

const { useAccountsStore, startLogin } = await import("./agentAccounts");
const { gatewayGet } = await import("./webMode");
const { follow } = await import("./gatewayMux");
const { setWebAcpAgents } = await import("./acpAgents");
const get = vi.mocked(gatewayGet);
const muxFollow = vi.mocked(follow);

beforeEach(() => {
  get.mockReset();
  muxFollow.mockReset();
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

  it("seed the desktop's chosen account as the default, without overriding a pick made here", async () => {
    get.mockResolvedValue({
      accounts: { claude: [{ id: "acct-1", label: "erin@example.com" }] },
      defaults: { claude: "acct-1" },
    });
    await useAccountsStore.getState().load("claude");
    // A web conversation started without a pick runs as the desktop would.
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBe("acct-1");

    // A pick made in this browser wins over the desktop's choice.
    useAccountsStore.setState({ defaults: { "cli-claude-code": "acct-9" } });
    await useAccountsStore.getState().load("claude");
    expect(useAccountsStore.getState().defaults["cli-claude-code"]).toBe("acct-9");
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
