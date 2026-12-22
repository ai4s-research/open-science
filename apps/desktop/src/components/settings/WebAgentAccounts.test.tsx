import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const web = vi.hoisted(() => ({ unlocked: true }));
vi.mock("@/lib/webSettings", () => ({
  useElevationStore: (sel: (s: { until: number }) => unknown) => sel({ until: 0 }),
  elevationLive: () => web.unlocked,
  needsElevation: (e: unknown) => e instanceof Error && e.message === "owner passphrase needed",
}));
vi.mock("@/lib/webMode", () => ({
  isGatewayWeb: true,
  signedInAccount: () => null,
  gatewayGet: vi.fn(async () => ({})),
  gatewayOrigin: () => "http://gw.test",
  gatewayToken: () => "tok",
}));
vi.mock("@/lib/tauri", () => ({ isTauri: false }));
vi.mock("./AgentAccounts", () => ({ SignIn: () => null }));

const store = vi.hoisted(() => ({
  setDefault: vi.fn(async (_base: string, _id: string | null) => undefined),
  remove: vi.fn(async (_kind: string, _id: string) => {}),
  toastError: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { error: store.toastError, success: vi.fn(), info: vi.fn() } }));

import { useAccountsStore } from "@/lib/agentAccounts";
import { setWebAcpAgents } from "@/lib/acpAgents";
import { WebAgentAccounts } from "./WebAgentAccounts";

beforeEach(() => {
  web.unlocked = true;
  store.setDefault.mockClear();
  store.remove.mockClear();
  store.toastError.mockClear();
  setWebAcpAgents([{ id: "cli-claude-code", name: "Claude Code" }]);
  useAccountsStore.setState({
    byKind: { claude: { default: null, accounts: [{ id: "acct-1", kind: "claude", addedAtMs: 0, orgName: "Harvard" }] } },
    defaults: { "cli-claude-code": "acct-1" },
    load: async () => {},
    setDefault: store.setDefault as never,
    remove: store.remove as never,
  });
});

describe("the web agent-accounts panel", () => {
  it("lists the agent's own sign-in and the accounts, the chosen one checked", async () => {
    render(<WebAgentAccounts />);
    const radios = await screen.findAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(radios[0]).toHaveAttribute("aria-checked", "false"); // own sign-in
    expect(radios[1]).toHaveAttribute("aria-checked", "true"); // acct-1, the default
    expect(screen.getByText("Harvard")).toBeInTheDocument();
  });

  it("chooses an account through the store, which posts to the desktop", async () => {
    render(<WebAgentAccounts />);
    const [own] = await screen.findAllByRole("radio");
    await userEvent.click(own);
    expect(store.setDefault).toHaveBeenCalledWith("cli-claude-code", null);
  });

  it("removes behind a confirm, and points a refusal at the unlock bar", async () => {
    store.remove.mockRejectedValue(new Error("owner passphrase needed"));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<WebAgentAccounts />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove account" }));
    expect(window.confirm).toHaveBeenCalled();
    await waitFor(() => expect(store.toastError).toHaveBeenCalledWith("Enter the owner passphrase above first."));
  });

  it("keeps choosing and removing read-only until the owner unlocks, but not the sign-in", async () => {
    web.unlocked = false;
    render(<WebAgentAccounts />);
    const radios = await screen.findAllByRole("radio");
    for (const r of radios) expect(r).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove account" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /sign in again/i })).toBeEnabled();
  });
});
