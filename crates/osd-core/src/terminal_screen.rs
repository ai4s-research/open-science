//! A terminal's screen, kept by the terminal host (termd.rs) as its output
//! goes by, so a view that opens late draws what the terminal shows instead
//! of replaying output from some point it can only guess.
//!
//! The window draws with xterm.js; this screen is alacritty's emulator. A view
//! is sent [`Screen::draw`] and then the output after it, and from then on
//! xterm keeps its own screen, so the two must agree on everything that later
//! output builds on. Where alacritty and xterm part ways, this follows xterm
//! (`Screen::csi`, `Screen::resize`). Checked against xterm itself on
//! recordings of real programs (tests/terminal_screens.rs and the window's
//! terminalScreen.parity.test.ts).
//!
//! Still apart, and left so: xterm tells a space a program wrote from an
//! empty cell, alacritty does not, so a line ending in written spaces can
//! rewrap one row shorter after a resize; and the cell left empty where a
//! wide character did not fit can differ in background colour.

use alacritty_terminal::event::VoidListener;
use alacritty_terminal::grid::{Dimensions, Grid};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor, StdSyncHandler, Timeout};
use std::fmt::Write as _;

/// Lines kept above the screen: as many as the window's xterm keeps
/// (`TERMINAL_OPTIONS.scrollback` in TerminalPane.tsx).
pub const SCROLLBACK: usize = 5000;

/// The longest cut-off escape sequence held back for the rest of it (a DCS
/// can carry an image); a longer one goes to the parser as it is.
const OPEN_MAX: usize = 64 * 1024;

pub struct Screen {
    term: Term<VoidListener>,
    parser: Processor<StdSyncHandler>,
    /// The main screen while the alternate one shows: alacritty keeps it out
    /// of reach then, and a view opened in vim needs it for after vim.
    main: Option<Grid<Cell>>,
    /// The scrolling region a program set (1-based rows), which alacritty
    /// keeps out of reach too: output after a view opens scrolls inside it.
    region: Option<(usize, usize)>,
    /// Output that ends inside an escape sequence, held until the rest comes:
    /// the parser sees only whole sequences, so `csi` sees each one.
    open: String,
}

struct Size {
    cols: usize,
    rows: usize,
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

impl Screen {
    pub fn new(cols: u16, rows: u16) -> Screen {
        // The window's xterm runs without the kitty keyboard protocol.
        let config = Config {
            scrolling_history: SCROLLBACK,
            kitty_keyboard: false,
            ..Config::default()
        };
        let size = Size {
            cols: cols.max(1).into(),
            rows: rows.max(1).into(),
        };
        Screen {
            term: Term::new(config, &size, VoidListener),
            parser: Processor::new(),
            main: None,
            region: None,
            open: String::new(),
        }
    }

    /// Columns and rows.
    pub fn size(&self) -> (u16, u16) {
        let grid = self.term.grid();
        (grid.columns() as u16, grid.screen_lines() as u16)
    }

    pub fn feed(&mut self, data: &str) {
        let text = std::mem::take(&mut self.open) + data;
        let open = open_escape(&text).len();
        let (whole, open) = if open > OPEN_MAX {
            (text.as_str(), "")
        } else {
            text.split_at(text.len() - open)
        };
        let mut rest = whole;
        while let Some((at, len)) = next_csi(rest) {
            self.advance(&rest[..at]);
            self.csi(&rest[at..at + len]);
            rest = &rest[at + len..];
        }
        self.advance(rest);
        self.open = open.to_string();
    }

    /// One control sequence of those where alacritty and xterm part ways.
    fn csi(&mut self, seq: &str) {
        let body = &seq[2..seq.len() - 1];
        let params = body.trim_start_matches(['?', '>', '=', '<']);
        let mode = params.parse::<u16>().unwrap_or(0);
        let alt = self.term.mode().contains(TermMode::ALT_SCREEN);
        let grid = self.term.grid();
        let line = grid.cursor.point.line;
        let at_start = grid.cursor.point.column.0 == 0 && !grid.cursor.input_needs_wrap;
        match seq.as_bytes()[seq.len() - 1] {
            b'h' if body.starts_with('?')
                && !alt
                && params
                    .split(';')
                    .any(|p| matches!(p, "1049" | "1047" | "47")) =>
            {
                self.main = Some(grid.clone());
                self.advance(seq);
            }
            // xterm marks a line as going on from the one above; alacritty
            // marks the one above as going on into it. xterm clears its mark
            // when a line is erased from its start, and leaves the next
            // line's alone.
            b'K' => {
                let goes_on = self.goes_on(line);
                self.advance(seq);
                self.set_goes_on(line, goes_on);
                if mode == 2 || (mode == 0 && at_start) {
                    self.set_goes_on(line - 1, false);
                }
            }
            // xterm erases the screen where it is; alacritty scrolls it into
            // the scrollback first.
            b'J' if mode == 2 && !alt => {
                let blank = Cell {
                    bg: grid.cursor.template.bg,
                    ..Cell::default()
                };
                let rows = grid.screen_lines() as i32;
                let grid = self.term.grid_mut();
                for y in 0..rows {
                    grid[Line(y)].reset(&blank);
                }
                self.set_goes_on(Line(-1), false);
            }
            b'J' => {
                self.advance(seq);
                if mode == 0 && at_start {
                    self.set_goes_on(line - 1, false);
                } else if mode == 1 {
                    self.set_goes_on(Line(-1), false);
                }
            }
            b'r' if !body.starts_with('?') => {
                self.advance(seq);
                let rows = self.term.grid().screen_lines();
                let mut n = params
                    .split(';')
                    .map(|p| p.parse::<usize>().ok().filter(|&v| v > 0));
                let top = n.next().flatten().unwrap_or(1);
                let bottom = n.next().flatten().unwrap_or(rows).min(rows);
                self.region = (top < bottom && (top, bottom) != (1, rows)).then_some((top, bottom));
            }
            _ => self.advance(seq),
        }
    }

    /// Whether `line` goes on in the next one.
    fn goes_on(&self, line: Line) -> bool {
        let grid = self.term.grid();
        line >= grid.topmost_line()
            && grid[line][Column(grid.columns() - 1)]
                .flags
                .contains(Flags::WRAPLINE)
    }

    fn set_goes_on(&mut self, line: Line, on: bool) {
        let grid = self.term.grid_mut();
        if line >= grid.topmost_line() && line <= grid.bottommost_line() {
            let last = Column(grid.columns() - 1);
            grid[line][last].flags.set(Flags::WRAPLINE, on);
        }
    }

    fn advance(&mut self, data: &str) {
        self.parser.advance(&mut self.term, data.as_bytes());
        // A synchronized update is held until it ends. Nothing is drawn here,
        // so each is taken in at once: a screen drawn meanwhile has it.
        if self.parser.sync_timeout().pending_timeout() {
            self.parser.stop_sync(&mut self.term);
        }
        if !self.term.mode().contains(TermMode::ALT_SCREEN) {
            self.main = None;
        }
    }

    /// Rows first, then columns, as xterm does.
    pub fn resize(&mut self, cols: u16, rows: u16) {
        let (cols, rows) = (usize::from(cols.max(1)), usize::from(rows.max(1)));
        let old_cols = self.term.grid().columns();
        let taller = Taller::of(self.term.grid(), rows);
        self.term.resize(Size {
            cols: old_cols,
            rows,
        });
        if let Some(taller) = taller {
            taller.unpull(self.term.grid_mut());
        }
        self.term.resize(Size { cols, rows });
        // Both reset it on a resize.
        self.region = None;
        if let Some(main) = &mut self.main {
            let taller = Taller::of(main, rows);
            main.resize(true, rows, old_cols);
            if let Some(taller) = taller {
                taller.unpull(main);
            }
            main.resize(true, rows, cols);
        }
    }

    /// Escape sequences that draw this screen on a new terminal of its size,
    /// ending with the output it has not taken in yet (see `open`).
    pub fn draw(&self) -> String {
        let mut out = String::new();
        let mode = *self.term.mode();
        let alt = mode.contains(TermMode::ALT_SCREEN);
        let active = self.term.grid();
        let main = if alt {
            self.main.as_ref()
        } else {
            Some(active)
        };
        if let Some(main) = main {
            draw_lines(&mut out, main, true);
        }
        if alt {
            // Entering it saves the main screen's cursor, as it did.
            if let Some(main) = main {
                draw_cursor(&mut out, main);
            }
            out.push_str("\x1b[0m\x1b[?1049h\x1b[H\x1b[2J");
            draw_lines(&mut out, active, false);
        }
        if let Some((top, bottom)) = self.region {
            let _ = write!(out, "\x1b[{top};{bottom}r");
        }
        draw_saved_cursor(&mut out, active);
        draw_cursor(&mut out, active);
        if mode.contains(TermMode::ORIGIN) {
            // It homes the cursor, which then goes back relative to the region.
            let top = self.region.map_or(1, |(t, _)| t);
            let c = &active.cursor.point;
            let _ = write!(
                out,
                "\x1b[?6h\x1b[{};{}H",
                c.line.0 as usize + 2 - top,
                c.column.0 + 1
            );
        }
        draw_modes(&mut out, mode);
        out.push_str(&self.open);
        out
    }
}

/// A grid about to grow taller. alacritty fills the new rows from the
/// scrollback; xterm does only with the cursor on the last row, and adds
/// blank rows below otherwise.
struct Taller {
    pulled: usize,
}

impl Taller {
    fn of(grid: &Grid<Cell>, rows: usize) -> Option<Taller> {
        let old = grid.screen_lines();
        let on_last = grid.cursor.point.line.0 as usize + 1 >= old;
        (rows > old && !on_last).then(|| Taller {
            pulled: (rows - old).min(grid.history_size()),
        })
    }

    /// Put the rows it pulled back into the scrollback.
    fn unpull(self, grid: &mut Grid<Cell>) {
        if self.pulled == 0 {
            return;
        }
        let rows = grid.screen_lines() as i32;
        grid.scroll_up(&(Line(0)..Line(rows)), self.pulled);
        grid.cursor.point.line -= self.pulled;
        grid.saved_cursor.point.line -= self.pulled;
    }
}

/// The next whole control sequence in `text` that `Screen::csi` looks at:
/// where it starts and how long it is.
fn next_csi(text: &str) -> Option<(usize, usize)> {
    let b = text.as_bytes();
    let mut from = 0;
    while let Some(i) = text[from..].find("\x1b[").map(|i| i + from) {
        let mut j = i + 2;
        while j < b.len() && (0x20..=0x3f).contains(&b[j]) {
            j += 1;
        }
        if j >= b.len() {
            return None;
        }
        if matches!(b[j], b'h' | b'K' | b'J' | b'r') {
            return Some((i, j + 1 - i));
        }
        from = j;
    }
    None
}

/// The escape sequence `text` ends inside, if any.
fn open_escape(text: &str) -> &str {
    let Some(at) = text.rfind('\x1b') else {
        return "";
    };
    let seq = &text[at..];
    let b = seq.as_bytes();
    let Some(&kind) = b.get(1) else { return seq };
    let done = match kind {
        b'[' => b[2..]
            .iter()
            .find(|c| !(0x20..=0x3f).contains(*c))
            .is_some_and(|c| (0x40..=0x7e).contains(c)),
        b']' => seq.contains('\x07'),
        b'P' | b'_' | b'^' | b'X' => false,
        0x20..=0x2f => b[1..]
            .iter()
            .find(|c| !(0x20..=0x2f).contains(*c))
            .is_some_and(|c| (0x30..=0x7e).contains(c)),
        _ => true,
    };
    if done {
        ""
    } else {
        seq
    }
}

/// What a cell is drawn with, as the SGR and OSC 8 that set it.
#[derive(Clone, PartialEq)]
struct Pen {
    sgr: String,
    link: Option<(String, String)>,
}

impl Pen {
    fn blank() -> Pen {
        Pen {
            sgr: "0".into(),
            link: None,
        }
    }

    fn of(cell: &Cell) -> Pen {
        let mut sgr = String::from("0");
        let f = cell.flags;
        for (flag, code) in [
            (Flags::BOLD, ";1"),
            (Flags::DIM, ";2"),
            (Flags::ITALIC, ";3"),
        ] {
            if f.contains(flag) {
                sgr.push_str(code);
            }
        }
        let underline = [
            (Flags::DOUBLE_UNDERLINE, ";4:2"),
            (Flags::UNDERCURL, ";4:3"),
            (Flags::DOTTED_UNDERLINE, ";4:4"),
            (Flags::DASHED_UNDERLINE, ";4:5"),
            (Flags::UNDERLINE, ";4"),
        ];
        if let Some((_, code)) = underline.iter().find(|(flag, _)| f.contains(*flag)) {
            sgr.push_str(code);
        }
        for (flag, code) in [
            (Flags::INVERSE, ";7"),
            (Flags::HIDDEN, ";8"),
            (Flags::STRIKEOUT, ";9"),
        ] {
            if f.contains(flag) {
                sgr.push_str(code);
            }
        }
        color(&mut sgr, cell.fg, 30, 90, 38, NamedColor::Foreground);
        color(&mut sgr, cell.bg, 40, 100, 48, NamedColor::Background);
        if let Some(c) = cell.underline_color() {
            color(&mut sgr, c, 0, 0, 58, NamedColor::Foreground);
        }
        let link = cell
            .hyperlink()
            .map(|l| (l.id().to_string(), l.uri().to_string()));
        Pen { sgr, link }
    }

    /// Switch `out` from this pen to `next`.
    fn switch(&mut self, out: &mut String, next: Pen) {
        if self.sgr != next.sgr {
            let _ = write!(out, "\x1b[{}m", next.sgr);
        }
        if self.link != next.link {
            match &next.link {
                Some((id, uri)) => {
                    let _ = write!(out, "\x1b]8;id={id};{uri}\x1b\\");
                }
                None => out.push_str("\x1b]8;;\x1b\\"),
            }
        }
        *self = next;
    }
}

/// A colour as SGR parameters: `base`/`bright` + index for the 16 named ones
/// (0 to always use `ext`), `ext`;5;n or `ext`;2;r;g;b otherwise.
fn color(sgr: &mut String, c: Color, base: usize, bright: usize, ext: u8, default: NamedColor) {
    match c {
        Color::Named(n) if n == default => {}
        Color::Named(n) => {
            let i = match n as usize {
                i @ 0..=15 => i,
                // Dim colours are a rendering of their base one.
                i @ 259..=266 => i - 259,
                _ => return,
            };
            let _ = match (base, i) {
                (0, _) => write!(sgr, ";{ext};5;{i}"),
                (_, 0..=7) => write!(sgr, ";{}", base + i),
                _ => write!(sgr, ";{}", bright + i - 8),
            };
        }
        Color::Indexed(i) => {
            let _ = write!(sgr, ";{ext};5;{i}");
        }
        Color::Spec(rgb) => {
            let _ = write!(sgr, ";{ext};2;{};{};{}", rgb.r, rgb.g, rgb.b);
        }
    }
}

/// Whether a cell draws nothing a view could tell from an empty one.
fn is_blank(cell: &Cell) -> bool {
    (cell.c == ' ' || cell.flags.contains(Flags::WIDE_CHAR_SPACER))
        && cell.bg == Color::Named(NamedColor::Background)
        && !cell
            .flags
            .intersects(Flags::INVERSE | Flags::ALL_UNDERLINES | Flags::STRIKEOUT)
        && cell.extra.is_none()
}

/// Every line of `grid` (its scrollback first, with `history`), written from
/// the top left of an empty terminal.
fn draw_lines(out: &mut String, grid: &Grid<Cell>, history: bool) {
    let cols = grid.columns();
    let top = if history {
        -(grid.history_size() as i32)
    } else {
        0
    };
    let bottom = grid.screen_lines() as i32 - 1;
    let mut pen = Pen::blank();
    // The line above goes on in this one; and it ends short of the last
    // column, where a wide character did not fit.
    let (mut went_on, mut left_short) = (false, false);
    for y in top..=bottom {
        let row = &grid[Line(y)];
        // The alternate screen goes row by row: it never reflows, and a
        // full-screen program's rows go on into nothing.
        if !history {
            pen.switch(out, Pen::blank());
            let _ = write!(out, "\x1b[{};1H", y + 1);
        }
        let last = &row[Column(cols - 1)];
        let wrapped = history && last.flags.contains(Flags::WRAPLINE);
        // A line that goes on is written whole, so it wraps where it did;
        // others without their trailing blanks.
        let mut end = cols;
        if !wrapped {
            while end > 0 && is_blank(&row[Column(end - 1)]) {
                end -= 1;
            }
        }
        // Writing a line's first cell is what moves the cursor onto it, wrapped.
        if went_on && end == 0 {
            if left_short {
                pen.switch(out, Pen::blank());
                out.push(' ');
            }
            end = 1;
        }
        went_on = wrapped;
        left_short = wrapped && last.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER);
        let mut drawn: Option<&Cell> = None;
        for x in 0..end {
            let cell = &row[Column(x)];
            // xterm leaves the cell empty where a wide character did not fit,
            // as it wraps the character itself.
            if cell
                .flags
                .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
            {
                continue;
            }
            let same = drawn.is_some_and(|d| {
                d.fg == cell.fg && d.bg == cell.bg && d.flags == cell.flags && d.extra == cell.extra
            });
            if !same {
                pen.switch(out, Pen::of(cell));
            }
            drawn = Some(cell);
            out.push(cell.c);
            if let Some(z) = cell.zerowidth() {
                out.extend(z);
            }
        }
        if history && y < bottom && !wrapped {
            pen.switch(out, Pen::blank());
            out.push_str("\r\n");
        }
    }
    pen.switch(out, Pen::blank());
}

/// The cursor where it is, drawing with what it draws with. Just after the
/// last column it waits to wrap: that column is written again to get there.
fn draw_cursor(out: &mut String, grid: &Grid<Cell>) {
    let c = &grid.cursor;
    let row = c.point.line.0 + 1;
    let mut col = c.point.column.0;
    if c.input_needs_wrap {
        // The second half of a wide character: it is the whole one that is written.
        if col > 0
            && grid[c.point.line][Column(col)]
                .flags
                .contains(Flags::WIDE_CHAR_SPACER)
        {
            col -= 1;
        }
        let cell = &grid[c.point.line][Column(col)];
        let _ = write!(out, "\x1b[{row};{}H", col + 1);
        let mut pen = Pen {
            sgr: String::new(),
            link: None,
        };
        pen.switch(out, Pen::of(cell));
        out.push(cell.c);
        if let Some(z) = cell.zerowidth() {
            out.extend(z);
        }
    } else {
        let _ = write!(out, "\x1b[{row};{}H", col + 1);
    }
    let mut pen = Pen {
        sgr: String::new(),
        link: None,
    };
    pen.switch(out, Pen::of(&c.template));
}

/// Where `ESC 7` last put the cursor, saved again the same way.
fn draw_saved_cursor(out: &mut String, grid: &Grid<Cell>) {
    let s = &grid.saved_cursor;
    let _ = write!(out, "\x1b[{};{}H", s.point.line.0 + 1, s.point.column.0 + 1);
    let mut pen = Pen {
        sgr: String::new(),
        link: None,
    };
    pen.switch(out, Pen::of(&s.template));
    out.push_str("\x1b7\x1b[0m\x1b]8;;\x1b\\");
}

fn draw_modes(out: &mut String, mode: TermMode) {
    let on = |m: TermMode| mode.contains(m);
    let modes = [
        (!on(TermMode::SHOW_CURSOR), "\x1b[?25l"),
        (on(TermMode::APP_CURSOR), "\x1b[?1h"),
        (on(TermMode::APP_KEYPAD), "\x1b="),
        (on(TermMode::BRACKETED_PASTE), "\x1b[?2004h"),
        (on(TermMode::FOCUS_IN_OUT), "\x1b[?1004h"),
        (on(TermMode::MOUSE_MOTION), "\x1b[?1003h"),
        (
            on(TermMode::MOUSE_DRAG) && !on(TermMode::MOUSE_MOTION),
            "\x1b[?1002h",
        ),
        (
            on(TermMode::MOUSE_REPORT_CLICK) && !on(TermMode::MOUSE_MOTION | TermMode::MOUSE_DRAG),
            "\x1b[?1000h",
        ),
        (on(TermMode::SGR_MOUSE), "\x1b[?1006h"),
        (!on(TermMode::LINE_WRAP), "\x1b[?7l"),
        (on(TermMode::INSERT), "\x1b[4h"),
    ];
    for (set, seq) in modes {
        if set {
            out.push_str(seq);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The screen's text, its scrollback first, each line without trailing blanks.
    fn text(screen: &Screen) -> Vec<String> {
        let grid = screen.term.grid();
        (grid.topmost_line().0..=grid.bottommost_line().0)
            .map(|y| {
                let row = &grid[Line(y)];
                let line: String = (0..grid.columns())
                    .filter(|&x| !row[Column(x)].flags.contains(Flags::WIDE_CHAR_SPACER))
                    .map(|x| row[Column(x)].c)
                    .collect();
                line.trim_end().to_string()
            })
            .collect()
    }

    fn screen(cols: u16, rows: u16, output: &str) -> Screen {
        let mut s = Screen::new(cols, rows);
        s.feed(output);
        s
    }

    /// Drawing a screen onto a new one gives the same screen.
    fn redrawn(s: &Screen) -> Screen {
        let (cols, rows) = s.size();
        screen(cols, rows, &s.draw())
    }

    #[test]
    fn a_screen_drawn_again_is_the_same_screen() {
        let output = "\x1b[1;31mred\x1b[0m plain \x1b[4munder\x1b[0m\r\n中文 and 👋 wide\r\n"
            .repeat(30)
            + "\x1b[38;2;1;2;3mlast";
        let s = screen(20, 6, &output);
        let again = redrawn(&s);
        assert_eq!(text(&again), text(&s));
        assert_eq!(again.term.grid().cursor.point, s.term.grid().cursor.point);
        assert_eq!(again.draw(), s.draw());
    }

    #[test]
    fn a_line_that_wraps_is_drawn_so_it_wraps_again() {
        let s = screen(10, 4, &("x".repeat(25) + "\r\nnext"));
        let again = redrawn(&s);
        assert_eq!(text(&again), text(&s));
        assert!(
            again.goes_on(Line(-1)) || again.goes_on(Line(0)),
            "the long line still goes on"
        );
    }

    #[test]
    fn output_cut_inside_an_escape_sequence_is_drawn_after_the_screen() {
        let mut s = screen(20, 4, "ab\x1b[3");
        assert!(s.draw().ends_with("\x1b[3"), "the rest of it comes next");
        s.feed("1mc");
        assert!(s.open.is_empty());
        assert_eq!(text(&s)[0], "abc");
    }

    #[test]
    fn vims_screen_comes_back_with_the_shell_under_it() {
        let s = screen(20, 4, "$ vim\r\n\x1b[?1049h\x1b[Hfile text");
        let again = redrawn(&s);
        assert_eq!(text(&again)[0], "file text");
        let mut after = again;
        after.feed("\x1b[?1049l");
        assert_eq!(
            text(&after)[0],
            "$ vim",
            "leaving vim shows the shell again"
        );
    }

    #[test]
    fn erasing_the_screen_keeps_it_out_of_the_scrollback_as_xterm_does() {
        let s = screen(10, 3, "one\r\ntwo\x1b[2J\x1b[Hthree");
        assert_eq!(s.term.grid().history_size(), 0);
        assert_eq!(text(&s)[0], "three");
    }

    #[test]
    fn a_line_erased_from_its_start_no_longer_goes_on_from_the_one_above() {
        // zsh after output without a newline: its mark fills the line and
        // wraps, then the prompt erases the line it wrapped onto.
        let s = screen(10, 4, &format!("done%{}\r \r\x1b[J$ ", " ".repeat(9)));
        assert!(!s.goes_on(Line(0)), "the prompt is a line of its own");
    }

    #[test]
    fn a_taller_screen_adds_rows_below_unless_the_cursor_is_on_the_last_row() {
        let mut s = screen(10, 3, "1\r\n2\r\n3\r\n4\r\n5\x1b[1;1H");
        s.resize(10, 5);
        assert_eq!(
            s.term.grid().cursor.point.line,
            Line(0),
            "nothing pulled down from the scrollback"
        );
        let mut s = screen(10, 3, "1\r\n2\r\n3\r\n4\r\n5");
        s.resize(10, 5);
        assert_eq!(text(&s)[..], ["1", "2", "3", "4", "5"], "pulled down");
    }

    #[test]
    fn the_scrolling_region_and_modes_come_back() {
        let s = screen(10, 6, "\x1b[2;4r\x1b[?2004h\x1b[?1h\x1b[?25l\x1b[3;2H");
        let draw = s.draw();
        for seq in ["\x1b[2;4r", "\x1b[?2004h", "\x1b[?1h", "\x1b[?25l"] {
            assert!(draw.contains(seq), "{seq:?} in {draw:?}");
        }
        assert_eq!(redrawn(&s).region, Some((2, 4)));
    }

    #[test]
    fn a_cursor_waiting_to_wrap_still_wraps() {
        let mut again = redrawn(&screen(4, 3, "abcd"));
        assert!(again.term.grid().cursor.input_needs_wrap);
        again.feed("e");
        assert_eq!(text(&again)[..2], ["abcd", "e"]);
        // After a wide character in the last two columns.
        let mut again = redrawn(&screen(4, 3, "ab中"));
        again.feed("e");
        assert_eq!(text(&again)[..2], ["ab中", "e"]);
    }

    #[test]
    fn a_synchronized_update_is_on_the_screen_at_once() {
        let s = screen(10, 3, "\x1b[?2026hinside");
        assert_eq!(text(&s)[0], "inside");
    }
}
