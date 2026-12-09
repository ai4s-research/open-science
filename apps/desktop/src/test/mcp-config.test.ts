// @vitest-environment node
//
// The MCP entries a user can put in `opencode.json` by hand. App-written entries
// are always `command: string[]`, but the file is the user's: a local server
// copied from another MCP client is `command` as one string plus `args` (#188).
// Such an entry must come back as `invalid` rather than as a `McpConfig` — the
// settings row and ACP's argv split both take an array.
import { describe, expect, it, vi } from "vitest";
import { OpenCodeClient } from "@ai4s/sdk";

const BASE = "http://127.0.0.1:9999";

/** `GET /api/mcp` only: the live status the sidecar reports. */
function server(rows: Array<{ name: string; status?: string }>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname !== "/api/mcp") return new Response("not found", { status: 404 });
    return new Response(
      JSON.stringify({
        data: rows.map((r) => ({ name: r.name, status: { status: r.status ?? "pending" } })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
}

function clientWith(mcp: unknown, rows: Array<{ name: string; status?: string }> = []) {
  return new OpenCodeClient({
    baseUrl: BASE,
    fetchImpl: server(rows),
    config: {
      read: async () => ({ mcp }),
      patch: async () => {},
    },
  });
}

describe("listMcpServers reads the config file as the user's, not as ours", () => {
  it("keeps a local entry whose command is an argv array", async () => {
    const [row] = await clientWith({
      playwright: { type: "local", command: ["npx", "-y", "@playwright/mcp"] },
    }).listMcpServers();
    expect(row).toEqual({
      name: "playwright",
      status: "pending",
      config: { type: "local", command: ["npx", "-y", "@playwright/mcp"] },
    });
  });

  it("reports a local entry whose command is one string instead of handing it on", async () => {
    const [row] = await clientWith({
      playwright: { type: "local", command: "npx -y @playwright/mcp" },
    }).listMcpServers();
    expect(row.invalid).toBe("npx -y @playwright/mcp");
    expect(row.config).toBeUndefined();
  });

  it("reports a local entry whose command mixes types", async () => {
    const [row] = await clientWith({
      odd: { type: "local", command: ["npx", 42] },
    }).listMcpServers();
    expect(row.config).toBeUndefined();
    expect(row.invalid).toBe('["npx",42]');
  });

  it("reports a local entry with no command at all", async () => {
    const [row] = await clientWith({ half: { type: "local" } }).listMcpServers();
    expect(row.config).toBeUndefined();
    expect(row.invalid).toBe('{"type":"local"}');
  });

  it("keeps a remote entry whose url is a string", async () => {
    const [row] = await clientWith({
      context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
    }).listMcpServers();
    expect(row.config).toEqual({ type: "remote", url: "https://mcp.context7.com/mcp" });
    expect(row.invalid).toBeUndefined();
  });

  it("reports a remote entry whose url is not a string", async () => {
    const [row] = await clientWith({ odd: { type: "remote", url: { href: "x" } } }).listMcpServers();
    expect(row.config).toBeUndefined();
    expect(row.invalid).toBe('{"href":"x"}');
  });

  it("reports an entry with no type (a wrapper key such as OpenCode 2's `mcp.servers`)", async () => {
    const [row] = await clientWith({ servers: { mine: { type: "local", command: ["x"] } } }).listMcpServers();
    expect(row.config).toBeUndefined();
    expect(row.invalid).toBe('{"mine":{"type":"local","command":["x"]}}');
  });

  it("ignores an `mcp` that is not a map at all", async () => {
    const rows = await clientWith([{ type: "local", command: ["x"] }], [{ name: "live", status: "connected" }])
      .listMcpServers();
    expect(rows).toEqual([{ name: "live", status: "connected" }]);
  });

  it("lists a status-only server with no config and no invalid text", async () => {
    const [row] = await clientWith({}, [{ name: "live", status: "connected" }]).listMcpServers();
    expect(row).toEqual({ name: "live", status: "connected" });
  });
});
