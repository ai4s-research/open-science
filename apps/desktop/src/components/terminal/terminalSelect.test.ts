import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeOsc52Text,
  keepInputMethodOutOfDrags,
  keepSelectionInMouseApps,
  registerOsc52Clipboard,
} from "./terminalSelect";

// xterm 6 reaches for a 2D canvas on import and measures glyph widths with it
// when it opens; jsdom has none. Hoisted so it is in place before the import.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = (() => ({
    measureText: () => ({ width: 7 }),
  })) as unknown as HTMLCanvasElement["getContext"];
});

// jsdom has no PointerEvent: a MouseEvent carrying its pointerType.
const pointer = (type: string, init: { button?: number; pointerType?: string } = {}) =>
  Object.assign(new MouseEvent(type, { bubbles: true, button: init.button ?? 0 }), {
    pointerType: init.pointerType ?? "mouse",
  });

function setup() {
  const container = document.createElement("div");
  const textarea = document.createElement("textarea");
  container.appendChild(textarea);
  document.body.appendChild(container);
  // Like xterm: a press focuses the field.
  container.addEventListener("mousedown", () => textarea.focus());
  textarea.focus();
  const focus = vi.fn(() => textarea.focus());
  const guard = keepInputMethodOutOfDrags(container, textarea, focus);
  return { container, textarea, focus, guard };
}

const press = (el: HTMLElement, init?: { button?: number; pointerType?: string }) => {
  el.dispatchEvent(pointer("pointerdown", init));
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: init?.button ?? 0 }));
};

function openRealXterm(withFix: boolean, isMac = true) {
  const term = new Terminal({
    allowProposedApi: true,
    cols: 80,
    rows: 24,
    macOptionClickForcesSelection: true,
  });
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  term.open(parent);
  if (withFix) keepSelectionInMouseApps(term, isMac);
  return {
    term,
    cleanup: () => {
      term.dispose();
      parent.remove();
    },
  };
}

function writeSync(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("keepInputMethodOutOfDrags", () => {
  it("lets go of the keyboard on press, after xterm focuses, and takes it back on release", () => {
    const { container, textarea, focus } = setup();
    press(container);
    expect(document.activeElement).not.toBe(textarea);
    textarea.focus();
    window.dispatchEvent(pointer("pointermove"));
    expect(document.activeElement).not.toBe(textarea);
    window.dispatchEvent(pointer("pointerup"));
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textarea);
  });

  it("owns the focus changes it makes, and only those", () => {
    const { container, textarea, guard } = setup();
    // xterm reports focus from inside the blur and focus events.
    const seen: boolean[] = [];
    textarea.addEventListener("blur", () => seen.push(guard.ownFocusChange()));
    textarea.addEventListener("focus", () => seen.push(guard.ownFocusChange()));
    press(container);
    window.dispatchEvent(pointer("pointerup"));
    expect(seen).toEqual([true, true]);
    expect(guard.ownFocusChange()).toBe(false);
    // The user leaving the terminal is theirs.
    textarea.blur();
    expect(seen).toEqual([true, true, false]);
  });

  it("leaves a right button and a touch alone", () => {
    const { container, textarea, focus } = setup();
    press(container, { button: 2 });
    window.dispatchEvent(pointer("pointerup"));
    press(container, { pointerType: "touch" });
    window.dispatchEvent(pointer("pointerup"));
    expect(document.activeElement).toBe(textarea);
    expect(focus).not.toHaveBeenCalled();
  });
});

interface TestInternals {
  _mouseService: {
    _triggerMouseEvent(event: {
      col: number;
      row: number;
      x: number;
      y: number;
      button: number;
      action: number;
      ctrl: boolean;
      alt: boolean;
      shift: boolean;
    }): boolean;
  };
  _selectionService: {
    shouldForceSelection(event: MouseEvent): boolean;
    rightClickSelect(event: MouseEvent): void;
  };
}

const mouseReport = (button: number, action: number, col = 4, row = 0) => ({
  col,
  row,
  x: col * 8,
  y: row * 16,
  button,
  action,
  ctrl: false,
  alt: false,
  shift: false,
});

describe("keepSelectionInMouseApps", () => {
  it("xterm still clears selection on ?1003h hover on its own (remove workaround once this fails)", async () => {
    const { term, cleanup } = openRealXterm(false);
    try {
      await writeSync(term, "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006hHello codex and pi");
      term.select(0, 0, 11);
      expect(term.getSelection()).toBe("Hello codex");
      const core = (term as unknown as { _core: TestInternals })._core;
      core._mouseService._triggerMouseEvent(mouseReport(3, 32, 12, 0));
      expect(term.getSelection()).toBe("");
    } finally {
      cleanup();
    }
  });

  it("keeps selection across ?1003h hover and wheel while still forwarding them to the program", async () => {
    const { term, cleanup } = openRealXterm(true);
    try {
      await writeSync(term, "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006hHello codex and pi");
      const sent: string[] = [];
      term.onData((d) => sent.push(d));
      term.select(0, 0, 11);
      const core = (term as unknown as { _core: TestInternals })._core;
      // Hover move (button=3, action=32) and wheel up (button=4, action=0)
      core._mouseService._triggerMouseEvent(mouseReport(3, 32, 12, 0));
      core._mouseService._triggerMouseEvent(mouseReport(4, 0, 12, 0));
      expect(term.getSelection()).toBe("Hello codex");
      expect(sent).toEqual(["\x1b[<35;13;1M", "\x1b[<64;13;1M"]);
      // Left-click (button=0, action=1) still reaches the program and clears selection.
      core._mouseService._triggerMouseEvent(mouseReport(0, 1, 2, 0));
      expect(term.getSelection()).toBe("");
      expect(sent[2]).toBe("\x1b[<0;3;1M");
    } finally {
      cleanup();
    }
  });

  it("suppresses right-click mouse reports and rightClickSelect while text is selected", async () => {
    const { term, cleanup } = openRealXterm(true);
    try {
      await writeSync(term, "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006hHello codex and pi");
      const sent: string[] = [];
      term.onData((d) => sent.push(d));
      term.select(0, 0, 11);
      const core = (term as unknown as { _core: TestInternals })._core;
      expect(core._mouseService._triggerMouseEvent(mouseReport(2, 1, 14, 0))).toBe(false);
      core._selectionService.rightClickSelect(new MouseEvent("contextmenu", { button: 2 }));
      expect(term.getSelection()).toBe("Hello codex");
      expect(sent).toEqual([]);
      // With no selection, right-click still reaches the program.
      term.clearSelection();
      expect(core._mouseService._triggerMouseEvent(mouseReport(2, 1, 14, 0))).toBe(true);
      expect(sent).toEqual(["\x1b[<2;15;1M"]);
    } finally {
      cleanup();
    }
  });

  it("accepts Shift+drag as well as Option+drag on macOS", () => {
    const { term, cleanup } = openRealXterm(false, true);
    try {
      const core = (term as unknown as { _core: TestInternals })._core;
      // Pin macOS xterm's native behavior (Option-only; jsdom's navigator.platform is not Mac).
      core._selectionService.shouldForceSelection = (e) => e.altKey;
      keepSelectionInMouseApps(term, true);
      expect(core._selectionService.shouldForceSelection(new MouseEvent("mousedown", { button: 0, altKey: true }))).toBe(true);
      expect(core._selectionService.shouldForceSelection(new MouseEvent("mousedown", { button: 0, shiftKey: true }))).toBe(true);
      expect(core._selectionService.shouldForceSelection(new MouseEvent("mousedown", { button: 2, shiftKey: true }))).toBe(false);
      expect(core._selectionService.shouldForceSelection(new MouseEvent("mousedown", { button: 0 }))).toBe(false);
    } finally {
      cleanup();
    }
  });
});

describe("registerOsc52Clipboard", () => {
  it("decodes UTF-8 base64 payloads including CJK and emoji, and rejects invalid ones", () => {
    const text = "中文复制测试 🚀\nline 2";
    const encoded = Buffer.from(text, "utf8").toString("base64");
    expect(decodeOsc52Text(encoded)).toBe(text);
    // Unpadded and line-wrapped base64
    expect(decodeOsc52Text(encoded.replace(/=+$/, "").replace(/(.{8})/g, "$1\n"))).toBe(text);
    expect(decodeOsc52Text("")).toBeNull();
    expect(decodeOsc52Text("?")).toBeNull();
    expect(decodeOsc52Text("!!!not-base64!!!")).toBeNull();
  });

  it("writes OSC 52 text to clipboard when allowed, and ignores queries or hidden panes", async () => {
    const { term, cleanup } = openRealXterm(true);
    let allowed = true;
    const copied: string[] = [];
    const osc52 = registerOsc52Clipboard(term, (text) => {
      copied.push(text);
    }, () => allowed);
    try {
      const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
      await writeSync(term, `\x1b]52;c;${b64("hello 中文")}\x07`);
      await writeSync(term, `\x1b]52;;${b64("second")}\x1b\\`);
      // Clipboard read query must be ignored.
      await writeSync(term, "\x1b]52;c;?\x07");
      // Hidden / non-controlling pane must not overwrite clipboard.
      allowed = false;
      await writeSync(term, `\x1b]52;c;${b64("hidden")}\x07`);
      expect(copied).toEqual(["hello 中文", "second"]);
    } finally {
      osc52.dispose();
      cleanup();
    }
  });
});
