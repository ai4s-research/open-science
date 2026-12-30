import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { deferPausedSelectionRepaint, GPU_BUDGET, resetTerminalGpu, terminalGpu } from "./terminalGpu";

function fakeTerm() {
  const element = document.createElement("div");
  let rendered: (() => void) | null = null;
  const loseContext = vi.fn();
  const restoreContext = vi.fn();
  const gl = { getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext, restoreContext } : null) };
  const term = {
    element,
    onRender: (cb: () => void) => {
      rendered = cb;
      return { dispose: () => (rendered = null) };
    },
    // The addon adds its canvas when loaded.
    loadAddon: vi.fn(() => {
      const canvas = document.createElement("canvas");
      canvas.getContext = (() => gl) as unknown as HTMLCanvasElement["getContext"];
      element.appendChild(canvas);
    }),
  };
  const canvas = () => element.querySelector("canvas")!;
  return {
    term: term as unknown as Terminal,
    loadAddon: term.loadAddon,
    loseContext,
    restoreContext,
    /** The browser's events for the context, and xterm's next frame. */
    lost: () => canvas().dispatchEvent(new Event("webglcontextlost")),
    restored: () => canvas().dispatchEvent(new Event("webglcontextrestored")),
    draw: () => rendered?.(),
  };
}

const addon = () => ({ activate() {}, dispose: vi.fn(), onContextLoss: vi.fn() });

/** Lets a switch settle (a microtask) and a restore asked after a loss run. */
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("terminal GPU", () => {
  beforeEach(() => resetTerminalGpu());

  it("is made once, kept off display, and released with its terminal", async () => {
    const { term, loadAddon, loseContext } = fakeTerm();
    const made: ReturnType<typeof addon>[] = [];
    const gpu = terminalGpu(term, () => {
      const a = addon();
      made.push(a);
      return a;
    });
    gpu.show();
    await flush();
    gpu.hide();
    await flush();
    gpu.show();
    await flush();
    // Leaving the Screen and coming back swaps no renderer.
    expect(loadAddon).toHaveBeenCalledTimes(1);
    expect(made[0].dispose).not.toHaveBeenCalled();
    expect(loseContext).not.toHaveBeenCalled();
    gpu.release();
    expect(made[0].dispose).toHaveBeenCalledTimes(1);
    expect(loseContext).toHaveBeenCalledTimes(1);
    gpu.release();
    expect(loseContext).toHaveBeenCalledTimes(1);
  });

  it("decides a switch once: never suspends a terminal of the Screen being shown", async () => {
    // Two Screens of 8: more than the budget together. Each terminal hears of
    // a switch on its own, in the order they were made, so going back to A
    // reaches A's terminals before B's are told they left.
    const a = Array.from({ length: 8 }, () => fakeTerm());
    const b = Array.from({ length: 8 }, () => fakeTerm());
    const ga = a.map((t) => terminalGpu(t.term, addon));
    const gb = b.map((t) => terminalGpu(t.term, addon));
    for (const g of ga) g.show();
    await flush();
    for (const g of ga) g.hide();
    for (const g of gb) g.show();
    await flush();
    expect(a.map((t) => t.loseContext.mock.calls.length)).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
    for (const t of a.slice(0, 4)) t.lost();
    await flush();

    for (const g of ga) g.show();
    for (const g of gb) g.hide();
    await flush();
    // A's suspended ones come back, and room is made on B, the Screen left.
    expect(a.map((t) => t.restoreContext.mock.calls.length)).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
    expect(a.map((t) => t.loseContext.mock.calls.length)).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
    expect(b.map((t) => t.loseContext.mock.calls.length)).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
  });

  it("restores a context only after the browser has said it is lost", async () => {
    const t = fakeTerm();
    const gpu = terminalGpu(t.term, addon);
    gpu.show();
    await flush();
    gpu.hide();
    const others = Array.from({ length: GPU_BUDGET }, () => terminalGpu(fakeTerm().term, addon));
    for (const g of others) g.show();
    await flush();
    expect(t.loseContext).toHaveBeenCalledTimes(1);
    // Shown again before the loss landed: a restore now would be refused.
    gpu.show();
    for (const g of others.slice(0, 1)) g.hide();
    await flush();
    expect(t.restoreContext).not.toHaveBeenCalled();
    t.lost();
    await flush();
    expect(t.restoreContext).toHaveBeenCalledTimes(1);
  });

  it("is pending from the loss until the first frame drawn with the restored context", async () => {
    const t = fakeTerm();
    const pending: boolean[] = [];
    const gpu = terminalGpu(t.term, addon, (p) => pending.push(p));
    gpu.show();
    await flush();
    gpu.hide();
    // Off display: suspended to make room, and the skeleton goes up there, so
    // the Screen is never shown blank.
    const others = Array.from({ length: GPU_BUDGET }, () => terminalGpu(fakeTerm().term, addon));
    for (const g of others) g.show();
    await flush();
    t.lost();
    expect(pending).toEqual([true]);
    gpu.show();
    others[0].hide();
    await flush();
    expect(t.restoreContext).toHaveBeenCalledTimes(1);
    t.restored();
    expect(pending).toEqual([true]);
    t.draw();
    expect(pending).toEqual([true, false]);
  });

  it("loses again a context restored after it was suspended again", async () => {
    const t = fakeTerm();
    const pending: boolean[] = [];
    const gpu = terminalGpu(t.term, addon, (p) => pending.push(p));
    gpu.show();
    await flush();
    gpu.hide();
    const others = Array.from({ length: GPU_BUDGET }, () => terminalGpu(fakeTerm().term, addon));
    for (const g of others) g.show();
    await flush();
    t.lost();
    // Shown, then left and pushed out again before the restore landed.
    gpu.show();
    others[0].hide();
    await flush();
    gpu.hide();
    others[0].show();
    await flush();
    t.restored();
    expect(t.loseContext).toHaveBeenCalledTimes(2);
    t.draw();
    expect(pending).toEqual([true]);
  });

  it("falls back only on a loss it did not ask for", async () => {
    const { term } = fakeTerm();
    let lost: () => void = () => {};
    const a = { activate() {}, dispose: vi.fn(), onContextLoss: (l: () => void) => (lost = l) };
    const gpu = terminalGpu(term, () => a);
    gpu.show();
    await flush();
    lost();
    expect(a.dispose).toHaveBeenCalledTimes(1);
  });

  it("a paused terminal keeps its selection for the repaint on resume", () => {
    const original = vi.fn();
    const service = {
      _isPaused: true,
      _needsSelectionRefresh: false,
      _needsFullRefresh: false,
      _selectionState: { start: undefined, end: undefined, columnSelectMode: false },
      handleSelectionChanged: original,
    };
    const term = { _core: { _renderService: service } } as unknown as Terminal;
    deferPausedSelectionRepaint(term);
    service.handleSelectionChanged([0, 1], [3, 1], false);
    expect(original).not.toHaveBeenCalled();
    expect(service).toMatchObject({
      _needsSelectionRefresh: true,
      _needsFullRefresh: true,
      _selectionState: { start: [0, 1], end: [3, 1] },
    });
    service._isPaused = false;
    service.handleSelectionChanged([0, 2], [3, 2], false);
    expect(original).toHaveBeenCalledWith([0, 2], [3, 2], false);
  });
});
