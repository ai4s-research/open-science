import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MuxHandler, MuxSpec } from "./gatewayMux";

const mux = vi.hoisted(() => ({
  follows: [] as { spec: MuxSpec; h: MuxHandler; stop: ReturnType<typeof vi.fn> }[],
  order: [] as string[],
}));

vi.mock("./gatewayMux", () => ({
  follow: vi.fn((spec: MuxSpec, h: MuxHandler) => {
    mux.order.push("follow");
    const stop = vi.fn();
    mux.follows.push({ spec, h, stop });
    return stop;
  }),
}));

vi.mock("./webMode", () => ({
  isGatewayWeb: true,
  gatewayOrigin: () => "http://gw",
  gatewayToken: () => "tok",
}));

// The shared test setup may back both storages with one shim; give session
// storage its own store so "not local storage" is actually checkable.
function memoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k) => store.get(k) ?? null,
    key: (i) => Array.from(store.keys())[i] ?? null,
    removeItem: (k) => void store.delete(k),
    setItem: (k, v) => void store.set(k, String(v)),
  };
}
Object.defineProperty(window, "sessionStorage", { value: memoryStorage(), configurable: true, writable: true });

const { acpGatewayTransport } = await import("./acpGatewayTransport");
const { follow } = await import("./gatewayMux");

const KEY = "ai4s.acp.webChildren.v1";
const JSON_HEADERS = { "Content-Type": "application/json", Authorization: "Bearer tok" };

/** Answers per request; a test overrides one to shape a single reply. */
let startReply: () => Promise<Response>;
let sendReply: (line: string) => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;
let nextChild: number;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const calls = (method: string, suffix = "") =>
  fetchMock.mock.calls
    .filter(([url, init]) => (init as RequestInit).method === method && String(url).endsWith(suffix))
    .map(([url, init]) => ({ url: String(url), init: init as RequestInit }));
const deleted = () => calls("DELETE").map((c) => c.url);
const sentLines = () => calls("POST", "/send").map((c) => (JSON.parse(String(c.init.body)) as { line: string }).line);
const children = () => JSON.parse(window.sessionStorage.getItem(KEY) ?? "null") as Record<string, string> | null;

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  mux.follows = [];
  mux.order = [];
  vi.mocked(follow).mockClear();
  nextChild = 1;
  startReply = async () => json({ id: `wa${nextChild++}` });
  sendReply = async () => new Response(null, { status: 204 });
  fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "DELETE") {
      mux.order.push("delete");
      return new Response(null, { status: 200 });
    }
    if (url === "http://gw/v1/acp") {
      mux.order.push("post /v1/acp");
      return startReply();
    }
    mux.order.push(`post ${url.slice("http://gw".length)}`);
    return sendReply((JSON.parse(String(init.body)) as { line: string }).line);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("the gateway ACP transport", () => {
  it("starts the child before following it, by the id the gateway minted", async () => {
    await acpGatewayTransport("cli-claude-code", "cli-claude-code");
    expect(mux.order).toEqual(["post /v1/acp", "follow"]);
    expect(fetchMock).toHaveBeenCalledWith("http://gw/v1/acp", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ agent: "cli-claude-code" }),
    });
    expect(mux.follows[0].spec).toEqual({ kind: "acp", id: "wa1" });
    expect(children()).toEqual({ "cli-claude-code": "wa1" });
  });

  it("keeps its child map in session storage, not local storage", async () => {
    await acpGatewayTransport("a", "cli-codex");
    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect(children()).toEqual({ a: "wa1" });
  });

  it("names the account to run as when given one", async () => {
    await acpGatewayTransport("cli-claude-code~acct-1", "cli-claude-code", { kind: "claude", id: "acct-1" });
    expect(JSON.parse(String(calls("POST")[0].init.body))).toEqual({
      agent: "cli-claude-code",
      account: { kind: "claude", id: "acct-1" },
    });
  });

  it("stops this tab's previous child for the same conversation before starting a new one", async () => {
    window.sessionStorage.setItem(KEY, JSON.stringify({ "cli-codex": "wa-old", other: "wa-keep" }));
    await acpGatewayTransport("cli-codex", "cli-codex");
    expect(mux.order).toEqual(["delete", "post /v1/acp", "follow"]);
    expect(fetchMock).toHaveBeenCalledWith("http://gw/v1/acp/wa-old", {
      method: "DELETE",
      headers: { Authorization: "Bearer tok" },
    });
    expect(children()).toEqual({ "cli-codex": "wa1", other: "wa-keep" });
  });

  it("does not stop a child recorded for another conversation", async () => {
    window.sessionStorage.setItem(KEY, JSON.stringify({ other: "wa-keep" }));
    await acpGatewayTransport("cli-codex", "cli-codex");
    expect(deleted()).toEqual([]);
  });

  it("throws the gateway's reason when it does not start a child", async () => {
    startReply = async () => json({ error: "too many running agents" }, 429);
    await expect(acpGatewayTransport("cli-codex", "cli-codex")).rejects.toThrow("too many running agents");
    expect(follow).not.toHaveBeenCalled();
    expect(children()).toBeNull();
  });

  it("throws the status when the refusal carries no reason", async () => {
    startReply = async () => new Response("nope", { status: 500 });
    await expect(acpGatewayTransport("cli-codex", "cli-codex")).rejects.toThrow("HTTP 500");
  });

  it("hands lines from the stream to every line listener until it unsubscribes", async () => {
    const t = await acpGatewayTransport("a", "cli-codex");
    const seen: string[] = [];
    const off = t.onLine((l) => seen.push(l));
    mux.follows[0].h.onData('{"jsonrpc":"2.0","id":1}');
    off();
    mux.follows[0].h.onData("after");
    expect(seen).toEqual(['{"jsonrpc":"2.0","id":1}']);
  });

  it("sends a line to the child's send endpoint", async () => {
    const t = await acpGatewayTransport("a", "cli-codex");
    t.send('{"method":"initialize"}');
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("http://gw/v1/acp/wa1/send", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ line: '{"method":"initialize"}' }),
      }),
    );
  });

  it("sends lines in order even when the first answer comes back late", async () => {
    let releaseFirst!: () => void;
    sendReply = (line) =>
      line === "first"
        ? new Promise((resolve) => {
            releaseFirst = () => resolve(new Response(null, { status: 204 }));
          })
        : Promise.resolve(new Response(null, { status: 204 }));
    const t = await acpGatewayTransport("a", "cli-codex");
    t.send("first");
    t.send("second");
    await vi.waitFor(() => expect(sentLines()).toEqual(["first"]));
    // The second waits on the first's answer, not merely on its request.
    await new Promise((r) => setTimeout(r, 10));
    expect(sentLines()).toEqual(["first"]);
    releaseFirst();
    await vi.waitFor(() => expect(sentLines()).toEqual(["first", "second"]));
  });

  it("closes with the child's exit status when it exits, and forgets the child", async () => {
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    t.onClose(onClose);
    mux.follows[0].h.onEnd("exit", "exit status: 1");
    expect(onClose).toHaveBeenCalledExactlyOnceWith("exit status: 1");
    expect(mux.follows[0].stop).toHaveBeenCalled();
    expect(children()).toEqual({});
  });

  it("closes with a generic reason when the exit carries no status", async () => {
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    t.onClose(onClose);
    mux.follows[0].h.onEnd("exit");
    expect(onClose).toHaveBeenCalledExactlyOnceWith("the agent exited");
  });

  it("ends without following again when the child is gone, and forgets it", async () => {
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    t.onClose(onClose);
    mux.follows[0].h.onEnd("gone");
    expect(onClose).toHaveBeenCalledExactlyOnceWith(
      "the agent was stopped on the desktop, or agents were turned off",
    );
    expect(follow).toHaveBeenCalledTimes(1);
    expect(children()).toEqual({});
  });

  it("ends without following again when the tab's stream drops, keeping the child for the next start to replace", async () => {
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    t.onClose(onClose);
    mux.follows[0].h.onEnd("drop");
    expect(onClose).toHaveBeenCalledExactlyOnceWith("the connection to the desktop dropped");
    expect(follow).toHaveBeenCalledTimes(1);
    expect(children()).toEqual({ a: "wa1" });

    await acpGatewayTransport("a", "cli-codex");
    expect(deleted()).toEqual(["http://gw/v1/acp/wa1"]);
    expect(children()).toEqual({ a: "wa2" });
  });

  it("does not let an old child's late end erase the newer child's slot", async () => {
    const old = await acpGatewayTransport("a", "cli-codex");
    const oldClosed = vi.fn();
    old.onClose(oldClosed);
    await acpGatewayTransport("a", "cli-codex"); // kills wa1, records wa2
    expect(deleted()).toEqual(["http://gw/v1/acp/wa1"]);
    expect(children()).toEqual({ a: "wa2" });

    // The killed child's stream reports it gone only now.
    mux.follows[0].h.onEnd("gone");
    expect(oldClosed).toHaveBeenCalledOnce();
    expect(children()).toEqual({ a: "wa2" });
  });

  it("does not let an old transport's close erase the newer child's slot", async () => {
    const old = await acpGatewayTransport("a", "cli-codex");
    await acpGatewayTransport("a", "cli-codex");
    old.close();
    expect(children()).toEqual({ a: "wa2" });
  });

  it("ends only once, and sends nothing after", async () => {
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    t.onClose(onClose);
    mux.follows[0].h.onEnd("drop");
    mux.follows[0].h.onEnd("exit", "late");
    t.send("x");
    await new Promise((r) => setTimeout(r, 0));
    expect(onClose).toHaveBeenCalledOnce();
    expect(sentLines()).toEqual([]);
  });

  it("close stops following, kills the child, forgets it, and does not report its own close", async () => {
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    t.onClose(onClose);
    t.close();
    expect(mux.follows[0].stop).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("http://gw/v1/acp/wa1", {
        method: "DELETE",
        headers: { Authorization: "Bearer tok" },
      }),
    );
    expect(children()).toEqual({});
    mux.follows[0].h.onEnd("exit", "killed");
    t.close();
    expect(onClose).not.toHaveBeenCalled();
    expect(deleted()).toHaveLength(1);
  });

  it("ends, keeping the child, when a send cannot reach the gateway", async () => {
    sendReply = async () => {
      throw new Error("network down");
    };
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    t.onClose(onClose);
    t.send("x");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith("network down"));
    expect(mux.follows[0].stop).toHaveBeenCalled();
    expect(children()).toEqual({ a: "wa1" });
  });

  it("ends with the gateway's reason when a send is refused outright", async () => {
    sendReply = async () => json({ error: "no such child" }, 404);
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    t.onClose(onClose);
    t.send('{"jsonrpc":"2.0","id":3,"method":"session/prompt"}');
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith("no such child"));
    expect(children()).toEqual({ a: "wa1" });
  });

  it("answers a refused request locally and stays open", async () => {
    sendReply = async () => json({ error: "folder outside the workspace" }, 400);
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    const seen: string[] = [];
    t.onClose(onClose);
    t.onLine((l) => seen.push(l));
    t.send('{"jsonrpc":"2.0","id":7,"method":"session/new"}');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(JSON.parse(seen[0])).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32000, message: "folder outside the workspace" },
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(mux.follows[0].stop).not.toHaveBeenCalled();

    sendReply = async () => new Response(null, { status: 204 });
    t.send("next");
    await vi.waitFor(() => expect(sentLines()).toContain("next"));
  });

  it("answers a rate-limited request locally with the status when no reason is given", async () => {
    sendReply = async () => new Response("slow down", { status: 429 });
    const t = await acpGatewayTransport("a", "cli-codex");
    const seen: string[] = [];
    t.onLine((l) => seen.push(l));
    t.send('{"jsonrpc":"2.0","id":"req-1","method":"session/prompt"}');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(JSON.parse(seen[0])).toEqual({
      jsonrpc: "2.0",
      id: "req-1",
      error: { code: -32000, message: "HTTP 429" },
    });
  });

  it("ends when a refused line has no id to answer", async () => {
    sendReply = async () => json({ error: "bad line" }, 400);
    const t = await acpGatewayTransport("a", "cli-codex");
    const onClose = vi.fn();
    const seen: string[] = [];
    t.onClose(onClose);
    t.onLine((l) => seen.push(l));
    t.send('{"jsonrpc":"2.0","method":"session/cancel"}');
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith("bad line"));
    expect(seen).toEqual([]);
    expect(mux.follows[0].stop).toHaveBeenCalled();
  });
});
