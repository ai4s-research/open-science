// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./webMode", () => ({
  isGatewayWeb: true,
  gatewayOrigin: () => "http://gw",
  gatewayToken: () => "tok",
}));

import {
  elevate,
  elevationLive,
  needsElevation,
  putMemory,
  readSettings,
  useElevationStore,
  writeSetting,
} from "./webSettings";

type Reply = { status: number; body: unknown };
const replies = new Map<string, Reply | Reply[]>();
const calls: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];

function reply(method: string, path: string, r: Reply | Reply[]) {
  replies.set(`${method} http://gw${path}`, r);
}

beforeEach(() => {
  replies.clear();
  calls.length = 0;
  sessionStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const key = `${method} ${url}`;
    const entry = replies.get(key);
    const r = Array.isArray(entry) ? entry.shift() : entry;
    if (!r) throw new Error(`no reply for ${key}`);
    calls.push({
      method,
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    });
    return {
      ok: r.status < 400,
      status: r.status,
      json: async () => r.body,
    } as Response;
  });
});

describe("owner elevation in the web client", () => {
  it("holds the elevation for this tab and sends it on writes", async () => {
    reply("POST", "/v1/owner/elevate", {
      status: 200,
      body: { token: "lift1", expires: Date.now() / 1000 + 900 },
    });
    expect(elevationLive()).toBe(false);
    await elevate("open sesame now");
    expect(elevationLive()).toBe(true);

    reply("POST", "/v1/settings/requests", { status: 200, body: { id: "set_1" } });
    reply("GET", "/v1/settings/requests/set_1", {
      status: 200,
      body: { status: "approved", applied: ["network.pypiMirror"], failed: {} },
    });
    await writeSetting("network.pypiMirror", "https://m.example/simple");
    const post = calls.find((c) => c.url.endsWith("/settings/requests"));
    expect(post?.headers["x-osd-elevation"]).toBe("lift1");
    expect(post?.body).toMatchObject({
      apply: "owner",
      changes: { "network.pypiMirror": "https://m.example/simple" },
    });
  });

  it("a wrong passphrase and a lockout keep their own messages", async () => {
    reply("POST", "/v1/owner/elevate", { status: 401, body: { error: "wrong passphrase" } });
    await expect(elevate("nope")).rejects.toThrow("wrong passphrase");
    reply("POST", "/v1/owner/elevate", { status: 429, body: { error: "too many tries", retryAfter: 60 } });
    await expect(elevate("nope")).rejects.toThrow("too many tries (60s)");
    expect(elevationLive()).toBe(false);
  });

  it("a write refused for want of elevation is recognizable, and drops the dead elevation", async () => {
    // The tab still holds one — but the host no longer honors it (expired
    // there, or the desktop restarted or changed the passphrase).
    reply("POST", "/v1/owner/elevate", {
      status: 200,
      body: { token: "lift9", expires: Date.now() / 1000 + 900 },
    });
    await elevate("open sesame now");
    expect(elevationLive()).toBe(true);
    reply("PUT", "/v1/memory", { status: 403, body: { error: "needs the owner passphrase", elevate: true } });
    const err = await putMemory("global", null, "x").catch((e: unknown) => e);
    expect(needsElevation(err)).toBe(true);
    // Dropped, so the unlock bar the error points at actually reappears.
    expect(elevationLive()).toBe(false);
    expect(sessionStorage.getItem("osd.owner.elevation")).toBeNull();
  });

  it("a lapsing elevation relocks the store on its own", async () => {
    vi.useFakeTimers();
    try {
      reply("POST", "/v1/owner/elevate", {
        status: 200,
        body: { token: "lift2", expires: Date.now() / 1000 + 5 },
      });
      await elevate("open sesame now");
      expect(elevationLive()).toBe(true);
      expect(useElevationStore.getState().until).toBeGreaterThan(0);
      // Past the expiry, the relock timer zeroes the store, so whatever is
      // subscribed (the unlock bar, the rows) re-renders locked.
      await vi.advanceTimersByTimeAsync(7000);
      expect(elevationLive()).toBe(false);
      expect(useElevationStore.getState().until).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a write the window failed carries the window's message", async () => {
    reply("POST", "/v1/settings/requests", { status: 200, body: { id: "set_2" } });
    reply("GET", "/v1/settings/requests/set_2", [
      { status: 200, body: { status: "pending" } },
      { status: 200, body: { status: "approved", applied: [], failed: { "network.proxy": "no url yet" } } },
    ]);
    await expect(writeSetting("network.proxy", "custom")).rejects.toThrow("no url yet");
  });

  it("reads every setting into a map by key", async () => {
    reply("GET", "/v1/settings", {
      status: 200,
      body: { settings: [{ key: "memory.enabled", value: true }, { key: "network.proxy", value: "system" }] },
    });
    const m = await readSettings();
    expect(m.get("memory.enabled")).toBe(true);
    expect(m.get("network.proxy")).toBe("system");
  });
});
