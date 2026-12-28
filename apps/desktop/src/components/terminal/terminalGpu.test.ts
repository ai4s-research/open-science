import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { deferPausedSelectionRepaint, GPU_BUDGET, resetTerminalGpu, terminalGpu } from "./terminalGpu";

function fakeTerm() {
  const element = document.createElement("div");
  const loseContext = vi.fn();
  const restoreContext = vi.fn();
  const gl = { getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext, restoreContext } : null) };
  const term = {
    element,
    // The addon adds its canvas when loaded.
    loadAddon: vi.fn(() => {
      const canvas = document.createElement("canvas");
      canvas.getContext = (() => gl) as unknown as HTMLCanvasElement["getContext"];
      element.appendChild(canvas);
    }),
  };
  return { term: term as unknown as Terminal, loadAddon: term.loadAddon, loseContext, restoreContext };
}

const addon = () => ({ activate() {}, dispose: vi.fn(), onContextLoss: vi.fn() });

describe("terminal GPU", () => {
  beforeEach(() => resetTerminalGpu());

  it("is made once, kept off display, and released with its terminal", () => {
    const { term, loadAddon, loseContext } = fakeTerm();
    const made: ReturnType<typeof addon>[] = [];
    const gpu = terminalGpu(term, () => {
      const a = addon();
      made.push(a);
      return a;
    });
    gpu.show();
    gpu.hide();
    gpu.show();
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

  it("past the budget suspends the least recently shown off display, and restores it when shown", () => {
    const terms = Array.from({ length: GPU_BUDGET + 1 }, () => fakeTerm());
    const gpus = terms.map(({ term }) => terminalGpu(term, addon));
    // Screen A: the first half, then Screen B: the rest.
    for (const g of gpus.slice(0, GPU_BUDGET)) g.show();
    for (const g of gpus.slice(0, GPU_BUDGET)) g.hide();
    gpus[GPU_BUDGET].show();
    expect(terms[0].loseContext).toHaveBeenCalledTimes(1);
    expect(terms.slice(1).every((t) => t.loseContext.mock.calls.length === 0)).toBe(true);
    // Back to the first: restored, and the next least recent off display makes room.
    gpus[0].show();
    expect(terms[0].restoreContext).toHaveBeenCalledTimes(1);
    expect(terms[1].loseContext).toHaveBeenCalledTimes(1);
    // Never one on display, however many are.
    expect(terms[GPU_BUDGET].loseContext).not.toHaveBeenCalled();
  });

  it("falls back only on a loss it did not ask for", () => {
    const { term } = fakeTerm();
    let lost: () => void = () => {};
    const a = { activate() {}, dispose: vi.fn(), onContextLoss: (l: () => void) => (lost = l) };
    const gpu = terminalGpu(term, () => a);
    gpu.show();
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
