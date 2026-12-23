import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { deferPausedSelectionRepaint, terminalGpu } from "./terminalGpu";

function fakeTerm() {
  const element = document.createElement("div");
  const loseContext = vi.fn();
  const gl = { getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext } : null) };
  const term = {
    element,
    // The addon adds its canvas when loaded.
    loadAddon: vi.fn(() => {
      const canvas = document.createElement("canvas");
      canvas.getContext = (() => gl) as unknown as HTMLCanvasElement["getContext"];
      element.appendChild(canvas);
    }),
  };
  return { term: term as unknown as Terminal, loadAddon: term.loadAddon, loseContext };
}

const addon = () => ({ activate() {}, dispose: vi.fn(), onContextLoss: vi.fn() });

describe("terminal GPU", () => {
  it("is loaded once while on display and its context released when it leaves", () => {
    const { term, loadAddon, loseContext } = fakeTerm();
    const made: ReturnType<typeof addon>[] = [];
    const gpu = terminalGpu(term, () => {
      const a = addon();
      made.push(a);
      return a;
    });
    gpu.attach();
    gpu.attach();
    expect(loadAddon).toHaveBeenCalledTimes(1);
    gpu.release();
    expect(made[0].dispose).toHaveBeenCalledTimes(1);
    expect(loseContext).toHaveBeenCalledTimes(1);
    gpu.release();
    expect(loseContext).toHaveBeenCalledTimes(1);
    gpu.attach();
    expect(loadAddon).toHaveBeenCalledTimes(2);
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
