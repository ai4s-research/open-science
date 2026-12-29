import { afterEach, describe, expect, it, vi } from "vitest";
import { keepInputMethodOutOfDrags } from "./terminalSelect";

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
