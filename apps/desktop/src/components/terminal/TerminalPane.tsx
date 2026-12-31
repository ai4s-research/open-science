import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import { isMacUA, isTauri, logDebug } from "@/lib/tauri";
import { isGatewayWeb } from "@/lib/webMode";
import { copyText } from "@/lib/clipboard";
import { toast } from "@/lib/toast";
import { useRuntimeStore } from "@/lib/runtime";
import {
  terminalShellId,
  terminalTransport,
  terminalsAvailable,
  type TerminalControl,
} from "@/lib/terminalTransport";
import { copyReference, terminalReference } from "@/lib/agentReference";
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
} from "@/components/ui/ContextMenu";
import {
  getTerminal,
  markTerminalUsed,
  putTerminal,
  rebuildTerminal,
  setTerminalFollowing,
  takeOverAll,
  usePredatesAccounts,
  useTerminalBuild,
  useTerminalFollowing,
} from "@/lib/terminalSessions";
import { accountLabel, useAccountsStore } from "@/lib/agentAccounts";
import { keepCodex, restartCodex, restartHere, useCodexNotices } from "@/lib/terminalAccountMove";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  findLeaf,
  onActiveScreen,
  resumeCommand,
  terminalAgentName,
  terminalStartup,
  useLayoutStore,
  type TerminalAgent,
} from "@/lib/layout";
import { registerTerminalLinks } from "./terminalLinks";
import { TerminalSearch } from "./TerminalSearch";
import { isJumpChord } from "@/components/jump-palette/JumpPalette";
import { createImeGate, createKeyTranslator, createPunctuationPassThrough } from "./terminalKeys";
import { REPAINT_START, readRepaint, spliceRepaint, type Repaint } from "./terminalResize";
import { readCopiedFiles } from "./terminalPaste";
import { installTapToType } from "./terminalTouch";
import { PANE_MENU_ATTR } from "@/components/session/mobileChrome";
import { deferPausedSelectionRepaint, terminalGpu } from "./terminalGpu";
import { keepInputMethodOutOfDrags, keepSelectionInMouseApps, registerOsc52Clipboard } from "./terminalSelect";
import { holdSynchronizedUpdates } from "./terminalSync";

/**
 * A real shell in a pane.
 *
 * xterm.js renders it; the PTY lives in Rust (`src-tauri/src/terminal.rs`).
 *
 * The terminal itself is NOT owned by this component — it lives in
 * `lib/terminalSessions`, keyed by the pane's leaf id, and this component only
 * re-parents it into place. Splitting a pane moves its leaf DEEPER in the tree
 * (the leaf becomes a child of a new split node), and React unmounts anything
 * that changes position, keys or not; a terminal whose lifetime followed its
 * component lost the user's shell every time they split the pane beside it.
 *
 * xterm and its CSS load on demand: a session that never opens a terminal
 * should not pay for one, the same rule the code editor follows.
 */
export function TerminalPane({
  leafId,
  cwd,
  name,
  command,
  agent,
  onSplit,
  onRename,
  onClose,
}: {
  leafId: string;
  cwd?: string;
  /** The name the user gave this terminal, if any — for its reference. */
  name?: string;
  /** Typed into the shell once, when this terminal is first opened. */
  command?: string;
  /** The coding agent last seen in this terminal. Still running when the app
   *  last looked → its session is resumed on first open, INSTEAD of `command`
   *  (a relaunch picks the conversation back up rather than starting over).
   *  Exited → offered from the menu. */
  agent?: TerminalAgent;
  /** Right-click → Split. `kind` is what the NEW pane holds: another terminal,
   *  or a conversation about what this one just printed. */
  onSplit?: (dir: "row" | "col", kind: "terminal" | "session") => void;
  /** Right-click → Rename. The header owns the editor; this only opens it. */
  onRename?: () => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation("session");
  const host = useRef<HTMLDivElement | null>(null);
  const available = terminalsAvailable(useRuntimeStore((s) => s.webTerminal));
  const [searching, setSearching] = useState(false);
  const followingKind = useTerminalFollowing((s) => s[leafId]);
  // Orca's old-terminal banner, shown only where it is true: a shell from
  // before terminals followed the chosen Claude account, an added account
  // chosen, and the Claude Code running here on another one.
  const predates = usePredatesAccounts((s) => !!s[leafId]);
  const chosenHome = useAccountsStore((s) => (s.defaults["cli-claude-code"] ? s.terminalHomes.claude : null));
  const chosenLabel = useAccountsStore((s) => {
    const id = s.defaults["cli-claude-code"];
    return id ? accountLabel(s.byKind.claude?.accounts.find((a) => a.id === id), id) : "";
  });
  const claudeChosen = chosenHome ? { home: chosenHome, label: chosenLabel } : null;
  const offChosen =
    !!claudeChosen && agent?.kind === "claude" && agent.running && (agent.accountHome ?? null) !== claudeChosen.home;
  const [oldShellSeen, setOldShellSeen] = useState(false);
  const [oldShellWhy, setOldShellWhy] = useState(false);
  const codexNotice = useCodexNotices((s) => s[leafId]);
  const restartHereNow = () =>
    void restartHere(leafId, agent?.running ? agent : undefined).catch((e: unknown) =>
      toast.error(t("terminal.oldShell.restartFailed", { detail: String(e) })),
    );
  // Bumped when the terminal is thrown away to be built again.
  const build = useTerminalBuild((s) => s[leafId] ?? 0);
  const searchingRef = useRef(searching);
  searchingRef.current = searching;
  // The xterm key handler is bound once, when the terminal is created, but the
  // terminal outlives this component (it is re-parented on every split or
  // maximize). It reaches the search bar through this entry, which whichever
  // component currently shows the terminal keeps pointed at itself.
  useEffect(() => {
    const controls: FindControls = {
      open: () => setSearching(true),
      close: () => {
        setSearching(false);
        getTerminal(leafId)?.term.focus();
      },
      isOpen: () => searchingRef.current,
    };
    findControls.set(leafId, controls);
    return () => {
      if (findControls.get(leafId) === controls) findControls.delete(leafId);
    };
  }, [leafId]);

  useEffect(() => {
    if (!available || !host.current) return;
    const parent = host.current;
    let disposed = false;
    // A terminal whose open failed: dropped with this mount.
    let unopened: (() => void) | undefined;

    // Already running: adopt it. Everything — scrollback, the running program,
    // what the user had half-typed — is still there.
    const existing = getTerminal(leafId);
    if (existing) {
      // Its new box reaches the shell through the resize observer.
      parent.appendChild(existing.container);
      existing.term.focus();
      return () => {
        // Park it, do not destroy it. Destruction belongs to the layout, which
        // alone knows the difference between "moved" and "closed".
        existing.container.remove();
      };
    }

    void (async () => {
      const [
        { Terminal },
        { FitAddon },
        { SearchAddon },
        { Unicode11Addon },
        { WebglAddon },
      ] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-search"),
        import("@xterm/addon-unicode11"),
        import("@xterm/addon-webgl"),
        import("@xterm/xterm/css/xterm.css"),
        loadTerminalFont(),
      ]);
      if (disposed) return;

      const container = document.createElement("div");
      // Clips the old grid while a resize waits to be applied. Clip, not
      // hidden: a hidden box still scrolls, and the browser scrolls it to keep
      // an input method's composition in view, shifting the whole grid left
      // under the text being typed at the right edge.
      container.className = "term-box relative h-full w-full overflow-clip";
      // A skeleton over the terminal while it has nothing to show (see
      // index.css): until it is open and drawn at its size, and while its GPU
      // context is suspended (see terminalGpu). Both, or either.
      const waiting = new Set<string>(["open"]);
      const pend = (why: "open" | "gpu", on: boolean) => {
        if (on) waiting.add(why);
        else waiting.delete(why);
        if (waiting.size) container.dataset.pending = "";
        else delete container.dataset.pending;
      };
      container.dataset.pending = "";
      parent.appendChild(container);

      const term = new Terminal({
        ...TERMINAL_OPTIONS,
        // Follows the app's palette rather than xterm's own black, so a
        // terminal in a light workspace is not a hole in the page.
        theme: readTheme(),
      });
      const fit = new FitAddon();
      const search = new SearchAddon();
      term.loadAddon(fit);
      term.loadAddon(search);
      // xterm's default width table is Unicode 6, where emoji and many symbols
      // are one cell; Claude Code and Codex lay out with current Unicode, where
      // they are two. Every such glyph would shift the rest of its line by one.
      // Set before the first write: widths are fixed as text enters the buffer.
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = "11";
      const translateKey = createKeyTranslator(isMacUA());
      const imeGate = createImeGate(term);
      const punctuation = createPunctuationPassThrough(term);
      // Set by ⌘V, cleared by the paste event it should raise (see onPaste).
      let pasteWait: ReturnType<typeof setTimeout> | undefined;
      term.attachCustomKeyEventHandler((event) => {
        // Keys a native terminal sends differently (Shift+Enter, Option as
        // Meta, ⌘←/→/⌫) — see terminalKeys.
        const translated = translateKey(event);
        imeGate(event);
        if (translated === false) return false;
        // Left to the browser, so an input method can type "。" (see terminalKeys).
        if (translated === null && punctuation.key(event)) return false;
        if (translated !== null) {
          event.preventDefault();
          term.input(translated);
          return false;
        }
        // Find belongs to the app, not to the shell: xterm would otherwise pass
        // it through and some full-screen program would act on it. ⌘F on a
        // Mac, where Ctrl+F is the line editor's "forward one character";
        // Ctrl+F elsewhere.
        if (
          event.type === "keydown" &&
          (isMacUA() ? event.metaKey : event.ctrlKey) &&
          event.key.toLowerCase() === "f"
        ) {
          event.preventDefault();
          findControls.get(leafId)?.open();
          return false;
        }
        // Escape with the bar open closes the bar, even with the caret back in
        // the terminal. Marked handled, or macOS takes an unclaimed Escape as
        // "leave full screen".
        if (
          event.type === "keydown" &&
          event.key === "Escape" &&
          findControls.get(leafId)?.isOpen()
        ) {
          event.preventDefault();
          findControls.get(leafId)?.close();
          return false;
        }
        // The jump palette's chord is the app's too: left to xterm, Ctrl+Shift+J
        // would reach the shell as a line feed.
        if (isJumpChord(event)) return false;
        // With only files on the clipboard the window may raise no paste
        // event for ⌘V at all; if none follows, paste the files' paths here.
        if (isTauri && isMacUA() && event.type === "keydown" && event.metaKey && event.key.toLowerCase() === "v") {
          clearTimeout(pasteWait);
          pasteWait = setTimeout(() => {
            void readCopiedFiles().then((paths) => {
              if (paths) term.paste(paths);
            });
          }, 150);
        }
        return true;
      });
      term.open(container);
      keepSelectionInMouseApps(term, isMacUA());
      const untouch = installTapToType(container, term.textarea);
      const drags = term.textarea
        ? keepInputMethodOutOfDrags(container, term.textarea, () => term.focus())
        : undefined;
      // Files copied in Finder or Explorer reach the paste event with no
      // usable text, so xterm pasted nothing: paste their paths instead.
      // Caught before xterm's own listener; text pastes are left to it.
      // One by one, so a file that fails (too large) does not lose the others.
      const pasteFiles = async (id: string, files: File[]) => {
        let paths = "";
        for (const file of files) {
          try {
            paths += (await terminalTransport.pasteFile?.(id, file)) ?? "";
          } catch (err) {
            toast.error(t("composer.error.paste", { message: err instanceof Error ? err.message : String(err) }));
          }
        }
        return paths;
      };
      const onPaste = (event: ClipboardEvent) => {
        clearTimeout(pasteWait);
        const data = event.clipboardData;
        const text = data?.getData("text/plain") ?? "";
        // In a browser the shell runs on the host, so an empty paste would make
        // Claude Code read the HOST's clipboard (for a file copied in Finder,
        // its icon). Files pasted here go to the host; their paths are typed.
        const files = Array.from(data?.files ?? []);
        if (isGatewayWeb && files.length > 0 && terminalTransport.pasteFile) {
          event.preventDefault();
          event.stopPropagation();
          void pasteFiles(leafId, files).then((paths) => paths && term.paste(paths));
          return;
        }
        if (!isTauri || !data || (text && !data.files.length && !data.types.includes("Files"))) return;
        event.preventDefault();
        event.stopPropagation();
        // Always paste, even "": an empty bracketed paste is how Claude Code
        // and Codex learn to read a copied image from the clipboard.
        void readCopiedFiles().then((paths) => term.paste(paths || text));
      };
      container.addEventListener("paste", onPaste, true);
      // Capture on the container runs before xterm's own listener on its textarea.
      const onInput = (event: Event) => punctuation.input(event as InputEvent);
      container.addEventListener("input", onInput, true);
      // GPU renderer, as in VS Code and Orca: box-drawing and block characters
      // are drawn as exact cell-sized shapes instead of font glyphs, so rules
      // and borders join up as in a native terminal. Made the first time its
      // Screen is on display and kept from then on; the WebView's 16 contexts
      // go to the terminals shown most recently (see terminalGpu).
      deferPausedSelectionRepaint(term);
      const gpu = terminalGpu(term, () => new WebglAddon(), (pending) => pend("gpu", pending));
      const syncGpu = () => (onActiveScreen(leafId) ? gpu.show() : gpu.hide());
      syncGpu();
      const unwatchScreen = useLayoutStore.subscribe(syncGpu);
      if (isOnDisplay(container)) fit.fit();
      // Where the shell is NOW (the layout follows it, see `recordTerminal`),
      // so a relative path printed after a `cd` resolves where it should.
      const links = registerTerminalLinks(term, () => {
        for (const g of useLayoutStore.getState().groups) {
          const content = g.tree && findLeaf(g.tree, leafId)?.content;
          if (content?.kind === "terminal") return content.cwd ?? null;
        }
        return cwd ?? null;
      });

      let opened: Awaited<ReturnType<typeof terminalTransport.open>>;
      try {
        opened = await terminalTransport.open(leafId, cwd, term.cols, term.rows);
      } catch (err) {
        // Said in the pane, not left blank, and tried again until it opens:
        // nothing is registered, so the next build starts from scratch.
        const message = err instanceof Error ? err.message : String(err);
        void logDebug(`[terminal ${leafId}] open failed: ${message}`);
        pend("open", false);
        term.write(`\r\n${t("terminal.openFailed", { message, seconds: OPEN_RETRY_MS / 1000 })}\r\n`);
        const retry = setTimeout(
          () => useTerminalBuild.setState((s) => ({ ...s, [leafId]: (s[leafId] ?? 0) + 1 })),
          OPEN_RETRY_MS,
        );
        unopened = () => {
          clearTimeout(retry);
          unwatchScreen();
          gpu.release();
          term.dispose();
          container.remove();
        };
        if (disposed) unopened();
        return;
      }
      const created = opened.created;
      // Each sizing decision goes to debug.log: a terminal that redraws over
      // itself is told apart by which view asked for which size, and when.
      const trace = (what: string) => void logDebug(`[terminal ${leafId}] ${what}`);
      trace(`open ${created ? "new" : "running"} pane=${term.cols}x${term.rows} shell=${opened.cols}x${opened.rows}`);
      // A running shell's screen is drawn at the shell's size: the pane starts
      // there, and the resize below takes it to its own.
      if (!created && opened.cols && opened.rows) term.resize(opened.cols, opened.rows);
      // Nothing drawn yet.
      let first = true;
      // A running shell comes back at its last size, which this pane may not
      // have: its screen is drawn at that size, erased and drawn again at the
      // pane's. Kept out of sight until that is over, so the pane appears
      // once, as it will stay.
      let veiled = !created;
      let sized = false;
      if (veiled) container.style.visibility = "hidden";
      // A new shell has nothing to wait for: its prompt is drawn as it comes.
      else pend("open", false);
      const unveil = (force = false) => {
        if (!veiled || (!force && (!sized || first || reply || drawing))) return;
        veiled = false;
        clearTimeout(veilTimer);
        container.style.visibility = "";
        pend("open", false);
      };
      const veilTimer = setTimeout(() => unveil(true), VEIL_MAX_MS);

      // Every write of output goes through `draw`, so a write xterm never
      // finishes is seen. One exception inside xterm's parser leaves its write
      // queue stopped for good: the pane shows nothing more while typing still
      // reaches the shell. Such a pane is built again from the shell's screen,
      // as a relaunch does (see `rebuildTerminal`).
      let drawing = 0;
      let lastDrawn = 0;
      // xterm 6's resize flushes the write queue, and that flush stops at an
      // empty write and drops every write queued after it, callbacks too: an
      // empty one never goes in. The same flush can replay writes already
      // drawn, calling their callbacks twice: each counts once.
      const draw = (text: string, done?: () => void) => {
        if (!text) {
          done?.();
          return unveil();
        }
        if (!drawing++) lastDrawn = Date.now();
        let counted = false;
        term.write(text, () => {
          if (counted) return;
          counted = true;
          drawing--;
          lastDrawn = Date.now();
          done?.();
          unveil();
        });
      };
      const stuckCheck = setInterval(() => {
        // Nothing waiting, nothing stuck: the next write starts the clock.
        if (!drawing) return;
        // Only time on display counts. xterm's write queue runs on timers,
        // which the WebView slows on a hidden Screen and in a window in the
        // background, so writes lag there with nothing wrong; and a pane built
        // again there measures a box that is not laid out (see `takeOver`).
        // A pane that is truly stuck is built again once it is shown. The
        // Screen is asked first: `isOnDisplay` reads the box, which lays out
        // the page if anything changed, and every terminal asks every second.
        if (document.visibilityState !== "visible" || !onActiveScreen(leafId) || !isOnDisplay(container)) {
          lastDrawn = Date.now();
          return;
        }
        if (Date.now() - lastDrawn < DRAW_STUCK_MS) return;
        clearInterval(stuckCheck);
        void logDebug(`[terminal ${leafId}] ${drawing} writes not drawn for ${DRAW_STUCK_MS}ms; building the pane again`);
        rebuildTerminal(leafId);
      }, DRAW_STUCK_MS / 5);
      const writeOut = (text: string) => draw(text);
      // Who sizes the shell (see `TerminalControl`). While another view does,
      // this one follows its size, masked, and types nothing.
      let control: TerminalControl | null = null;
      const following = () => !!control?.by && control.by.id !== terminalTransport.viewer.id;
      // Set once the resize machinery below exists; a change can arrive first.
      let applyControl = () => {};
      let resizing = false;

      // Output that answers a resize the pane is still applying; see below.
      let reply: {
        cols: number;
        rows: number;
        data: string;
        timer: ReturnType<typeof setTimeout>;
        /** The repaint is being written; later output only queues. */
        writing: boolean;
        /** Claude Code repaints on its own, not for a resize. */
        own: boolean;
      } | null = null;
      // The shell's output, a chunk at a time. Also takes what came in while a
      // repaint was written, which can hold the next repaint: written as it is,
      // that one would stack a copy (see `applyResize`).
      const onOutput = (chunk: string) => {
        // Claude Code also repaints on its own, at the same size: when it
        // folds tool calls it already printed, say. Written as it is, that
        // lands below the copy already here like a resize's; spliced the same.
        if (!reply && resizing && chunk.includes(REPAINT_START)) expectRepaint(term.cols, term.rows, true);
        if (!reply) return writeOut(chunk);
        reply.data += chunk;
        if (reply.writing) return;
        const repaint = readRepaint(reply.data, reply.rows);
        if (repaint) applyResize(repaint);
      };
      // A synchronized update goes on whole (see terminalSync).
      const whole = holdSynchronizedUpdates((text) => {
        first = false;
        onOutput(text);
      });
      const unsubscribe = await terminalTransport.subscribe(
        leafId,
        {
          // The shell's screen is drawn from the top of an empty terminal of
          // its size (see terminal_screen.rs), whatever the pane drew before:
          // a pane built again (see `rebuildTerminal`) starts over.
          onScreen: ({ cols, rows }) => {
            whole.drop();
            term.reset();
            if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
          },
          onData: (chunk) => whole.push(chunk),
          onControl: (next) => {
            control = next;
            term.options.disableStdin = following();
            setTerminalFollowing(leafId, following() ? (next.by?.kind ?? null) : null);
            applyControl();
          },
          onExit: () => {
            whole.flush();
            draw(`\r\n${t("terminal.exited")}\r\n`);
          },
          onReset: () => {
            whole.drop();
            term.reset();
          },
        },
      );
      const input = term.onData((data) => {
        // The input method guard letting go of the keyboard and taking it back
        // (see terminalSelect): the terminal kept the focus.
        if (drags?.ownFocusChange() && (data === "\x1b[O" || data === "\x1b[I")) return;
        if (following()) return;
        // Held while the pane asks whether to restart its Codex (Orca's rule).
        if (useCodexNotices.getState()[leafId]) return;
        // Typing in a terminal nobody controls takes it. After xterm's parse:
        // this also fires for xterm's own replies to a program's queries, mid
        // write, and the resize a take-over may do would parse that write again.
        if (!control?.by) setTimeout(takeOver);
        // The first keystroke is what makes this terminal worth asking about
        // before it is closed.
        markTerminalUsed(leafId);
        void terminalTransport.write(leafId, data);
      });
      const osc52 = registerOsc52Clipboard(
        term,
        copyText,
        () => !veiled && !following() && onActiveScreen(leafId) && isOnDisplay(container),
      );

      // The pane is resizable and tiled; the shell has to be told, or every
      // full-screen program keeps drawing into the old box.
      //
      // Applied once, to the grid the pane SETTLES on: collapsing the sidebar
      // animates a width for 200ms, and each step would re-measure the DOM and
      // make Claude Code repaint its conversation.
      //
      // xterm waits too, until the program answers. Claude Code answers with a
      // repaint of its latest turn, which would land on top of the copy
      // already here; it is spliced in instead (see `spliceRepaint`), the old
      // rows it replaces erased BEFORE xterm re-wraps them. Any other program
      // (a shell prompt, vim) prints no such repaint: after RESIZE_REPLY_MS its
      // output is written after the resize, as before.
      let queued = 0;
      let settle: ReturnType<typeof setTimeout> | undefined;
      let sent = { cols: term.cols, rows: term.rows };
      const applyResize = (repaint: Repaint | null) => {
        if (!reply || reply.writing) return;
        const { cols, rows, data, timer, own } = reply;
        clearTimeout(timer);
        // `after`: output from after the repaint, read like any output.
        const resizeAndWrite = (text: string, after = "") => {
          reply = null;
          term.resize(cols, rows);
          writeOut(text);
          if (after) onOutput(after);
        };
        // Out of xterm's write callback first: xterm 6's resize flushes the
        // write queue, and inside a callback that replays the write and calls
        // the callback again (xtermjs/xterm.js#6271), so the repaint went in
        // twice. Output arriving meanwhile still queues in `reply.data`, and
        // goes after the repaint with what followed it in the same output.
        const afterWrite = (text: string) =>
          setTimeout(() => resizeAndWrite(text, (repaint?.rest ?? "") + (reply?.data ?? "")));
        if (repaint === null) {
          if (data) trace(`no repaint for ${cols}x${rows} in ${data.length} chars`);
          return resizeAndWrite(data);
        }
        // Output arriving meanwhile queues behind the repaint.
        reply.data = "";
        reply.writing = true;
        draw(repaint.before, () => {
          const buffer = term.buffer.active;
          const screen = Array.from(
            { length: term.rows },
            (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? "",
          );
          // Its own repaint may carry new lines: check what it skips against
          // what is already there.
          const scrollback = own
            ? Array.from({ length: buffer.baseY }, (_, y) => buffer.getLine(y)?.translateToString(true) ?? "")
            : undefined;
          const splice = spliceRepaint(repaint, screen, scrollback);
          trace(
            `repaint ${cols}x${rows} own=${own} matched=${splice.matched} lines=${repaint.lines.length} skipped=${splice.skipped}`,
          );
          // A repaint of its own that lines up with nothing on screen is a new
          // screen, not a redraw: /clear draws its banner this way. As sent.
          if (own && !splice.matched) {
            return afterWrite(data.slice(repaint.before.length, data.length - repaint.rest.length));
          }
          draw(splice.clear, () => afterWrite(splice.repaint));
        });
      };
      // A view following another takes that view's size, and splices the
      // repaint it brings in the same way: it is the answer to a resize too.
      const tellShell = () => {
        settle = undefined;
        if (reply?.writing) {
          settle = setTimeout(tellShell, RESIZE_SETTLE_MS);
          return;
        }
        const follow = following();
        // Measured off display, the grid is nonsense; the box's first real
        // size reaches the observer once its Screen is shown.
        if (!follow && !isOnDisplay(container)) return;
        const size = follow && control ? { cols: control.cols, rows: control.rows } : fit.proposeDimensions();
        sized = true;
        if (!size || (size.cols === sent.cols && size.rows === sent.rows)) return unveil();
        trace(`size ${size.cols}x${size.rows} from ${follow ? `view ${control?.by?.kind}` : "this pane"}`);
        expectRepaint(size.cols, size.rows);
        if (!follow) void terminalTransport.resize(leafId, size.cols, size.rows);
      };
      const expectRepaint = (cols: number, rows: number, own = false) => {
        applyResize(null);
        sent = { cols, rows };
        reply = {
          ...sent,
          data: "",
          writing: false,
          own,
          // A program that prints nothing, or only part of a repaint.
          timer: setTimeout(() => applyResize(null), RESIZE_REPLY_MS),
        };
      };
      // Take control at this pane's own size. Never from a pane off display:
      // its box is not laid out and measures nonsense (11x5, and Claude Code
      // and Codex laid out every line 11 columns wide), and xterm's own answers
      // to a program's queries reach `onData` there with no one typing. The
      // pane sizes the shell when it is shown (`tellShell`).
      const takeOver = () => {
        if (!isOnDisplay(container)) return;
        const size = fit.proposeDimensions();
        if (!size) return;
        if (reply?.writing) {
          setTimeout(takeOver, RESIZE_SETTLE_MS);
          return;
        }
        clearTimeout(settle);
        control = { by: terminalTransport.viewer, cols: size.cols, rows: size.rows };
        term.options.disableStdin = false;
        setTerminalFollowing(leafId, null);
        if (size.cols !== sent.cols || size.rows !== sent.rows) {
          trace(`size ${size.cols}x${size.rows} on take-over`);
          expectRepaint(size.cols, size.rows);
        }
        void terminalTransport.claim(leafId, size.cols, size.rows);
        term.focus();
      };
      resizing = true;
      // At once: the repaint for the new size is already on its way. A size
      // this view did not ask for, while no one else controls the shell, is
      // spliced like any other; then this view asks for its own back.
      applyControl = () => {
        clearTimeout(settle);
        const c = control;
        if (c && !following() && !reply?.writing && (c.cols !== sent.cols || c.rows !== sent.rows)) {
          trace(`size ${c.cols}x${c.rows} from control by ${c.by?.kind ?? "nobody"}`);
          expectRepaint(c.cols, c.rows);
          settle = setTimeout(tellShell, RESIZE_SETTLE_MS);
          return;
        }
        tellShell();
      };
      if (control) applyControl();
      // The box as the observer last saw it: read from its entries, never from
      // the element, so a Screen switch (one entry per terminal of both
      // Screens) lays out nothing between the scroll writes below.
      let boxShown = false;
      const observer = new ResizeObserver((entries) => {
        const box = entries[entries.length - 1]?.contentRect;
        boxShown = !!box && box.width > 0 && box.height > 0;
        if (queued) return;
        queued = requestAnimationFrame(() => {
          queued = 0;
          // Parked, or on a Screen that is not on display (see `isOnDisplay`).
          if (!boxShown || !container.isConnected || !onActiveScreen(leafId)) return;
          // A box out of display loses its scroll position, and xterm does
          // not notice: it still draws the bottom while the scrollbar sits at
          // the top, so wheeling up does nothing and wheeling down jumps to
          // the first line. Moving the view puts the scrollbar back under it.
          const line = term.buffer.active.viewportY;
          term.scrollToTop();
          term.scrollToLine(line);
          clearTimeout(settle);
          settle = setTimeout(tellShell, RESIZE_SETTLE_MS);
        });
      });
      observer.observe(container);

      // Follows the theme as it changes (Settings, or the system's light/dark
      // when the theme is "system"), not just the one it opened in.
      const themeWatch = new MutationObserver(() => {
        term.options.theme = readTheme();
      });
      themeWatch.observe(document.documentElement, { attributeFilter: ["data-theme", "data-variant"] });

      // Sent once, on the pane's FIRST open — never on a remount, which would
      // re-run it over whatever the user is doing in that shell.
      // And only into a shell this open STARTED: one already running (the
      // desktop window and a web page share it) is in the middle of something.
      const startup = created ? terminalStartup({ command, agent }) : undefined;
      if (startup) {
        markTerminalUsed(leafId);
        void terminalTransport.write(leafId, `${startup}\n`);
      }

      putTerminal(leafId, {
        term,
        fit,
        search,
        container,
        takeOver,
        dispose: () => {
          unsubscribe();
          void terminalTransport.release?.(leafId);
          container.removeEventListener("paste", onPaste, true);
          container.removeEventListener("input", onInput, true);
          untouch();
          drags?.dispose();
          whole.drop();
          clearTimeout(pasteWait);
          input.dispose();
          osc52.dispose();
          links.dispose();
          observer.disconnect();
          themeWatch.disconnect();
          unwatchScreen();
          gpu.release();
          if (queued) cancelAnimationFrame(queued);
          clearTimeout(settle);
          clearInterval(stuckCheck);
          clearTimeout(veilTimer);
          if (reply) clearTimeout(reply.timer);
        },
      });
      if (disposed) container.remove();
      else term.focus();
    })();

    return () => {
      disposed = true;
      unopened?.();
      getTerminal(leafId)?.container.remove();
    };
    // `cwd`, `command` and `agent` belong to the pane's first open. `cwd` and
    // `agent` are also rewritten every few seconds as the shell moves (see
    // `recordTerminal`), and none of that may rebuild a live terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leafId, t, available, build]);

  /** Right-click, modelled on Orca's terminal menu (`TerminalContextMenu.tsx`):
   *  the clipboard actions first, because that is what a right-click in a
   *  terminal is usually for, then the pane's own layout actions. Without it
   *  the packaged app shows the WebView's page menu, whose "Open Link in New
   *  Window" means nothing over a shell. */
  const menuItems = (
    <>
      <ContextMenuItem
        onSelect={() => {
          const selection = getTerminal(leafId)?.term.getSelection() ?? "";
          if (selection) void copyText(selection);
        }}
      >
        {t("terminal.menu.copy")}
      </ContextMenuItem>
      {/* A browser reads the clipboard only on a secure origin; over a LAN
          http address it cannot, and ⌘V into the terminal still works. */}
      {canReadClipboard() && (
        <ContextMenuItem
          onSelect={() => {
            void readClipboard().then((text) => {
              if (!text || followingKind) return;
              markTerminalUsed(leafId);
              void terminalTransport.write(leafId, text);
            });
          }}
        >
          {t("terminal.menu.paste")}
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => getTerminal(leafId)?.term.selectAll()}>
        {t("terminal.menu.selectAll")}
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={() =>
          void copyReference(
            terminalReference({ shellId: terminalShellId(leafId), name, cwd, agent }),
            t("reference.copied"),
          )
        }
      >
        {t("reference.copy")}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem
        onSelect={() => {
          const terminal = getTerminal(leafId);
          terminal?.term.clear();
          terminal?.term.focus();
        }}
      >
        {t("terminal.menu.clear")}
      </ContextMenuItem>
      {cwd && isTauri && (
        <ContextMenuItem onSelect={() => void revealPath(cwd)}>
          {t("terminal.menu.revealCwd")}
        </ContextMenuItem>
      )}
      {/* Only once the agent has exited: typed while it runs, the command
          would land in the agent's own prompt. */}
      {agent && !agent.running && resumeCommand(agent) && (
        <ContextMenuItem
          onSelect={() => {
            markTerminalUsed(leafId);
            void terminalTransport.write(leafId, `${resumeCommand(agent)}\n`);
            getTerminal(leafId)?.term.focus();
          }}
        >
          {t("terminal.menu.resumeAgent", {
            agent: terminalAgentName(agent.kind),
          })}
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => setSearching(true)}>
        {t("terminal.search.find")}
      </ContextMenuItem>
      {onRename && (
        <ContextMenuItem onSelect={onRename}>
          {t("terminal.rename")}
        </ContextMenuItem>
      )}
      {(onSplit || onClose) && <ContextMenuSeparator />}
      {/* Split asks WHAT the new pane holds. A terminal beside a terminal is one
          common answer; a conversation about what this one just printed is the
          other, and it was previously unreachable without leaving the pane. */}
      {onSplit && (
        <>
          <ContextMenuSub label={t("group.splitRightShort")}>
            {/* eslint-disable i18next/no-literal-string -- split axis and pane kind, not UI copy */}
            <ContextMenuItem onSelect={() => onSplit("row", "terminal")}>
              {t("terminal.title")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => onSplit("row", "session")}>
              {t("splitInto.session")}
            </ContextMenuItem>
          </ContextMenuSub>
          <ContextMenuSub label={t("group.splitDownShort")}>
            <ContextMenuItem onSelect={() => onSplit("col", "terminal")}>
              {t("terminal.title")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => onSplit("col", "session")}>
              {t("splitInto.session")}
            </ContextMenuItem>
            {/* eslint-enable i18next/no-literal-string */}
          </ContextMenuSub>
        </>
      )}
      {onClose && (
        <ContextMenuItem onSelect={onClose}>
          {t("group.closePane")}
        </ContextMenuItem>
      )}
    </>
  );

  if (!available) {
    return (
      <div className="p-4 text-[13px] text-muted">
        {t(isGatewayWeb ? "terminal.webOff" : "terminal.desktopOnly")}
      </div>
    );
  }
  return (
    <ContextMenu items={menuItems} label={t("terminal.menu.label")}>
      {/* `relative`: the search bar floats over the terminal rather than
          pushing it, so the line being read does not move as you type. */}
      <div {...{ [PANE_MENU_ATTR]: "" }} className="relative flex h-full w-full flex-col">
        {/* In the layout, not over the terminal: the terminal fits below it,
            as Orca's pane-top banner reserves its height. */}
        {predates && offChosen && !oldShellSeen && (
          <OldShellNote
            account={claudeChosen.label}
            agentName={terminalAgentName(agent.kind)}
            onLearnMore={() => setOldShellWhy(true)}
            onRestart={restartHereNow}
            onDismiss={() => setOldShellSeen(true)}
          />
        )}
        {/* Empty until the terminal is built, and a skeleton while it is (see
            index.css, `.term-host:empty`). */}
        <div ref={host} className="term-host relative min-h-0 w-full flex-1 bg-surface p-2" />
        {searching && (
          <TerminalSearch
            addon={getTerminal(leafId)?.search ?? null}
            onClose={() => findControls.get(leafId)?.close()}
          />
        )}
        {oldShellWhy && (
          <ConfirmDialog
            // eslint-disable-next-line i18next/no-literal-string -- dialog tone, not UI copy
            tone="default"
            title={t("terminal.oldShell.whyTitle")}
            body={`${t("terminal.oldShell.whyDescription")} ${t("terminal.oldShell.whyCause")}`}
            confirmLabel={t("terminal.oldShell.restart")}
            onConfirm={() => {
              setOldShellWhy(false);
              restartHereNow();
            }}
            onCancel={() => setOldShellWhy(false)}
          />
        )}
        {codexNotice && (
          <CodexRestartNotice
            previous={codexNotice.previous}
            next={codexNotice.next}
            onKeep={() => keepCodex(leafId)}
            onRestart={() => void restartCodex(leafId)}
          />
        )}
        {followingKind && (
          <ControlMask
            by={t(`terminal.control.by.${followingKind}`)}
            onTakeOver={() => getTerminal(leafId)?.takeOver()}
          />
        )}
      </div>
    </ContextMenu>
  );
}

/** Orca's warning strip across the top of a terminal opened before terminals
 *  followed the chosen Claude account (its ClaudeOldTerminalBanner on
 *  PaneTopWarningBanner): the icon, what it is, Learn more under it, and its
 *  actions, which wrap below in a narrow pane. Its action restarts the
 *  terminal in one click: a new shell in the same pane and folder, which has
 *  the update, resuming the agent. */
function OldShellNote({
  account,
  agentName,
  onLearnMore,
  onRestart,
  onDismiss,
}: {
  account: string;
  agentName: string;
  onLearnMore: () => void;
  onRestart: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation("session");
  return (
    <div
      role="status"
      className="flex shrink-0 items-start gap-2.5 border-b border-warn/40 bg-[var(--dsw-alias-state-warn-tertiary)] px-3 py-2 text-xs"
    >
      <TriangleAlert size={16} className="mt-0.5 shrink-0 text-warn" aria-hidden />
      <div className="min-w-0 flex-1 leading-5">
        <p className="font-medium text-text">{t("terminal.oldShell.body", { account })}</p>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <button className="text-text underline underline-offset-2 hover:text-text/80" onClick={onLearnMore}>
            {t("terminal.oldShell.learnMore")}
          </button>
          <button
            className="h-6 rounded-input border border-border bg-surface px-2 text-xs text-text hover:bg-surface-2"
            title={t("terminal.oldShell.restartHint", { agent: agentName })}
            onClick={onRestart}
          >
            {t("terminal.oldShell.restart")}
          </button>
          <button className="text-muted hover:text-text" onClick={onDismiss}>
            {t("terminal.oldShell.dismiss")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Orca's notice over a pane whose Codex still runs as the account switched
 *  from (its CodexRestartChip): until it is answered, typing is held. Escape
 *  or a click outside its card keeps the old account. */
function CodexRestartNotice({
  previous,
  next,
  onKeep,
  onRestart,
}: {
  previous: string;
  next: string;
  onKeep: () => void;
  onRestart: () => void;
}) {
  const { t } = useTranslation("session");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onKeep();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onKeep]);
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-surface/60 backdrop-blur-sm" onClick={onKeep}>
      <div
        role="dialog"
        className="w-[min(380px,90%)] rounded-card border border-border bg-surface p-4 shadow-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-xs text-muted">{t("terminal.codexRestart.eyebrow")}</div>
        <div className="mt-1 text-[14px] text-text">{t("terminal.codexRestart.title", { previous })}</div>
        <p className="mt-1.5 text-[13px] text-muted">{t("terminal.codexRestart.body", { next })}</p>
        <div className="mt-4 flex justify-end gap-3">
          <button className="text-[13px] text-muted hover:text-text" onClick={onKeep}>
            {t("terminal.codexRestart.keep")}
          </button>
          <button autoFocus className="text-[13px] text-accent hover:underline" onClick={onRestart}>
            {t("terminal.codexRestart.restart")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Over a terminal another view controls: frosted, so the output still shows
 *  through, with who has it and how to take it. */
function ControlMask({ by, onTakeOver }: { by: string; onTakeOver: () => void }) {
  const { t } = useTranslation("session");
  const action = "text-[13px] text-text transition-colors hover:text-accent";
  return (
    <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-5 bg-surface/60 backdrop-blur-md">
      <p className="text-[13px] text-muted">{t("terminal.control.held", { by })}</p>
      <div className="flex items-center gap-4 border-t border-border/70 pt-4">
        <button type="button" className={action} onClick={onTakeOver}>
          {t("terminal.control.takeOver")}
        </button>
        <span aria-hidden className="h-3 w-px bg-border" />
        <button type="button" className={action} onClick={takeOverAll}>
          {t("terminal.control.takeOverAll")}
        </button>
      </div>
    </div>
  );
}

interface FindControls {
  open: () => void;
  close: () => void;
  isOpen: () => boolean;
}

/** The find bar of whichever component currently shows each terminal. */
const findControls = new Map<string, FindControls>();

/** How long the pane must hold still before the shell is told its new size:
 *  longer than a frame, shorter than a person notices after letting go. */
const RESIZE_SETTLE_MS = 150;

/** How long output may wait on xterm before the pane is built again. xterm
 *  parses in slices between frames, so a busy one still finishes a write now
 *  and then; one that finishes none for this long has stopped. */
const DRAW_STUCK_MS = 5_000;

/** How long a resize waits for Claude Code's repaint before xterm resizes
 *  anyway. Claude Code answers within 10ms; a shell waits this long. */
const RESIZE_REPLY_MS = 100;

/** The longest a reopened pane stays out of sight while it settles. */
const VEIL_MAX_MS = 1_000;
/** A terminal that could not be opened (the host refused or was restarting) is tried again after this. */
const OPEN_RETRY_MS = 5_000;

/**
 * Terminal defaults, borrowed from Orca's `lib/pane-manager/pane-terminal-options.ts`
 * (MIT) — a set of settings it arrived at the hard way, each for a reason worth
 * keeping. The ones that change behaviour rather than looks:
 *
 * - `macOptionClickForcesSelection`: while a program has grabbed the mouse
 *   (vim, htop, less), a plain drag goes to that program and selects nothing.
 *   Option+drag forces a selection anyway. Without it a terminal running
 *   anything full-screen simply cannot be selected from, which is what
 *   "can't select" looks like.
 * - `macOptionIsMeta: false`: non-US layouts compose `@` and `€` with Option;
 *   treating it as Meta makes those keys unreachable.
 * - `minimumContrastRatio`: this app's default surface is light, and plenty of
 *   CLIs print dark blue on the assumption of a dark one. xterm lifts such
 *   colours until they are legible instead of letting them vanish.
 * - `fontFamily`: a Nerd Font chain, so a powerline prompt renders as a prompt
 *   and not as a row of tofu.
 */
const TERMINAL_OPTIONS = {
  allowProposedApi: true,
  cursorBlink: true,
  cursorStyle: "block",
  // xterm's default inactive outline turns a bar cursor into extra strokes in
  // a blurred pane; only a block cursor gains from the outline.
  cursorInactiveStyle: "outline",
  fontSize: 12.5,
  fontFamily:
    "'JetBrains Mono', 'SF Mono', 'Menlo', 'Monaco', 'Cascadia Mono', 'Consolas', " +
    "'DejaVu Sans Mono', 'Symbols Nerd Font Mono', 'MesloLGS Nerd Font', monospace",
  fontWeight: "300",
  fontWeightBold: "500",
  // Enough to scroll back through a build log without holding a session's
  // worth of output in memory for every open pane.
  scrollback: 5000,
  scrollSensitivity: 1.15,
  fastScrollSensitivity: 5,
  minimumContrastRatio: 4.5,
  macOptionIsMeta: false,
  macOptionClickForcesSelection: true,
  drawBoldTextInBrightColors: true,
} as const;

/**
 * Whether a pane's box is laid out where it can be seen, so its size is real.
 * A Screen kept warm is hidden with `content-visibility: hidden`, which skips
 * the layout of everything in it: a pane built there (a rebuild, say) measures
 * a box that is not zero but wrong. One measured 11x5, and Claude Code redrew
 * the whole conversation 11 columns wide into the scrollback (2026-11-13).
 */
function isOnDisplay(el: HTMLElement): boolean {
  return el.isConnected && el.clientWidth > 0 && el.clientHeight > 0 && (el.checkVisibility?.() ?? true);
}


/** Waits for the terminal's own font before a terminal opens. xterm measures
 *  its cell when it opens and again on every resize, and JetBrains Mono is a
 *  web font that loads on first use. A pane opened before it arrived (the
 *  restored layout at launch) measured a fallback font; its next resize
 *  measured the taller real one but kept the row count, so the bottom rows,
 *  Claude Code's input box among them, sat below the pane where no scrolling
 *  reaches them. */
function loadTerminalFont(): Promise<unknown> {
  if (!document.fonts) return Promise.resolve();
  const { fontSize, fontFamily, fontWeight, fontWeightBold } = TERMINAL_OPTIONS;
  return Promise.all(
    [fontWeight, fontWeightBold].map((w) => document.fonts.load(`${w} ${fontSize}px ${fontFamily}`)),
  ).catch(() => undefined);
}

/** Clipboard reads and Finder, kept out of the menu body so it reads as a list
 *  of actions rather than a list of dynamic imports. */
function canReadClipboard(): boolean {
  return isTauri || typeof navigator.clipboard?.readText === "function";
}

async function readClipboard(): Promise<string> {
  if (!isTauri) return navigator.clipboard.readText();
  const paths = await readCopiedFiles();
  if (paths) return paths;
  const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
  return (await readText()) ?? "";
}

async function revealPath(path: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("reveal_path", { path, root: null });
}

/** xterm paints its own canvas, so it cannot inherit CSS variables — the
 *  current values are read and handed over, again on every theme change. */
function readTheme() {
  const style = getComputedStyle(document.documentElement);
  const value = (name: string, fallback: string) =>
    style.getPropertyValue(name).trim() || fallback;
  const accent = value("--accent", "#c15f3c");
  // The 16 ANSI colours each theme tunes for its own ground (index.css);
  // xterm's defaults are for a black one, and vanish on a light ground.
  const ansi = Object.fromEntries(
    ANSI_NAMES.flatMap((name, i) => {
      const c = style.getPropertyValue(`--term-ansi-${i}`).trim();
      return c ? [[name, c]] : [];
    }),
  );
  return {
    background: value("--surface", "#ffffff"),
    foreground: value("--term-fg", value("--text", "#2a2723")),
    cursor: accent,
    // Accent at 30% (hex alpha 4d): agents paint the input line in a pale
    // surface tone, so a surface-coloured selection would vanish on it.
    selectionBackground: `${accent}4d`,
    ...ansi,
  };
}

const ANSI_NAMES = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow",
  "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;
