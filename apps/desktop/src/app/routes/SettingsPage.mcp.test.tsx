// A settings row for every MCP entry in the config file — including one the app
// cannot read (#188). The file is the user's: a local server written in another
// MCP client's shape has `command` as one string, and rendering used to call
// `.join` on it, which took the whole route down. The row now shows what the
// file holds and which part is wrong, and the page keeps rendering.
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The desktop page calls Tauri commands on mount (and listens for settings
// changes); a stub keeps those out of the test without making `isTauri` false
// (which is what selects the desktop page in the first place).
let nextCallback = 0;
(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {
  invoke: async () => null,
  transformCallback: () => ++nextCallback,
  unregisterCallback: () => {},
};

const i18n = (await import("@/i18n")).default;
const runtime = await import("@/lib/runtime");
const { useRuntimeStore } = runtime;
const { SettingsPage } = await import("./SettingsPage");

function client() {
  return {
    listProviders: vi.fn().mockResolvedValue([]),
    listAuthMethods: vi.fn().mockResolvedValue({}),
    listProviderCatalog: vi.fn().mockResolvedValue({ all: [] }),
    listCustomProviderIds: vi.fn().mockResolvedValue([]),
    listMcpServers: vi.fn().mockResolvedValue([
      {
        name: "playwright",
        status: "connected",
        config: { type: "local", command: ["npx", "-y", "@playwright/mcp"] },
      },
      {
        // What a hand-edited opencode.json (or a config copied from another MCP
        // client) can hold: command as one string, not an argv array.
        name: "claude-tools",
        status: "failed",
        invalid: "npx -y @claude/mcp",
      },
    ]),
    getProviderRegion: vi.fn().mockResolvedValue(null),
  } as unknown as NonNullable<ReturnType<typeof runtime.getClient>>;
}

let view: ReturnType<typeof render> | undefined;

async function renderConnectors() {
  await act(async () => {
    view = render(
      <MemoryRouter initialEntries={["/settings/connectors"]}>
        <Routes>
          <Route path="/settings/:section" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

describe("MCP rows the config file can actually hold", () => {
  const initialRuntime = useRuntimeStore.getState();

  beforeEach(async () => {
    vi.spyOn(runtime, "getClient").mockReturnValue(client());
    useRuntimeStore.setState({ status: "ready", defaultModel: "openai/gpt-5.2", switching: false });
    await i18n.changeLanguage("en");
    await renderConnectors();
  });

  afterEach(() => {
    view?.unmount();
    view = undefined;
    vi.restoreAllMocks();
    useRuntimeStore.setState(initialRuntime, true);
  });

  it("renders the connectors page instead of taking the route down", async () => {
    expect(await screen.findByText("playwright")).toBeInTheDocument();
  });

  it("shows a command stored as an array as the command it runs", async () => {
    expect(screen.getByText("npx -y @playwright/mcp")).toBeInTheDocument();
  });

  it("shows an unreadable entry as invalid and prints what the file holds", async () => {
    expect(screen.getByText(/invalid · failed/)).toBeInTheDocument();
    expect(screen.getByText("npx -y @claude/mcp")).toBeInTheDocument();
  });
});
