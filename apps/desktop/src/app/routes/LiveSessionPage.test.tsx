import { describe, expect, it } from "vitest";
import { revealOrder, screenVisibility } from "./LiveSessionPage";

describe("how a Screen is hidden", () => {
  it("shows the active one", () => {
    const { className, style } = screenVisibility(true);
    expect(className).toBe("absolute inset-0");
    expect(style).toBeUndefined();
  });

  it("makes a hidden Screen untouchable, not merely unpainted", () => {
    const { className, style } = screenVisibility(false);

    // `content-visibility: hidden` skips the subtree's LAYOUT, which is why a
    // hidden Screen is cheap to keep. But it leaves the element in the hit-test
    // tree, and a hidden Screen is `absolute inset-0` over the live one — so on
    // its own it turns into an invisible sheet that eats every wheel, click and
    // keystroke. `invisible` is what makes it untouchable. Both, or neither
    // works.
    expect(style).toEqual({ contentVisibility: "hidden" });
    expect(className).toContain("invisible");
    // …and NOT display:none, which throws its layout away.
    expect(className).not.toContain("hidden");
  });
});

describe("which pane is shown next", () => {
  it("the focused pane first, then the rest in order, none twice", () => {
    expect(revealOrder(["a", "b", "c"], "b", new Set())).toEqual(["b", "a", "c"]);
    expect(revealOrder(["a", "b", "c"], "b", new Set(["b"]))).toEqual(["a", "c"]);
    expect(revealOrder(["a", "b"], null, new Set(["a", "b"]))).toEqual([]);
  });
});
