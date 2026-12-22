import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/runtime", () => ({
  useRuntimeStore: (sel: (s: { webSettingsRelay: boolean }) => unknown) => sel({ webSettingsRelay: true }),
}));

const web = vi.hoisted(() => ({
  unlocked: true,
  values: new Map<string, unknown>([
    ["remote.terminal", false],
    ["remote.acp", true],
    ["remote.enabled", true],
  ]),
  writeSetting: vi.fn(async (_k: string, _v: unknown) => {}),
}));
vi.mock("@/lib/webSettings", () => ({
  useElevationStore: (sel: (s: { until: number }) => unknown) => sel({ until: 0 }),
  elevationLive: () => web.unlocked,
  needsElevation: () => false,
  readSettings: async () => web.values,
  writeSetting: web.writeSetting,
}));

vi.mock("@/lib/settingsRegistry", () => {
  const def = (key: string) => ({
    key,
    section: "remote",
    label: "remote.enable",
    kind: "bool",
    read: async () => false,
    write: async () => {},
  });
  return { SETTINGS: [def("remote.enabled"), def("remote.terminal"), def("remote.acp")] };
});

import { WebRegistrySection } from "./WebRegistrySection";

beforeEach(() => {
  web.unlocked = true;
  web.writeSetting.mockClear();
});

describe("the registry-driven web settings section", () => {
  it("renders only the allowed keys, with the window's values", async () => {
    render(<WebRegistrySection section="remote" keys={["remote.terminal", "remote.acp"]} />);
    await waitFor(() => expect(screen.getAllByRole("switch")).toHaveLength(2));
    const [terminal, acp] = screen.getAllByRole("switch");
    expect(terminal).toHaveAttribute("aria-checked", "false");
    expect(acp).toHaveAttribute("aria-checked", "true");
  });

  it("writes through the owner request and shows the new value", async () => {
    render(<WebRegistrySection section="remote" keys={["remote.terminal"]} />);
    await waitFor(() => expect(screen.getAllByRole("switch")).toHaveLength(1));
    await userEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(web.writeSetting).toHaveBeenCalledWith("remote.terminal", true));
    await waitFor(() => expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true"));
  });

  it("stays read-only until the owner unlocks", async () => {
    web.unlocked = false;
    render(<WebRegistrySection section="remote" keys={["remote.terminal"]} />);
    await waitFor(() => expect(screen.getAllByRole("switch")).toHaveLength(1));
    expect(screen.getByRole("switch")).toBeDisabled();
  });
});
