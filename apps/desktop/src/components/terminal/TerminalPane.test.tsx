import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { TerminalPane } from "./TerminalPane";

vi.mock("@/lib/tauri", () => ({ isTauri: true, isMacUA: () => true, logDebug: async () => {} }));
vi.mock("./terminalLinks", () => ({ registerTerminalLinks: () => ({ dispose() {} }) }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
// What `terminal_open` answers; a test sets a running shell's instead.
const opened = vi.hoisted(() => ({ value: { created: true } as Record<string, unknown> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "terminal_open" ? opened.value : null)),
  Channel: class {
    onmessage: (message: unknown) => void = () => {};
  },
}));

// The one xterm instance, and the key handler it was given when created.
// `cols` is what the fit addon measures; a test changes it to resize.
const xterm = vi.hoisted(() => ({
  keyHandler: null as ((e: KeyboardEvent) => boolean) | null,
  cols: 80,
  last: null as { options: Record<string, unknown>; cols: number; rows: number } | null,
  writes: [] as string[],
  /** The rows on screen, top first. */
  screen: [] as string[],
  /** xterm has stopped: no write finishes. */
  stalled: false,
  /** Inside a write's callback; a resize there is counted. */
  inWrite: 0,
  resizesInWrite: 0,
  /** What xterm's `onData` was given: typing, and xterm's own answers to a
   *  program's queries. */
  input: null as ((data: string) => void) | null,
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    resize(cols: number, rows: number) {
      if (xterm.inWrite) xterm.resizesInWrite++;
      this.cols = cols;
      this.rows = rows;
    }
    options: Record<string, unknown> = {};
    constructor(options: Record<string, unknown>) {
      xterm.last = this;
      this.options = { ...options };
    }
    unicode = { activeVersion: "" };
    loadAddon() {}
    attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) {
      xterm.keyHandler = fn;
    }
    open() {}
    focus() {}
    buffer = {
      active: { viewportY: 0, baseY: 0, getLine: (y: number) => ({ translateToString: () => xterm.screen[y] ?? "" }) },
    };
    reset() {
      xterm.writes.push("<reset>");
    }
    scrollToTop() {}
    scrollToLine() {}
    write(data: string, done?: () => void) {
      xterm.writes.push(data);
      if (xterm.stalled) return;
      xterm.inWrite++;
      try {
        done?.();
      } finally {
        xterm.inWrite--;
      }
    }
    onData(fn: (data: string) => void) {
      xterm.input = fn;
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    dispose() {}
  },
}));
const addon = class {
  fit() {}
  proposeDimensions() {
    return { cols: xterm.cols, rows: 24 };
  }
  dispose() {}
  onContextLoss() {}
  onDidChangeResults() {
    return { dispose() {} };
  }
  findNext() {
    return false;
  }
  clearDecorations() {}
};
vi.mock("@xterm/addon-fit", () => ({ FitAddon: addon }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: addon }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: addon }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: addon }));

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { cancelable: true, ...init });

// A pane on display has a box; jsdom lays nothing out, so every box is given one.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
});
afterEach(() => vi.restoreAllMocks());

describe("TerminalPane find", () => {
  it("opens on ⌘F and closes on Escape after the pane was remounted (as maximizing does)", async () => {
    const first = render(<TerminalPane leafId="t1" />);
    await waitFor(() => expect(xterm.keyHandler).not.toBeNull());
    first.unmount();
    // The terminal is parked and adopted by the next component; its key
    // handler is still the one bound at creation.
    render(<TerminalPane leafId="t1" />);

    const find = key({ key: "f", metaKey: true });
    act(() => void xterm.keyHandler!(find));
    expect(await screen.findByRole("textbox", { name: "Find" })).toBeInTheDocument();
    expect(find.defaultPrevented).toBe(true);

    // Escape from the terminal itself closes the bar, and is claimed so macOS
    // does not read it as "leave full screen".
    const esc = key({ key: "Escape" });
    let passedToShell = true;
    act(() => void (passedToShell = xterm.keyHandler!(esc)));
    expect(passedToShell).toBe(false);
    expect(esc.defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Find" })).not.toBeInTheDocument());

    // With the bar shut, Escape belongs to the shell again.
    expect(xterm.keyHandler!(key({ key: "Escape" }))).toBe(true);
  });

  it("leaves Ctrl+F to the shell on a Mac — it is the line editor's forward-char", async () => {
    render(<TerminalPane leafId="t2" />);
    await waitFor(() => expect(xterm.keyHandler).not.toBeNull());
    expect(xterm.keyHandler!(key({ key: "f", ctrlKey: true }))).toBe(true);
    expect(screen.queryByRole("textbox", { name: "Find" })).not.toBeInTheDocument();
  });
});

describe("TerminalPane resize", () => {
  it("tells the shell only the size the pane settles on, not every frame of an animation", async () => {
    let onResize: (() => void) | null = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        // Called as the browser does: with an entry for the observed box.
        constructor(cb: (entries: { contentRect: { width: number; height: number } }[]) => void) {
          onResize = () => cb([{ contentRect: { width: 600, height: 400 } }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    const box = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const boxH = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

    render(<TerminalPane leafId="t-resize" />);
    await waitFor(() => expect(onResize).not.toBeNull());
    vi.mocked(invoke).mockClear();

    // A sidebar animation: the grid loses a column per frame.
    for (let cols = 79; cols >= 70; cols--) {
      xterm.cols = cols;
      onResize!();
      await frame();
      await frame();
    }
    expect(invoke).not.toHaveBeenCalledWith("terminal_resize", expect.anything());

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("terminal_resize", { id: "t-resize", cols: 70, rows: 24 }),
    );
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "terminal_resize")).toHaveLength(1);

    box.mockRestore();
    boxH.mockRestore();
    vi.unstubAllGlobals();
    xterm.cols = 80;
  });
});

describe("TerminalPane font", () => {
  it("opens the terminal only once its web font has loaded, so the cell is measured in it", async () => {
    const pending: (() => void)[] = [];
    const load = vi.fn(() => new Promise<FontFace[]>((r) => pending.push(() => r([]))));
    Object.defineProperty(document, "fonts", { value: { load }, configurable: true });
    xterm.keyHandler = null;
    try {
      render(<TerminalPane leafId="font-1" />);
      await waitFor(() => expect(load).toHaveBeenCalled());
      expect(String(load.mock.calls[0])).toContain("JetBrains Mono");
      await new Promise((r) => setTimeout(r, 20));
      expect(xterm.keyHandler).toBeNull();
      pending.forEach((done) => done());
      await waitFor(() => expect(xterm.keyHandler).not.toBeNull());
    } finally {
      delete (document as { fonts?: unknown }).fonts;
    }
  });
});

describe("TerminalPane theme", () => {
  it("repaints in the new theme when the app switches theme", async () => {
    const root = document.documentElement;
    root.style.setProperty("--surface", "#ffffff");
    xterm.keyHandler = null;
    render(<TerminalPane leafId="theme-1" />);
    await waitFor(() => expect(xterm.keyHandler).not.toBeNull());
    expect((xterm.last!.options.theme as { background: string }).background).toBe("#ffffff");

    root.style.setProperty("--surface", "#1e1d24");
    root.dataset.theme = "dark";
    await waitFor(() =>
      expect((xterm.last!.options.theme as { background: string }).background).toBe("#1e1d24"),
    );
    delete root.dataset.theme;
    root.style.removeProperty("--surface");
  });
});

describe("TerminalPane reopen", () => {
  /** The output channel the pane subscribed with. */
  const subscribed = () => {
    const call = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "terminal_subscribe")!;
    const args = call[1] as { onEvent: { onmessage: (m: unknown) => void } };
    return { args: call[1], send: (m: unknown) => args.onEvent.onmessage(m) };
  };
  const reopen = async (leafId: string, cols = 61, rows = 22) => {
    opened.value = { created: false, cols, rows };
    vi.mocked(invoke).mockClear();
    xterm.writes = [];
    render(<TerminalPane leafId={leafId} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_subscribe", expect.anything()));
    opened.value = { created: true };
  };

  it("starts at the running shell's size and draws the host's screen of it, then the output after it", async () => {
    await reopen("reopen-1");
    expect([xterm.last!.cols, xterm.last!.rows]).toEqual([61, 22]);
    const { args, send } = subscribed();
    expect(Object.keys(args as object).sort()).toEqual(["id", "onEvent"]);
    send({ kind: "screen", cols: 61, rows: 22 });
    send({ kind: "data", data: "<screen>" });
    send({ kind: "data", data: "live" });
    expect(xterm.writes).toEqual(["<reset>", "<screen>", "live"]);
  });

  it("draws the screen at the size it was drawn at", async () => {
    await reopen("reopen-2");
    // The shell was resized between the open and the screen.
    subscribed().send({ kind: "screen", cols: 70, rows: 20 });
    expect([xterm.last!.cols, xterm.last!.rows]).toEqual([70, 20]);
  });

  const box = () => document.querySelector<HTMLElement>(".overflow-clip")!;

  it("stays out of sight until the screen is redrawn at the pane's size", async () => {
    await reopen("reopen-3");
    const { send } = subscribed();
    xterm.screen = ["an earlier line of output", "turn line 1 of the latest turn", "turn line 2"];
    act(() => send({ kind: "screen", cols: 61, rows: 22 }));
    act(() => send({ kind: "data", data: "<screen>" }));
    // The pane is 80x24, the shell 61x22: the screen is drawn at 61x22 and
    // the shell told the pane's size.
    act(() => send({ kind: "control", by: null, cols: 61, rows: 22 }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_resize", { id: "reopen-3", cols: 80, rows: 24 }));
    expect(box().style.visibility).toBe("hidden");
    // Out of sight, but not blank: the skeleton covers it (index.css).
    expect(box()).toHaveAttribute("data-pending");

    const erase = `\x1b[H${"\x1b[2K\x1b[1B".repeat(24)}\x1b[H`;
    act(() => send({ kind: "data", data: `${erase}turn line 1 of the latest turn\nturn line 2\x1b[?25h` }));
    await waitFor(() => expect(box().style.visibility).toBe(""));
    expect(box()).not.toHaveAttribute("data-pending");
    expect([xterm.last!.cols, xterm.last!.rows]).toEqual([80, 24]);
    xterm.screen = [];
  });

  it("shows at once a screen at the pane's own size", async () => {
    await reopen("reopen-4", 80, 24);
    const { send } = subscribed();
    act(() => send({ kind: "screen", cols: 80, rows: 24 }));
    act(() => send({ kind: "data", data: "<screen>" }));
    act(() => send({ kind: "control", by: null, cols: 80, rows: 24 }));
    await waitFor(() => expect(box().style.visibility).toBe(""));
    expect(invoke).not.toHaveBeenCalledWith("terminal_resize", expect.anything());
  });
});

describe("TerminalPane control", () => {
  it("follows the view in control, masked, and takes the shell back at its own size", async () => {
    vi.mocked(invoke).mockClear();
    render(<TerminalPane leafId="ctl-1" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_subscribe", expect.anything()));
    const call = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "terminal_subscribe")!;
    const send = (m: unknown) => (call[1] as { onEvent: { onmessage: (m: unknown) => void } }).onEvent.onmessage(m);

    // A browser tab controls it: the pane takes its size and types nothing.
    act(() => send({ kind: "control", by: { id: "tab1", kind: "web" }, cols: 50, rows: 21 }));
    expect(await screen.findByText("The browser is in control")).toBeInTheDocument();
    await waitFor(() => expect([xterm.last!.cols, xterm.last!.rows]).toEqual([50, 21]));
    expect(xterm.last!.options.disableStdin).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith("terminal_resize", expect.anything());

    act(() => screen.getByRole("button", { name: "Take over this one" }).click());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_claim", { id: "ctl-1", cols: 80, rows: 24 }));
    await waitFor(() => expect(screen.queryByText("The browser is in control")).not.toBeInTheDocument());
    expect(xterm.last!.options.disableStdin).toBe(false);
  });

  it("takes a size it did not ask for as a resize, then asks for its own back", async () => {
    vi.mocked(invoke).mockClear();
    render(<TerminalPane leafId="ctl-2" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_subscribe", expect.anything()));
    const call = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "terminal_subscribe")!;
    const send = (m: unknown) => (call[1] as { onEvent: { onmessage: (m: unknown) => void } }).onEvent.onmessage(m);

    // Still this window's, but sized from elsewhere: its repaint is spliced at
    // that size, not drawn over the old screen as a copy.
    act(() => send({ kind: "control", by: { id: "desktop", kind: "desktop" }, cols: 50, rows: 21 }));
    await waitFor(() => expect([xterm.last!.cols, xterm.last!.rows]).toEqual([50, 21]));
    expect(screen.queryByText(/is in control/)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("terminal_resize", { id: "ctl-2", cols: 80, rows: 24 }),
    );
  });
});

describe("TerminalPane off display", () => {
  const hidden = async (run: () => Promise<void>) => {
    const proto = HTMLElement.prototype as { checkVisibility?: () => boolean };
    const had = proto.checkVisibility;
    proto.checkVisibility = () => false;
    try {
      await run();
    } finally {
      proto.checkVisibility = had;
    }
  };

  it("takes no control on xterm's own answer to a program's query, with no box to measure", async () => {
    // A pane built again on a hidden Screen, nobody in control yet: Codex asks
    // where the cursor is, xterm answers. Taking over there sized the shell
    // 11x5 from the unlaid box.
    await hidden(async () => {
      vi.mocked(invoke).mockClear();
      render(<TerminalPane leafId="off-2" />);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_subscribe", expect.anything()));
      act(() => xterm.input?.("\x1b[12;1R"));
      await new Promise((r) => setTimeout(r, 100));
      expect(invoke).not.toHaveBeenCalledWith("terminal_claim", expect.anything());
      expect(invoke).not.toHaveBeenCalledWith("terminal_resize", expect.anything());
    });
  });

  it("is not built again while off display, however long a write takes", async () => {
    await hidden(async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        vi.mocked(invoke).mockClear();
        render(<TerminalPane leafId="off-3" />);
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_subscribe", expect.anything()));
        const call = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "terminal_subscribe")!;
        const send = (m: unknown) => (call[1] as { onEvent: { onmessage: (m: unknown) => void } }).onEvent.onmessage(m);
        const first = xterm.last;
        vi.mocked(invoke).mockClear();
        xterm.stalled = true;
        act(() => send({ kind: "data", data: "slowed, not stuck" }));
        act(() => void vi.advanceTimersByTime(20_000));
        // A rebuild opens the terminal again, a moment later.
        await new Promise((r) => setTimeout(r, 300));
        expect(invoke).not.toHaveBeenCalledWith("terminal_open", expect.anything());
        expect(xterm.last).toBe(first);
      } finally {
        xterm.stalled = false;
        vi.useRealTimers();
      }
    });
  });

  it("tells the shell no size while its Screen is not on display", async () => {
    // A warm Screen: laid out by nobody (content-visibility: hidden), so its
    // box is not zero but its size is nonsense.
    const proto = HTMLElement.prototype as { checkVisibility?: () => boolean };
    const had = proto.checkVisibility;
    proto.checkVisibility = () => false;
    try {
      vi.mocked(invoke).mockClear();
      render(<TerminalPane leafId="off-1" />);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_subscribe", expect.anything()));
      const call = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "terminal_subscribe")!;
      const send = (m: unknown) => (call[1] as { onEvent: { onmessage: (m: unknown) => void } }).onEvent.onmessage(m);
      act(() => send({ kind: "control", by: { id: "desktop", kind: "desktop" }, cols: 50, rows: 21 }));
      await new Promise((r) => setTimeout(r, 400));
      expect(invoke).not.toHaveBeenCalledWith("terminal_resize", expect.anything());
    } finally {
      proto.checkVisibility = had;
    }
  });
});

describe("TerminalPane repaint", () => {
  const erase = `\x1b[H${"\x1b[2K\x1b[1B".repeat(24)}\x1b[H`;
  const open = async (leafId: string) => {
    vi.mocked(invoke).mockClear();
    render(<TerminalPane leafId={leafId} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_subscribe", expect.anything()));
    const call = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "terminal_subscribe")!;
    const send = (m: unknown) => (call[1] as { onEvent: { onmessage: (m: unknown) => void } }).onEvent.onmessage(m);
    act(() => send({ kind: "control", by: { id: "desktop", kind: "desktop" }, cols: 80, rows: 24 }));
    xterm.writes = [];
    return send;
  };
  afterEach(() => {
    xterm.screen = [];
  });

  it("builds the pane again from the shell's output when xterm stops finishing writes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const send = await open("stuck-1");
      const first = xterm.last;
      vi.mocked(invoke).mockClear();
      xterm.stalled = true;
      act(() => send({ kind: "data", data: "typed, never drawn" }));
      act(() => void vi.advanceTimersByTime(4_000));
      expect(invoke).not.toHaveBeenCalledWith("terminal_open", expect.anything());
      xterm.stalled = false;
      act(() => void vi.advanceTimersByTime(2_000));
      // A new xterm, opened on the running shell: the saved screen and the output after it.
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_subscribe", expect.anything()));
      expect(invoke).toHaveBeenCalledWith("terminal_open", expect.anything());
      expect(xterm.last).not.toBe(first);
    } finally {
      xterm.stalled = false;
      vi.useRealTimers();
    }
  });

  it("splices a repaint Claude Code makes on its own, as one that answers a resize", async () => {
    const send = await open("own-1");
    xterm.screen = ["an earlier line of output", "turn line 1 of the latest turn", "turn line 2"];
    act(() => send({ kind: "data", data: `before${erase}turn line 1 of the latest turn\nturn line 2\x1b[?25h after` }));
    // Not the erase as sent: the old rows are cleared from where the repaint
    // lines up, and the turn written from there.
    await waitFor(() => expect(xterm.writes.join("")).toContain("turn line 2\x1b[?25h after"));
    expect(xterm.writes.join("")).not.toContain(erase);
    expect(xterm.writes).toContain("\x1b[2;1H\x1b[J");
  });

  it("resizes outside xterm's write callbacks, where xterm 6 would replay the write", async () => {
    const send = await open("own-3");
    xterm.resizesInWrite = 0;
    xterm.screen = ["an earlier line of output", "turn line 1 of the latest turn", "turn line 2"];
    act(() => send({ kind: "data", data: `before${erase}turn line 1 of the latest turn\nturn line 2\x1b[?25h after` }));
    await waitFor(() => expect(xterm.writes.join("")).toContain("turn line 2\x1b[?25h after"));
    expect(xterm.resizesInWrite).toBe(0);
  });

  it("writes a repaint of its own that lines up with nothing as sent: /clear's new screen", async () => {
    const send = await open("own-2");
    xterm.screen = ["recap: what the previous session found", "❯ /clear"];
    act(() => send({ kind: "data", data: `${erase}Claude Code v2.1.312\nOpus 5.5 with medium effort\x1b[?25h` }));
    await waitFor(() =>
      expect(xterm.writes.join("")).toBe(`${erase}Claude Code v2.1.312\nOpus 5.5 with medium effort\x1b[?25h`),
    );
  });
});
