import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLD_MAX_MS, holdSynchronizedUpdates } from "./terminalSync";

const BEGIN = "\x1b[?2026h";
const END = "\x1b[?2026l";

function setup() {
  const written: string[] = [];
  const hold = holdSynchronizedUpdates((text) => written.push(text));
  return { hold, written };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("holdSynchronizedUpdates", () => {
  it("writes output with no update open as it comes", () => {
    const { hold, written } = setup();
    hold.push("plain");
    hold.push(`${BEGIN}frame${END}`);
    expect(written).toEqual(["plain", `${BEGIN}frame${END}`]);
  });

  it("holds an update that arrives in pieces, with the clear before it, and writes it whole", () => {
    const { hold, written } = setup();
    // agy's answer to a resize: its last frame closes, the screen and the
    // scrollback are cleared, and the whole conversation follows.
    const clear = "\x1b[2J\x1b[3J\x1b[H";
    hold.push(`${BEGIN}frame${END}${clear}${BEGIN}line 1\r\n`);
    hold.push("line 2\r\n");
    expect(written).toEqual([`${BEGIN}frame${END}`]);
    hold.push(`line 3${END}after`);
    expect(written).toEqual([`${BEGIN}frame${END}`, `${clear}${BEGIN}line 1\r\nline 2\r\nline 3${END}after`]);
  });

  it("holds output before an update when no update closed before it", () => {
    const { hold, written } = setup();
    hold.push(`text${BEGIN}a`);
    expect(written).toEqual([]);
    hold.push(END);
    expect(written).toEqual([`text${BEGIN}a${END}`]);
  });

  it("finds an end split between two chunks", () => {
    const { hold, written } = setup();
    hold.push(`${BEGIN}frame\x1b[?20`);
    expect(written).toEqual([]);
    hold.push("26l");
    expect(written).toEqual([`${BEGIN}frame${END}`]);
  });

  it("writes a closed update at once and holds the next one it opens", () => {
    const { hold, written } = setup();
    hold.push(`${BEGIN}one${END}${BEGIN}two`);
    expect(written).toEqual([`${BEGIN}one${END}`]);
    hold.push(END);
    expect(written).toEqual([`${BEGIN}one${END}`, `${BEGIN}two${END}`]);
  });

  it("takes a second begin inside an update as part of it", () => {
    const { hold, written } = setup();
    hold.push(`${BEGIN}a${BEGIN}b`);
    expect(written).toEqual([]);
    hold.push(`c${END}`);
    expect(written).toEqual([`${BEGIN}a${BEGIN}bc${END}`]);
  });

  it("writes an update never closed after the longest hold", () => {
    const { hold, written } = setup();
    hold.push(`${BEGIN}partial`);
    vi.advanceTimersByTime(HOLD_MAX_MS - 1);
    expect(written).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(written).toEqual([`${BEGIN}partial`]);
  });

  it("gives each update its own longest hold", () => {
    const { hold, written } = setup();
    hold.push(`${BEGIN}one`);
    vi.advanceTimersByTime(HOLD_MAX_MS - 10);
    hold.push(`${END}${BEGIN}two`);
    vi.advanceTimersByTime(HOLD_MAX_MS - 1);
    expect(written).toEqual([`${BEGIN}one${END}`]);
  });

  it("flushes what it holds, and drops it on a reset", () => {
    const { hold, written } = setup();
    hold.push(`${BEGIN}a`);
    hold.flush();
    expect(written).toEqual([`${BEGIN}a`]);
    hold.push(`${BEGIN}b`);
    hold.drop();
    vi.advanceTimersByTime(HOLD_MAX_MS);
    hold.push("c");
    expect(written).toEqual([`${BEGIN}a`, "c"]);
  });
});
