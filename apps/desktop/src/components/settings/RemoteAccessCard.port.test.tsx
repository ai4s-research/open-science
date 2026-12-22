import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayStatus } from "@/lib/tauri";
import { RemoteAccessCard } from "./RemoteAccessCard";

const state = vi.hoisted(() => ({ current: null as GatewayStatus | null }));
const setConfig = vi.hoisted(() => vi.fn(async () => state.current));

vi.mock("@/lib/tauri", () => ({
  isTauri: true,
  getGatewayStatus: async () => state.current,
  setGatewayConfig: (...a: unknown[]) => setConfig(...(a as [])),
  regenerateGatewayToken: async () => state.current,
  acpServerScript: async () => null,
  listWebAccounts: async () => [...accounts.names],
  setWebAccount: (name: string, password: string) => accounts.set(name, password),
  deleteWebAccount: (name: string) => accounts.remove(name),
  queryAudit: async () => [],
  stopRemoteAgent: (id: string) => stopAgent(id),
  ownerPassIsSet: async () => false,
  setOwnerPass: async () => {},
  clearOwnerPass: async () => {},
}));

const stopAgent = vi.hoisted(() => vi.fn(async (_id: string) => {}));

const accounts = vi.hoisted(() => {
  const a = {
    names: [] as string[],
    set: vi.fn(async (name: string, _password: string) => {
      if (!a.names.includes(name)) a.names.push(name);
    }),
    remove: vi.fn(async (name: string) => {
      a.names = a.names.filter((n) => n !== name);
    }),
  };
  return a;
});

const status = (over: Partial<GatewayStatus> = {}): GatewayStatus => ({
  enabled: true,
  lan: false,
  mode: "full",
  running: true,
  port: 4098,
  configuredPort: null,
  loopbackUrl: "http://127.0.0.1:4098",
  lanUrl: null,
  token: "tok",
  terminal: false,
  acp: false,
  remoteAgents: [],
  ...over,
});

beforeEach(() => {
  setConfig.mockClear();
  state.current = status();
});

describe("Settings → Remote Access, the gateway port", () => {
  it("sends the port the user typed", async () => {
    render(<RemoteAccessCard />);
    await waitFor(() => expect(screen.getByText("Gateway port")).toBeInTheDocument());

    await userEvent.type(screen.getByPlaceholderText("4098"), "9090");
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(setConfig).toHaveBeenCalledWith(true, false, "full", 9090, false, false);
  });

  it("refuses a port outside 1-65535 without calling the backend", async () => {
    render(<RemoteAccessCard />);
    await waitFor(() => expect(screen.getByText("Gateway port")).toBeInTheDocument());

    await userEvent.type(screen.getByPlaceholderText("4098"), "70000");
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(setConfig).not.toHaveBeenCalled();
  });

  it("carries a pinned port through an unrelated change, instead of clearing it", async () => {
    // Every setter posts the whole config, so a mode flip that forgot to pass
    // the pin would silently unpin the gateway and move it on the next rebind.
    state.current = status({ configuredPort: 9090, port: 9090 });
    render(<RemoteAccessCard />);
    await waitFor(() => expect(screen.getByText("Gateway port")).toBeInTheDocument());

    await userEvent.selectOptions(screen.getByDisplayValue("Full access"), "read-only");

    expect(setConfig).toHaveBeenCalledWith(true, false, "read-only", 9090, false, false);
  });

  it("clears the pin only when the user asks it to", async () => {
    state.current = status({ configuredPort: 9090, port: 9090 });
    render(<RemoteAccessCard />);
    await waitFor(() => expect(screen.getByText("Gateway port")).toBeInTheDocument());

    await userEvent.click(screen.getByRole("button", { name: "Reset to default" }));

    expect(setConfig).toHaveBeenCalledWith(true, false, "full", null, false, false);
  });
});

describe("Settings → Remote Access, terminals", () => {
  it("turns terminals on only after the user confirms what that means", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<RemoteAccessCard />);
    const toggle = await screen.findByRole("switch", { name: "Allow terminals" });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    await userEvent.click(toggle);
    expect(setConfig).not.toHaveBeenCalled();
    await userEvent.click(toggle);
    expect(setConfig).toHaveBeenCalledWith(true, false, "full", null, true, false);
    confirm.mockRestore();
  });

  it("offers no terminal to a read-only token", async () => {
    state.current = status({ mode: "read-only", terminal: true });
    render(<RemoteAccessCard />);
    const toggle = await screen.findByRole("switch", { name: "Allow terminals" });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });

  it("keeps the terminal choice through an unrelated change", async () => {
    state.current = status({ terminal: true });
    render(<RemoteAccessCard />);
    await screen.findByRole("switch", { name: "Allow terminals" });
    await userEvent.selectOptions(screen.getByDisplayValue("Full access"), "read-only");
    expect(setConfig).toHaveBeenCalledWith(true, false, "read-only", null, true, false);
  });
});

describe("Settings → Remote Access, accounts", () => {
  beforeEach(() => {
    accounts.names = [];
    accounts.set.mockClear();
    accounts.remove.mockClear();
  });

  it("adds an account only with a long enough password", async () => {
    render(<RemoteAccessCard />);
    expect(await screen.findByText("No accounts yet.")).toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "dana");
    await userEvent.type(screen.getByLabelText("Password"), "short");
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Password"), "-but-now-long");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(accounts.set).toHaveBeenCalledWith("dana", "short-but-now-long");
    expect(await screen.findByText("dana", { selector: "li span" })).toBeInTheDocument();
  });

  it("changes a password in place and deletes after confirming", async () => {
    accounts.names = ["dana"];
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<RemoteAccessCard />);
    await screen.findByText("dana", { selector: "li span" });
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    await userEvent.type(screen.getByLabelText("New password"), "another long one");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(accounts.set).toHaveBeenCalledWith("dana", "another long one");

    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(accounts.remove).toHaveBeenCalledWith("dana");
    expect(await screen.findByText("No accounts yet.")).toBeInTheDocument();
    confirm.mockRestore();
  });
});

describe("Settings → Remote Access, agents", () => {
  const warn =
    "Anyone with the token, or with an account’s password, will be able to run your configured agents on this computer from a browser and approve what they do — including running commands as you. Their agents stop when you turn this off, switch to read-only or regenerate the token. Continue?";

  beforeEach(() => stopAgent.mockClear());

  it("turns agents on only after the user confirms what that means", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<RemoteAccessCard />);
    const toggle = await screen.findByRole("switch", { name: "Allow agents" });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    await userEvent.click(toggle);
    expect(confirm).toHaveBeenLastCalledWith(warn);
    expect(setConfig).not.toHaveBeenCalled();
    await userEvent.click(toggle);
    expect(confirm).toHaveBeenLastCalledWith(warn);
    expect(setConfig).toHaveBeenCalledWith(true, false, "full", null, false, true);
    confirm.mockRestore();
  });

  it("turns agents off without asking", async () => {
    state.current = status({ acp: true });
    const confirm = vi.spyOn(window, "confirm");
    render(<RemoteAccessCard />);
    const toggle = await screen.findByRole("switch", { name: "Allow agents" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await userEvent.click(toggle);
    expect(confirm).not.toHaveBeenCalled();
    expect(setConfig).toHaveBeenCalledWith(true, false, "full", null, false, false);
    confirm.mockRestore();
  });

  it("offers no agent to a read-only token", async () => {
    state.current = status({ mode: "read-only", acp: true });
    render(<RemoteAccessCard />);
    const toggle = await screen.findByRole("switch", { name: "Allow agents" });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });

  it("keeps the agents choice through an unrelated change", async () => {
    state.current = status({ acp: true });
    render(<RemoteAccessCard />);
    await screen.findByRole("switch", { name: "Allow agents" });
    await userEvent.selectOptions(screen.getByDisplayValue("Full access"), "read-only");
    expect(setConfig).toHaveBeenCalledWith(true, false, "read-only", null, false, true);
  });

  it("lists each running remote agent with who started it, and stops one", async () => {
    state.current = status({
      acp: true,
      remoteAgents: [
        { id: "wa1", agent: "cli-claude-code", actor: "account:erin" },
        { id: "wa2", agent: "cli-codex", actor: "admin" },
      ],
    });
    render(<RemoteAccessCard />);
    expect(await screen.findByText("cli-claude-code · erin")).toBeInTheDocument();
    expect(screen.getByText("cli-codex · desktop owner")).toBeInTheDocument();

    const stops = screen.getAllByRole("button", { name: "Stop" });
    expect(stops).toHaveLength(2);
    await userEvent.click(stops[0]);
    expect(stopAgent).toHaveBeenCalledExactlyOnceWith("wa1");
  });
});
