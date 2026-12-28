import { describe, expect, it } from "vitest";
import { PARENT_CHECK_MS, watchParent, type LifetimeHost } from "../../../../runtime/osd-plugin/lifetime";

function host(env: Record<string, string | undefined>, ppid: number) {
  const state = { ppid, exited: false, tick: null as null | (() => void), every: 0 };
  const h: LifetimeHost = {
    env,
    ppid: () => state.ppid,
    setInterval: (fn, ms) => {
      state.tick = fn;
      state.every = ms;
      return {};
    },
    exit: () => {
      state.exited = true;
    },
  };
  return { h, state };
}

describe("the app's OpenCode server ends with the app", () => {
  it("exits once its parent is gone and it was handed to init", () => {
    const { h, state } = host({ OSD_PARENT_PID: "4242" }, 4242);
    expect(watchParent(h)).toBe(true);
    expect(state.every).toBe(PARENT_CHECK_MS);
    state.tick?.();
    expect(state.exited).toBe(false);
    state.ppid = 1;
    state.tick?.();
    expect(state.exited).toBe(true);
  });

  it("does nothing for a server the app did not start itself", () => {
    // Started by hand: no variable.
    expect(watchParent(host({}, 4242).h)).toBe(false);
    // Started by an agent inside a conversation: the variable is inherited, the parent is a shell.
    expect(watchParent(host({ OSD_PARENT_PID: "4242" }, 777).h)).toBe(false);
    // Nonsense never matches init.
    expect(watchParent(host({ OSD_PARENT_PID: "1" }, 1).h)).toBe(false);
    expect(watchParent(host({ OSD_PARENT_PID: "x" }, 4242).h)).toBe(false);
  });
});
