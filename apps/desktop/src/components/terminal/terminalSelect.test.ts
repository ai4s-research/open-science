import { afterEach, describe, expect, it, vi } from "vitest";
import { keepInputMethodOutOfDrags } from "./terminalSelect";

// jsdom has no PointerEvent: a MouseEvent carrying its pointerType.
const pointer = (type: string, x: number, y: number, init: { button?: number; pointerType?: string } = {}) =>
  Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: init.button ?? 0 }), {
    pointerType: init.pointerType ?? "mouse",
  });

function setup() {
  const container = document.createElement("div");
  const textarea = document.createElement("textarea");
  container.appendChild(textarea);
  document.body.appendChild(container);
  textarea.focus();
  const focus = vi.fn(() => textarea.focus());
  const undo = keepInputMethodOutOfDrags(container, textarea, focus);
  return { container, textarea, focus, undo };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("keepInputMethodOutOfDrags", () => {
  it("lets go of the keyboard while a selection is dragged, and takes it back on release", () => {
    const { container, textarea, focus } = setup();
    container.dispatchEvent(pointer("pointerdown", 10, 10));
    window.dispatchEvent(pointer("pointermove", 11, 10));
    expect(document.activeElement).toBe(textarea);
    window.dispatchEvent(pointer("pointermove", 40, 30));
    expect(document.activeElement).not.toBe(textarea);
    window.dispatchEvent(pointer("pointerup", 40, 30));
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textarea);
  });

  it("leaves a click, a right button and a touch alone", () => {
    const { container, focus } = setup();
    container.dispatchEvent(pointer("pointerdown", 10, 10));
    window.dispatchEvent(pointer("pointerup", 10, 10));
    container.dispatchEvent(pointer("pointerdown", 10, 10, { button: 2 }));
    window.dispatchEvent(pointer("pointermove", 80, 80));
    window.dispatchEvent(pointer("pointerup", 80, 80));
    container.dispatchEvent(pointer("pointerdown", 10, 10, { pointerType: "touch" }));
    window.dispatchEvent(pointer("pointermove", 80, 80));
    window.dispatchEvent(pointer("pointerup", 80, 80));
    expect(focus).not.toHaveBeenCalled();
  });
});
