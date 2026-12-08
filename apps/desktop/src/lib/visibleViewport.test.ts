import { afterEach, describe, expect, it, vi } from "vitest";
import { installVisibleViewport } from "./visibleViewport";

class FakeViewport extends EventTarget {
  height = 800;
  offsetTop = 0;
}

function setup(ua: string) {
  vi.stubGlobal("navigator", { userAgent: ua, maxTouchPoints: 5 });
  const vv = new FakeViewport();
  vi.stubGlobal("visualViewport", vv);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => (f(0), 0));
  document.head.innerHTML = '<meta name="viewport" content="width=device-width, initial-scale=1.0">';
  installVisibleViewport();
  return vv;
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130";

describe("visible viewport", () => {
  it("stops iOS from zooming onto a focused field, and leaves other phones alone", () => {
    setup(IPHONE);
    expect(document.querySelector("meta")!.content).toContain("maximum-scale=1");
    setup(ANDROID);
    expect(document.querySelector("meta")!.content).not.toContain("maximum-scale");
  });

  it("pins the app to the visible part and brings the focused field back into it", () => {
    const vv = setup(IPHONE);
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    const reveal = vi.fn();
    input.scrollIntoView = reveal;

    vv.height = 450;
    vv.offsetTop = 120;
    vv.dispatchEvent(new Event("resize"));
    expect(document.documentElement.style.getPropertyValue("--vv-height")).toBe("450px");
    expect(document.documentElement.style.getPropertyValue("--vv-top")).toBe("120px");
    expect(reveal).toHaveBeenCalledTimes(1);

    vv.dispatchEvent(new Event("scroll"));
    expect(reveal).toHaveBeenCalledTimes(1);
  });
});
