import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";

// A view that opens on a running terminal is sent the screen the terminal
// host keeps (crates/osd-core/src/terminal_screen.rs) and then the output
// after it. From there xterm keeps its own screen, so drawing the host's
// screen and going on must end where xterm alone would have.
//
// The recordings and the screens at each cut come from the host's side
// (crates/osd-core/tests/terminal_screens.rs), which says how to save new ones.

// xterm 6 reaches for a 2D canvas on import and measures glyph widths with it
// when it opens; jsdom has none. Hoisted so it is in place before the import.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = (() => ({
    measureText: () => ({ width: 7 }),
  })) as unknown as HTMLCanvasElement["getContext"];
});

const dir = resolve(process.cwd(), "../../crates/osd-core/tests/terminal-recordings") + "/";

type Recorded = { b64: string } | { resize: [number, number] };
/** `at` characters of output and `resized` resizes in. */
type Cut = { at: number; resized: number; cols: number; rows: number; screen: string };
/** One character of output, or a resize. */
type Step = string | { cols: number; rows: number };

function steps(recording: Recorded[]): Step[] {
  const decoder = new TextDecoder();
  const out: Step[] = [];
  for (const e of recording) {
    if ("resize" in e) out.push({ cols: e.resize[0], rows: e.resize[1] });
    else out.push(...decoder.decode(Buffer.from(e.b64, "base64"), { stream: true }));
  }
  return out;
}

function terminal(cols: number, rows: number) {
  // As TerminalPane's: the width table and the scrollback are what matter here.
  const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  return term;
}

const write = (term: Terminal, data: string) => new Promise<void>((done) => term.write(data, done));

type Place = { at: number; resized: number };

/** Play the output and resizes after `from` up to `to` (the first step is the starting size). */
async function play(term: Terminal, all: Step[], from: Place, to: Place = { at: Infinity, resized: Infinity }) {
  let at = 0;
  let resized = 0;
  let text = "";
  for (const step of all.slice(1)) {
    if (typeof step === "string") {
      if (at >= from.at && at < to.at) text += step;
      at++;
    } else {
      resized++;
      if (resized > from.resized && resized <= to.resized) {
        await write(term, text);
        text = "";
        term.resize(step.cols, step.rows);
      }
    }
  }
  await write(term, text);
}

/** What later output builds on: every line (and whether it goes on from the one above), the cursor, the modes. */
function state(term: Terminal) {
  const lines = (alt: boolean) => {
    const buffer = alt ? term.buffer.alternate : term.buffer.normal;
    const out: string[] = [];
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y)!;
      // The alternate screen never reflows: whether its lines go on is moot.
      // Only what is in view counts: xterm keeps cells a narrower screen cut
      // off, and a program redraws when its screen changes size.
      out.push((!alt && line.isWrapped ? "~" : "|") + line.translateToString(true, 0, term.cols).trimEnd());
    }
    return out.join("\n");
  };
  const active = term.buffer.active;
  return {
    alternate: active.type === "alternate",
    normal: lines(false),
    alt: active.type === "alternate" ? lines(true) : "",
    cursor: [active.cursorX, active.cursorY],
    modes: { ...term.modes },
  };
}

const recordings = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".screens.json"));

describe("a view opened on a running terminal", () => {
  it("has recordings to go by", () => {
    expect(recordings.length).toBeGreaterThanOrEqual(6);
  });

  for (const name of recordings) {
    it(`draws what xterm would have, then goes on as it would: ${name}`, async () => {
      const recording: Recorded[] = JSON.parse(readFileSync(dir + name, "utf8"));
      const cuts: Cut[] = JSON.parse(readFileSync(dir + name.replace(/\.json$/, ".screens.json"), "utf8"));
      const all = steps(recording);
      const first = all[0] as { cols: number; rows: number };
      const whole = terminal(first.cols, first.rows);
      const start = { at: 0, resized: 0 };
      await play(whole, all, start);
      const end = state(whole);
      for (const cut of cuts) {
        const upTo = terminal(first.cols, first.rows);
        await play(upTo, all, start, cut);
        const opened = terminal(cut.cols, cut.rows);
        await write(opened, cut.screen);
        expect(state(opened), `${name}, at ${cut.at}`).toEqual(state(upTo));
        await play(opened, all, cut);
        expect(state(opened), `${name}, from ${cut.at} to the end`).toEqual(end);
        upTo.dispose();
        opened.dispose();
      }
      whole.dispose();
    }, 60_000);
  }
});
