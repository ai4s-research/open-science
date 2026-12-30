// The terminal host: one background process that owns every terminal's PTY.
//
// A PTY dies with the process holding its master side, so while the app held
// them, every update or relaunch killed each shell and the Claude Code / Codex
// running in it. Here, as in Orca, the PTYs live in a detached `osd termd`
// started on first use; the app is only a client. A new app (after an update,
// a crash, a quit) dials the same host and finds every terminal still running.
//
// Wire: loopback TCP, one JSON object per line. Every connection opens with the
// token from the host's state file (owner-only, in the app's data folder).
// A control connection then sends requests and reads one reply each; an
// `attach` turns its connection into that terminal's output stream: recent
// output first, then live output, then `{"exit":true}`. An attach that names
// `since` (an offset into the terminal's output, in bytes) gets the output
// from there on when it is still held, unaltered, with `from` saying where it
// starts; a host that can do this says `offsets` in its welcome. A host that
// says `screens` keeps each terminal's screen (terminal_screen.rs): `screen`
// returns it, drawn as escape sequences, with the offset it covers up to; a
// view draws that and then the output from there on.
//
// Compatibility: a host outlives the app that started it, so a newer app talks
// to an older host. Requests and replies only ever gain optional fields; a
// change that cannot be additive bumps PROTOCOL, and the state file name with
// it, so hosts of different protocols run side by side, never misread.
//
// Updates: each build's host has its own state file, so an update starts its
// own host beside an older one that still runs terminals. The older one keeps
// only the terminals it has until they close, and new terminals open in the new
// one (`Hosts`). A host is never replaced while it has terminals, so before
// this, a machine that always had a terminal open ran its first host forever,
// and no host fix reached it (2026-11-17: a 0.7.0 host out of files under a
// 0.7.3 app).
use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::terminal_screen::Screen;

use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const PROTOCOL: u32 = 1;
const VERSION: &str = env!("CARGO_PKG_VERSION");

/// How much output a reattaching reader is replayed: a few screens of a busy
/// TUI. Whole chunks are dropped from the front, never half of one.
pub const RECENT_BYTES: usize = 256 * 1024;

/// A host with no terminals and no clients exits after this long.
const IDLE_EXIT: Duration = Duration::from_secs(10);

/// A request the host does not answer in this time is a wedged host.
const REPLY_TIMEOUT: Duration = Duration::from_secs(10);

/// An older host's recent output (`attach_recent`): the pause that ends it,
/// and the longest it is waited for. It comes from memory: 2026-10-28, four
/// real terminals sent ~430 KB each with no gap over 5 ms.
const RECENT_PAUSE: Duration = Duration::from_millis(50);
const RECENT_WAIT: Duration = Duration::from_secs(1);

/// How often a reader of a quiet terminal is checked for having gone away.
/// Only a write would notice otherwise, and a quiet terminal writes nothing:
/// each app restart left its readers' connections open in the host for good,
/// until it ran out of files (2026-11-12: 35 dead readers of 36 terminals).
const READER_CHECK: Duration = Duration::from_secs(5);

// ---- output fan-out ---------------------------------------------------------

/// A terminal's output for its readers: recent output for one that attaches
/// late, live output for all. Used by the host per PTY, where it keeps the
/// terminal's screen too, and by the app per attached terminal (the window and
/// web clients read the same stream).
#[derive(Default)]
pub struct Output {
    recent: VecDeque<String>,
    recent_len: usize,
    /// Where `recent` starts in the terminal's whole output, in bytes. None in
    /// a copy that joined the stream at an unknown point (from an older host).
    start: Option<u64>,
    readers: Vec<Reader>,
    screen: Option<Screen>,
}

struct Reader {
    tx: Sender<String>,
    /// Bytes of the coming output it has already: the screen it was sent
    /// covers them (see `Output::follow_screen`).
    skip: u64,
}

/// A terminal's screen as the host keeps it: escape sequences that draw it on
/// an empty terminal of its size, and the offset into its output it covers
/// up to.
#[derive(Debug, Clone, PartialEq)]
pub struct Snapshot {
    pub data: String,
    pub end: u64,
    pub cols: u16,
    pub rows: u16,
}

impl Output {
    /// The output of a terminal that has printed `at` bytes before it.
    pub fn starting_at(at: u64) -> Output {
        Output { start: Some(at), ..Output::default() }
    }

    /// The output of a new terminal of this size, keeping its screen.
    pub fn with_screen(cols: u16, rows: u16) -> Output {
        Output { start: Some(0), screen: Some(Screen::new(cols, rows)), ..Output::default() }
    }

    /// How far into the terminal's output this has got, when known.
    fn written(&self) -> Option<u64> {
        self.start.map(|start| start + self.recent_len as u64)
    }

    pub fn push(&mut self, chunk: &str) {
        if let Some(screen) = &mut self.screen {
            screen.feed(chunk);
        }
        self.readers.retain_mut(|r| {
            let len = chunk.len() as u64;
            if r.skip >= len {
                r.skip -= len;
                return true;
            }
            let mut from = r.skip as usize;
            while !chunk.is_char_boundary(from) {
                from += 1;
            }
            r.skip = 0;
            r.tx.send(chunk[from..].to_string()).is_ok()
        });
        self.recent_len += chunk.len();
        self.recent.push_back(chunk.to_string());
        while self.recent_len > RECENT_BYTES && self.recent.len() > 1 {
            if let Some(old) = self.recent.pop_front() {
                self.recent_len -= old.len();
                if let Some(start) = &mut self.start {
                    *start += old.len() as u64;
                }
            }
        }
    }

    /// The terminal is this size now: its screen follows.
    pub fn resize(&mut self, cols: u16, rows: u16) {
        if let Some(screen) = &mut self.screen {
            screen.resize(cols, rows);
        }
    }

    /// The screen, when this keeps one.
    pub fn snapshot(&self) -> Option<Snapshot> {
        let screen = self.screen.as_ref()?;
        let (cols, rows) = screen.size();
        Some(Snapshot { data: screen.draw(), end: self.written()?, cols, rows })
    }

    /// Output from offset `since` on, unaltered, and the offset it starts at;
    /// all recent output when `since` is no longer held. Then live output.
    pub fn follow(&mut self, since: u64) -> (String, Option<u64>, Receiver<String>) {
        let (tx, rx) = channel();
        let recent = self.recent.iter().map(String::as_str).collect::<String>();
        let skip = self
            .start
            .and_then(|start| since.checked_sub(start))
            .and_then(|skip| usize::try_from(skip).ok())
            .filter(|&skip| skip <= recent.len() && recent.is_char_boundary(skip));
        let (text, from) = match (skip, self.start) {
            (Some(skip), _) => (recent[skip..].to_string(), Some(since)),
            (None, start) => (recent, start),
        };
        self.readers.push(Reader { tx, skip: 0 });
        (text, from, rx)
    }

    /// A view's stream: `screen` (from the host, covering the output up to
    /// `screen.end`) and the output after it as the first chunk, then live
    /// output. The host may be ahead of this copy: the output that is still
    /// on its way, and in the screen already, is skipped.
    pub fn follow_screen(&mut self, screen: &Snapshot) -> Receiver<String> {
        let (tx, rx) = channel();
        let recent = self.recent.iter().map(String::as_str).collect::<String>();
        let (after, skip) = match (self.start, self.written()) {
            (_, Some(end)) if screen.end >= end => ("", screen.end - end),
            (Some(start), _) => {
                let mut from = usize::try_from(screen.end.saturating_sub(start)).unwrap_or(0).min(recent.len());
                while !recent.is_char_boundary(from) {
                    from += 1;
                }
                (&recent[from..], 0)
            }
            (None, _) => ("", 0),
        };
        let _ = tx.send(screen.data.clone() + after);
        self.readers.push(Reader { tx, skip });
        rx
    }

    /// Recent output, then everything after it. Closes when the shell exits.
    ///
    /// The replay has its queries taken out (see `strip_queries`): a fresh
    /// screen would answer each one, and the answers would reach whatever runs
    /// in the shell NOW as typed text: a prompt full of `rgb:1f1f/…` after the
    /// app reopens on a shell where Claude Code once started.
    pub fn subscribe(&mut self) -> Receiver<String> {
        let (tx, rx) = channel();
        let replay = strip_queries(&self.recent.iter().map(String::as_str).collect::<String>());
        if !replay.is_empty() {
            let _ = tx.send(replay);
        }
        self.readers.push(Reader { tx, skip: 0 });
        rx
    }

    /// The shell is gone: every reader's channel closes.
    pub fn end(&mut self) {
        self.readers.clear();
    }
}

/// `text` without the sequences that ask the terminal something: device
/// attributes and status (`CSI … c`, `CSI … n`), window reports (`CSI … t`),
/// mode and version queries (`CSI … $ p`, `CSI > … q`, `CSI ? u`), colour
/// queries (an OSC ending in `?`) and DCS setting queries (`$q`, `+q`). They
/// draw nothing, so dropping them from a replay changes nothing on screen.
pub fn strip_queries(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut kept) = (0, 0);
    while i < b.len() {
        if b[i] != 0x1b || i + 1 >= b.len() {
            i += 1;
            continue;
        }
        let start = i;
        let (end, query) = match b[i + 1] {
            b'[' => {
                let mut j = i + 2;
                while j < b.len() && (0x20..=0x3f).contains(&b[j]) {
                    j += 1;
                }
                if j >= b.len() {
                    break; // cut off at the end: leave it
                }
                let body = &text[i + 2..j];
                let query = match b[j] {
                    b'c' | b'n' | b't' => true,
                    b'p' => body.ends_with('$'),
                    b'q' => body.starts_with('>'),
                    b'u' => body == "?",
                    _ => false,
                };
                (j + 1, query)
            }
            kind @ (b']' | b'P') => {
                // Up to BEL (OSC only) or ST.
                let mut j = i + 2;
                let mut end = None;
                while j < b.len() {
                    if b[j] == 0x07 && kind == b']' {
                        end = Some((j, j + 1));
                        break;
                    }
                    if b[j] == 0x1b && b.get(j + 1) == Some(&b'\\') {
                        end = Some((j, j + 2));
                        break;
                    }
                    j += 1;
                }
                let Some((body_end, end)) = end else { break };
                let body = &text[i + 2..body_end];
                let query = if kind == b']' {
                    body.ends_with('?')
                } else {
                    body.starts_with("$q") || body.starts_with("+q")
                };
                (end, query)
            }
            _ => (i + 2, false),
        };
        if query {
            out.push_str(&text[kept..start]);
            kept = end;
        }
        i = end;
    }
    out.push_str(&text[kept..]);
    out
}

/// Decode everything in `pending` except a trailing, still-incomplete UTF-8
/// sequence, which stays for the next read. Decoding each read on its own
/// turned every split `─` into three `�`, three cells where the program had
/// counted one, and TUIs that redraw with relative moves drew over their text.
/// Bytes invalid in themselves are still replaced, so binary cannot stall it.
pub fn take_utf8(pending: &mut Vec<u8>) -> String {
    let split = pending.len() - incomplete_tail(pending);
    let text = String::from_utf8_lossy(&pending[..split]).into_owned();
    pending.drain(..split);
    text
}

/// Length of a UTF-8 sequence cut off at the end of `bytes`. 0 when whole.
fn incomplete_tail(bytes: &[u8]) -> usize {
    for back in 1..=bytes.len().min(4) {
        let byte = bytes[bytes.len() - back];
        if byte & 0xC0 == 0x80 {
            continue;
        }
        let need = match byte {
            0xC0..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF7 => 4,
            _ => 1,
        };
        return if need > back { back } else { 0 };
    }
    0
}

// ---- control ----------------------------------------------------------------
//
// The desktop window and web tabs can show the same terminal. A shell has one
// size, and each of them used to set it to its own box: Claude Code repainted
// for each in turn, and every view but the one that asked drew those repaints
// as copies. Now one view controls a terminal at a time, as in tmux's
// `window-size latest`: it alone sets the size, the others follow it at that
// size, masked, until they take over. Kept by the app, which every view
// reaches the terminal through.

/// A window or browser tab showing a terminal. `kind` is what the others call
/// it: `desktop`, `web` or `phone`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Viewer {
    pub id: String,
    pub kind: String,
}

impl Viewer {
    pub fn desktop() -> Viewer {
        Viewer { id: "desktop".into(), kind: "desktop".into() }
    }

    /// A web page from before views named themselves. It sizes the shell
    /// like any view, so it is one: unnamed, it would size it from under the
    /// view in control, whose repaints the others then drew as copies.
    pub fn unnamed() -> Viewer {
        Viewer { id: "web".into(), kind: "web".into() }
    }

    /// One a client named itself: a short plain id and a known kind.
    pub fn is_valid(&self) -> bool {
        (1..=40).contains(&self.id.len())
            && self.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            && ["desktop", "web", "phone"].contains(&self.kind.as_str())
    }
}

/// Who controls a terminal (None: nobody, the next view to size it takes
/// it) and the size it runs at. Sent to every view when either changes.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Control {
    pub by: Option<Viewer>,
    pub cols: u16,
    pub rows: u16,
}

/// One terminal's control and the views told of its changes.
#[derive(Default)]
pub struct Controller {
    by: Option<Viewer>,
    watchers: Vec<Sender<Control>>,
}

impl Controller {
    /// `who` sized its view to `cols` x `rows`. True when that is the
    /// terminal's size now: `who` controls it, or took it as nobody did. A
    /// view following another is ignored.
    pub fn resize(&mut self, who: &Viewer, cols: u16, rows: u16) -> bool {
        match &self.by {
            Some(by) if by.id != who.id => return false,
            Some(_) => {}
            None => self.by = Some(who.clone()),
        }
        self.tell(cols, rows);
        true
    }

    /// `who` takes control, at its own size.
    pub fn claim(&mut self, who: Viewer, cols: u16, rows: u16) {
        self.by = Some(who);
        self.tell(cols, rows);
    }

    /// The view `id` went away; if it controlled the terminal, nobody does.
    pub fn release(&mut self, id: &str, cols: u16, rows: u16) {
        if self.by.as_ref().is_some_and(|by| by.id == id) {
            self.by = None;
            self.tell(cols, rows);
        }
    }

    /// Every change from now on, starting with how things stand.
    pub fn watch(&mut self, cols: u16, rows: u16) -> Receiver<Control> {
        let (tx, rx) = channel();
        let _ = tx.send(Control { by: self.by.clone(), cols, rows });
        self.watchers.push(tx);
        rx
    }

    fn tell(&mut self, cols: u16, rows: u16) {
        let control = Control { by: self.by.clone(), cols, rows };
        self.watchers.retain(|tx| tx.send(control.clone()).is_ok());
    }
}

// ---- wire -------------------------------------------------------------------

/// What to start, decided by the app: the host inherited the environment of
/// whichever app started it, possibly an older one, so the app sends its own.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Spawn {
    pub argv: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
}

impl Spawn {
    pub fn from_command(command: &CommandBuilder, cols: u16, rows: u16) -> Spawn {
        Spawn {
            argv: command.get_argv().iter().map(|a| a.to_string_lossy().into_owned()).collect(),
            cwd: command.get_cwd().map(|c| c.to_string_lossy().into_owned()),
            env: command
                .iter_full_env_as_str()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            cols,
            rows,
        }
    }

    fn command(&self) -> CommandBuilder {
        let mut command = CommandBuilder::from_argv(self.argv.iter().map(OsString::from).collect());
        command.env_clear();
        for (k, v) in &self.env {
            command.env(k, v);
        }
        if let Some(dir) = &self.cwd {
            command.cwd(dir);
        }
        command
    }

    fn size(&self) -> PtySize {
        pty_size(self.cols, self.rows)
    }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Open { id: String, spawn: Spawn },
    Write { id: String, data: String },
    Resize { id: String, cols: u16, rows: u16 },
    Close { id: String },
    List,
    /// `id`'s screen (hosts that say `screens`).
    Screen { id: String },
    Attach {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        since: Option<u64>,
    },
    Quit,
}

/// One running terminal, as `list` reports it.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Info {
    pub id: String,
    /// The shell's process id.
    pub pid: Option<u32>,
    /// The terminal's foreground process group (Unix): the program in front.
    pub foreground: Option<u32>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Serialize, Deserialize)]
struct Hello {
    token: String,
    protocol: u32,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Welcome {
    /// The osd version the host was built from.
    pub version: String,
    pub protocol: u32,
    pub pid: u32,
    /// The host takes `since` on attach (see the top of this file).
    #[serde(default)]
    pub offsets: bool,
    /// The host keeps each terminal's screen (see the top of this file).
    #[serde(default)]
    pub screens: bool,
}

/// Where a running host can be reached. Written by the host, owner-only.
#[derive(Serialize, Deserialize)]
struct State {
    port: u16,
    token: String,
    pid: u32,
}

/// The state file of `version`'s host.
fn state_path(dir: &Path, version: &str) -> PathBuf {
    dir.join(format!("termd-v{PROTOCOL}-{version}.json"))
}

/// State files of other builds' hosts, which may still run terminals. Hosts
/// before 0.7.4 all shared `termd-v{PROTOCOL}.json`.
fn older_state_paths(dir: &Path, version: &str) -> Vec<PathBuf> {
    let mine = state_path(dir, version);
    let shared = format!("termd-v{PROTOCOL}.json");
    let prefix = format!("termd-v{PROTOCOL}-");
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| *p != mine)
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            name == shared || (name.starts_with(&prefix) && name.ends_with(".json"))
        })
        .collect();
    paths.sort();
    paths
}

fn read_state(path: &Path) -> Result<State, String> {
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn write_state(dir: &Path, path: &Path, state: &State) -> Result<(), String> {
    let tmp = dir.join(format!(".termd-{}.tmp", std::process::id()));
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&tmp).map_err(|e| e.to_string())?;
        file.write_all(serde_json::to_string(state).unwrap().as_bytes())
            .map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn send<T: Serialize>(out: &mut TcpStream, value: &T) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(value).map_err(std::io::Error::other)?;
    line.push(b'\n');
    out.write_all(&line)
}

/// One line as JSON. None at a clean end of stream.
fn receive<T: for<'de> Deserialize<'de>>(input: &mut BufReader<TcpStream>) -> std::io::Result<Option<T>> {
    let mut line = String::new();
    if input.read_line(&mut line)? == 0 {
        return Ok(None);
    }
    serde_json::from_str(&line).map(Some).map_err(std::io::Error::other)
}

// ---- host -------------------------------------------------------------------

struct Term {
    /// What the shell is sent, written in order by this terminal's own thread.
    /// A write waits while the program is not reading (macOS holds about 1 KB:
    /// a paste into Claude Code while it starts), and it must not wait under
    /// the terms lock, or every terminal's keystrokes wait with it.
    input: Sender<Vec<u8>>,
    master: Box<dyn portable_pty::MasterPty + Send>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    output: Arc<Mutex<Output>>,
}

struct Host {
    terms: Mutex<HashMap<String, Term>>,
    clients: AtomicUsize,
    /// This host's state file.
    state: PathBuf,
    version: String,
    port: u16,
    /// Run inside another process (tests): leaving only withdraws the state
    /// file, never exits that process.
    in_process: bool,
}

/// Run the host for the app whose data folder is `dir`, until it has had no
/// terminals and no clients for a while. Returns at once if one is running.
pub fn serve(dir: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    run(dir, Some(IDLE_EXIT), &build_of(&exe)?)
}

/// Run the host of `osd`'s build for `dir` inside this process, and return
/// once it answers: what `Hosts::ensure(dir, osd)` then reaches without
/// starting one. For tests of the host's clients; it never exits the process.
pub fn serve_in_process(dir: &Path, osd: &Path) -> Result<(), String> {
    let version = build_of(osd)?;
    let state = state_path(dir, &version);
    let (dir, run_as) = (dir.to_path_buf(), version.clone());
    std::thread::spawn(move || run(&dir, None, &run_as));
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match Client::connect_at(&state) {
            Ok(_) => return Ok(()),
            Err(e) if Instant::now() > deadline => return Err(format!("host {version} never came up: {e}")),
            Err(_) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

/// Which build a host is: its version and the size of its binary. Two builds
/// of one version (a test package over a release) are two hosts, or the newer
/// app would keep using the older host's code until every terminal closed.
fn build_of(osd: &Path) -> Result<String, String> {
    let len = std::fs::metadata(osd).map_err(|e| format!("{}: {e}", osd.display()))?.len();
    Ok(format!("{VERSION}-{len}"))
}

fn run(dir: &Path, idle_exit: Option<Duration>, version: &str) -> Result<(), String> {
    let state = state_path(dir, version);
    if Client::connect_at(&state).is_ok() {
        return Ok(()); // One host per build and data folder.
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let token = random_token()?;
    write_state(dir, &state, &State { port, token: token.clone(), pid: std::process::id() })?;

    let host = Arc::new(Host {
        terms: Mutex::new(HashMap::new()),
        clients: AtomicUsize::new(0),
        state,
        version: version.to_string(),
        port,
        in_process: idle_exit.is_none(),
    });
    if let Some(idle) = idle_exit {
        let host = host.clone();
        std::thread::spawn(move || watch_idle(&host, idle));
    }
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let host = host.clone();
        let token = token.clone();
        std::thread::spawn(move || {
            host.clients.fetch_add(1, Ordering::SeqCst);
            let _ = host.handle(stream, &token);
            host.clients.fetch_sub(1, Ordering::SeqCst);
        });
    }
    Ok(())
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn watch_idle(host: &Host, idle: Duration) {
    let mut since: Option<Instant> = None;
    loop {
        std::thread::sleep(Duration::from_secs(1));
        let empty = host.terms.lock().map(|t| t.is_empty()).unwrap_or(false);
        if empty && host.clients.load(Ordering::SeqCst) == 0 {
            let start = *since.get_or_insert_with(Instant::now);
            if start.elapsed() >= idle {
                host.leave();
            }
        } else {
            since = None;
        }
    }
}

impl Host {
    /// Stop serving: the state file goes first (only if it still names this
    /// host), so nobody dials a host that is on its way out.
    fn leave(&self) {
        if read_state(&self.state).is_ok_and(|s| s.port == self.port && s.pid == std::process::id()) {
            let _ = std::fs::remove_file(&self.state);
        }
        if !self.in_process {
            std::process::exit(0)
        }
    }

    fn handle(self: &Arc<Self>, stream: TcpStream, token: &str) -> std::io::Result<()> {
        let _ = stream.set_nodelay(true);
        stream.set_read_timeout(Some(REPLY_TIMEOUT))?;
        let mut input = BufReader::new(stream.try_clone()?);
        let mut out = stream;
        let hello: Option<Hello> = receive(&mut input)?;
        if hello.is_none_or(|h| h.token != token) {
            return send(&mut out, &json!({ "error": "not authorized" }));
        }
        out.set_read_timeout(None)?;
        send(&mut out, &Welcome { version: self.version.clone(), protocol: PROTOCOL, pid: std::process::id(), offsets: true, screens: true })?;
        loop {
            let request: Request = match receive(&mut input) {
                Ok(Some(r)) => r,
                Ok(None) => return Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::Other => {
                    send(&mut out, &json!({ "error": format!("bad request: {e}") }))?;
                    continue;
                }
                Err(e) => return Err(e),
            };
            match request {
                Request::Attach { id, since } => return self.stream(&id, since, out),
                Request::Quit => {
                    if self.terms.lock().map(|t| t.is_empty()).unwrap_or(false) {
                        if read_state(&self.state).is_ok_and(|s| s.port == self.port) {
                            let _ = std::fs::remove_file(&self.state);
                        }
                        let _ = send(&mut out, &json!({ "ok": true }));
                        self.leave();
                        return Ok(());
                    }
                    send(&mut out, &json!({ "error": "terminals are running" }))?;
                }
                request => {
                    let reply = self.apply(request).unwrap_or_else(|e| json!({ "error": e }));
                    send(&mut out, &reply)?;
                }
            }
        }
    }

    fn apply(self: &Arc<Self>, request: Request) -> Result<Value, String> {
        let mut terms = self.terms.lock().map_err(|_| "terminal state poisoned")?;
        match request {
            Request::Open { id, spawn } => {
                if let Some(term) = terms.get(&id) {
                    // Reattached from a window of another size: the program
                    // redraws for this one.
                    if term.master.resize(spawn.size()).is_ok() {
                        if let Ok(mut output) = term.output.lock() {
                            output.resize(spawn.cols, spawn.rows);
                        }
                    }
                    return Ok(json!({ "created": false, "pid": term.child.process_id() }));
                }
                let term = self.start(&id, &spawn)?;
                let pid = term.child.process_id();
                terms.insert(id, term);
                Ok(json!({ "created": true, "pid": pid }))
            }
            Request::Write { id, data } => {
                let term = terms.get_mut(&id).ok_or("no such terminal")?;
                term.input.send(data.into_bytes()).map_err(|_| "the shell no longer takes input")?;
                Ok(json!({ "ok": true }))
            }
            Request::Resize { id, cols, rows } => {
                if let Some(term) = terms.get(&id) {
                    term.master.resize(pty_size(cols, rows)).map_err(|e| e.to_string())?;
                    if let Ok(mut output) = term.output.lock() {
                        output.resize(cols, rows);
                    }
                }
                Ok(json!({ "ok": true }))
            }
            Request::Close { id } => {
                // Waiting for the shell to exit is outside the lock: Claude Code
                // takes a moment, and other terminals keep working meanwhile.
                let term = terms.remove(&id);
                drop(terms);
                if let Some(mut term) = term {
                    let _ = term.child.kill();
                    let _ = term.child.wait();
                }
                Ok(json!({ "ok": true }))
            }
            Request::List => {
                let list: Vec<Info> = terms
                    .iter()
                    .map(|(id, term)| {
                        let size = term.master.get_size().unwrap_or_default();
                        Info {
                            id: id.clone(),
                            pid: term.child.process_id(),
                            foreground: foreground_of(term),
                            cols: size.cols,
                            rows: size.rows,
                        }
                    })
                    .collect();
                Ok(json!({ "terminals": list }))
            }
            Request::Screen { id } => {
                let term = terms.get(&id).ok_or("no such terminal")?;
                let shot = term.output.lock().ok().and_then(|o| o.snapshot()).ok_or("no screen")?;
                Ok(json!({ "screen": shot.data, "end": shot.end, "cols": shot.cols, "rows": shot.rows }))
            }
            Request::Attach { .. } | Request::Quit => unreachable!("handled per connection"),
        }
    }

    /// Start a PTY and the thread that reads it. Called under the terms lock,
    /// which the reader takes to forget an exited shell: a shell that exits at
    /// once is never removed before it is inserted.
    fn start(self: &Arc<Self>, id: &str, spawn: &Spawn) -> Result<Term, String> {
        let pair = NativePtySystem::default().openpty(spawn.size()).map_err(|e| e.to_string())?;
        let child = pair.slave.spawn_command(spawn.command()).map_err(|e| e.to_string())?;
        // Or the master never sees EOF when the shell exits.
        drop(pair.slave);
        let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let (input, pending) = channel::<Vec<u8>>();
        // Ends when the terminal is dropped (its sender with it) or the shell
        // stops taking input.
        std::thread::spawn(move || {
            for data in pending {
                if writer.write_all(&data).and_then(|()| writer.flush()).is_err() {
                    break;
                }
            }
        });
        let output = Arc::new(Mutex::new(Output::with_screen(spawn.cols, spawn.rows)));

        let host = self.clone();
        let reader_output = output.clone();
        let reader_id = id.to_string();
        std::thread::spawn(move || {
            let mut buffer = [0u8; 8192];
            let mut pending: Vec<u8> = Vec::new();
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        pending.extend_from_slice(&buffer[..n]);
                        let chunk = take_utf8(&mut pending);
                        if !chunk.is_empty() {
                            if let Ok(mut out) = reader_output.lock() {
                                out.push(&chunk);
                            }
                        }
                    }
                }
            }
            if let Ok(mut out) = reader_output.lock() {
                out.end();
            }
            // Forget it only if the id still names THIS shell: a close and a
            // reopen of the same id may have happened before this EOF.
            let exited = host.terms.lock().ok().and_then(|mut terms| {
                let same = terms.get(&reader_id).is_some_and(|t| Arc::ptr_eq(&t.output, &reader_output));
                if same { terms.remove(&reader_id) } else { None }
            });
            if let Some(mut term) = exited {
                let _ = term.child.wait(); // reap it
            }
        });
        Ok(Term { input, master: pair.master, child, output })
    }

    /// Serve one terminal's output on this connection until the shell exits
    /// or the reader goes away.
    fn stream(&self, id: &str, since: Option<u64>, mut out: TcpStream) -> std::io::Result<()> {
        let output = self.terms.lock().ok().and_then(|terms| terms.get(id).map(|t| t.output.clone()));
        let rx = match (output, since) {
            (Some(output), Some(since)) => {
                let Ok(mut output) = output.lock() else { return send(&mut out, &json!({ "exit": true })) };
                let (text, from, rx) = output.follow(since);
                drop(output);
                send(&mut out, &json!({ "data": text, "from": from }))?;
                Some(rx)
            }
            (Some(output), None) => output.lock().ok().map(|mut o| o.subscribe()),
            (None, _) => None,
        };
        if let Some(rx) = rx {
            loop {
                match rx.recv_timeout(READER_CHECK) {
                    Ok(chunk) => send(&mut out, &json!({ "data": chunk }))?,
                    Err(RecvTimeoutError::Timeout) if reader_gone(&out) => return Ok(()),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
        }
        send(&mut out, &json!({ "exit": true }))
    }
}

/// A reader sends nothing after its attach, so a connection with something to
/// read has been closed (or reset) at the other end.
fn reader_gone(out: &TcpStream) -> bool {
    if out.set_nonblocking(true).is_err() {
        return true;
    }
    let gone = match out.peek(&mut [0u8; 1]) {
        Ok(n) => n == 0,
        Err(e) => e.kind() != std::io::ErrorKind::WouldBlock,
    };
    gone || out.set_nonblocking(false).is_err()
}

#[cfg(unix)]
fn foreground_of(term: &Term) -> Option<u32> {
    term.master.process_group_leader().filter(|p| *p > 0).map(|p| p as u32)
}

#[cfg(not(unix))]
fn foreground_of(_term: &Term) -> Option<u32> {
    None
}

// ---- client -----------------------------------------------------------------

/// A control connection to the host.
pub struct Client {
    port: u16,
    token: String,
    input: BufReader<TcpStream>,
    out: TcpStream,
    pub welcome: Welcome,
    broken: bool,
}

fn dial(port: u16, token: &str) -> Result<(BufReader<TcpStream>, TcpStream, Welcome), String> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut out = TcpStream::connect_timeout(&addr, Duration::from_secs(1)).map_err(|e| e.to_string())?;
    let _ = out.set_nodelay(true);
    out.set_read_timeout(Some(REPLY_TIMEOUT)).map_err(|e| e.to_string())?;
    let mut input = BufReader::new(out.try_clone().map_err(|e| e.to_string())?);
    send(&mut out, &Hello { token: token.into(), protocol: PROTOCOL }).map_err(|e| e.to_string())?;
    let reply: Value = receive(&mut input).map_err(|e| e.to_string())?.ok_or("terminal host closed")?;
    if let Some(e) = reply.get("error").and_then(Value::as_str) {
        return Err(e.to_string());
    }
    let welcome = serde_json::from_value(reply).map_err(|e| e.to_string())?;
    Ok((input, out, welcome))
}

impl Client {
    fn connect_at(state: &Path) -> Result<Client, String> {
        let state = read_state(state)?;
        let (input, out, welcome) = dial(state.port, &state.token)?;
        Ok(Client { port: state.port, token: state.token, input, out, welcome, broken: false })
    }

    /// The connection failed mid-request: dial again before the next one.
    pub fn is_broken(&self) -> bool {
        self.broken
    }

    fn call(&mut self, request: &Request) -> Result<Value, String> {
        let reply = send(&mut self.out, request).and_then(|()| receive::<Value>(&mut self.input));
        let reply = match reply {
            Ok(Some(v)) => v,
            Ok(None) => {
                self.broken = true;
                return Err("terminal host closed the connection".into());
            }
            Err(e) => {
                self.broken = true;
                return Err(format!("terminal host: {e}"));
            }
        };
        match reply.get("error").and_then(Value::as_str) {
            Some(e) => Err(e.to_string()),
            None => Ok(reply),
        }
    }

    /// Start `id`, or find it running. (created, shell pid)
    pub fn open(&mut self, id: &str, spawn: &Spawn) -> Result<(bool, Option<u32>), String> {
        let reply = self.call(&Request::Open { id: id.into(), spawn: spawn.clone() })?;
        let created = reply.get("created").and_then(Value::as_bool).unwrap_or(false);
        let pid = reply.get("pid").and_then(Value::as_u64).map(|p| p as u32);
        Ok((created, pid))
    }

    pub fn write(&mut self, id: &str, data: &str) -> Result<(), String> {
        self.call(&Request::Write { id: id.into(), data: data.into() }).map(drop)
    }

    pub fn resize(&mut self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        self.call(&Request::Resize { id: id.into(), cols, rows }).map(drop)
    }

    pub fn close(&mut self, id: &str) -> Result<(), String> {
        self.call(&Request::Close { id: id.into() }).map(drop)
    }

    pub fn list(&mut self) -> Result<Vec<Info>, String> {
        let reply = self.call(&Request::List)?;
        serde_json::from_value(reply.get("terminals").cloned().unwrap_or_default()).map_err(|e| e.to_string())
    }

    /// `id`'s screen, from a host that says `screens`.
    pub fn snapshot(&mut self, id: &str) -> Result<Snapshot, String> {
        let reply = self.call(&Request::Screen { id: id.into() })?;
        let num = |k: &str| reply.get(k).and_then(Value::as_u64).ok_or(format!("terminal host sent no {k}"));
        Ok(Snapshot {
            data: reply.get("screen").and_then(Value::as_str).ok_or("terminal host sent no screen")?.to_string(),
            end: num("end")?,
            cols: num("cols")? as u16,
            rows: num("rows")? as u16,
        })
    }

    /// Ask an idle host to exit. Refused while it has terminals.
    pub fn quit(&mut self) -> Result<(), String> {
        self.call(&Request::Quit).map(drop)
    }

    /// `id`'s output on a connection of its own: recent output, then live,
    /// ending when the shell exits or the host goes away.
    pub fn attach(&self, id: &str) -> Result<Attached, String> {
        let (input, mut out, _) = dial(self.port, &self.token)?;
        out.set_read_timeout(None).map_err(|e| e.to_string())?;
        send(&mut out, &Request::Attach { id: id.into(), since: None }).map_err(|e| e.to_string())?;
        Ok(Attached(input))
    }

    /// Like `attach`, for a host without `offsets`: such a host sends the
    /// recent output as it was read, chunk by chunk, then live output, with
    /// nothing in between. What arrives in its first burst (until a pause, or
    /// at most `RECENT_WAIT`) is returned as the recent output; it may end a
    /// little early or late, and the rest follows on the receiver.
    pub fn attach_recent(&self, id: &str) -> Result<(String, Receiver<String>), String> {
        let attached = self.attach(id)?;
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            for chunk in attached {
                if tx.send(chunk).is_err() {
                    return;
                }
            }
        });
        let deadline = Instant::now() + RECENT_WAIT;
        let mut recent = String::new();
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(RECENT_PAUSE.min(left)) {
                Ok(chunk) => recent.push_str(&chunk),
                Err(_) => break,
            }
        }
        Ok((recent, rx))
    }

    /// Like `attach`, from offset `since` of `id`'s output (see `Output::follow`):
    /// that output, where it starts, then live output. Only for a host that
    /// says `offsets`, which answers at once.
    pub fn attach_from(&self, id: &str, since: u64) -> Result<(String, u64, Attached), String> {
        let (mut input, mut out, _) = dial(self.port, &self.token)?;
        send(&mut out, &Request::Attach { id: id.into(), since: Some(since) }).map_err(|e| e.to_string())?;
        let first: Value = receive(&mut input).map_err(|e| e.to_string())?.ok_or("terminal host closed")?;
        out.set_read_timeout(None).map_err(|e| e.to_string())?;
        let text = first.get("data").and_then(Value::as_str).ok_or("no such terminal")?;
        let from = first.get("from").and_then(Value::as_u64).ok_or("terminal host sent no offset")?;
        Ok((text.to_string(), from, Attached(input)))
    }
}

pub struct Attached(BufReader<TcpStream>);

impl Iterator for Attached {
    type Item = String;
    fn next(&mut self) -> Option<String> {
        let line: Value = receive(&mut self.0).ok()??;
        line.get("data").and_then(Value::as_str).map(str::to_string)
    }
}

// ---- starting the host ------------------------------------------------------

/// A client of this build's host for `dir`, starting one from `osd` (the
/// bundled CLI) when none runs. Older builds' hosts are `Hosts`' business.
pub fn ensure(dir: &Path, osd: &Path) -> Result<Client, String> {
    let state = state_path(dir, &build_of(osd)?);
    if let Ok(client) = Client::connect_at(&state) {
        return Ok(client);
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let exe = host_binary(dir, osd)?;
    spawn_detached(&exe, dir)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match Client::connect_at(&state) {
            Ok(client) => return Ok(client),
            Err(e) if Instant::now() > deadline => return Err(format!("terminal host did not start: {e}")),
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

/// `version` ("0.7.2", "0.7.3-beta.1") is before `than`. Unreadable is old.
fn older_than(version: &str, than: (u32, u32, u32)) -> bool {
    let mut parts = version.split(|c: char| !c.is_ascii_digit()).map(|p| p.parse::<u32>());
    match (parts.next(), parts.next(), parts.next()) {
        (Some(Ok(a)), Some(Ok(b)), Some(Ok(c))) => (a, b, c) < than,
        _ => true,
    }
}

/// True when some host of `dir`, of any build, may be running.
pub fn any_host(dir: &Path) -> bool {
    // Older than no build: every state file there is.
    !older_state_paths(dir, "").is_empty()
}

/// Every host the app uses: this build's, which starts every new terminal, and
/// older builds' that still run terminals from before an update. Each terminal
/// is reached on the host that runs it. An older host left with no terminals is
/// asked to exit; the control connection held here would keep it alive.
pub struct Hosts {
    current: Client,
    older: Vec<Client>,
    /// Terminal id → its host in `older`.
    owners: HashMap<String, usize>,
}

impl Hosts {
    /// This build's host (started if need be) and every older one still running.
    pub fn ensure(dir: &Path, osd: &Path) -> Result<Hosts, String> {
        Ok(Hosts::around(ensure(dir, osd)?, dir, &build_of(osd)?))
    }

    fn around(current: Client, dir: &Path, version: &str) -> Hosts {
        let older = older_state_paths(dir, version).iter().filter_map(|p| Client::connect_at(p).ok()).collect();
        let mut hosts = Hosts { current, older, owners: HashMap::new() };
        let _ = hosts.list(); // learns the owners, retires idle older hosts
        hosts.sweep_dead_readers();
        hosts
    }

    /// A host before 0.7.3 notices a reader that went away only when it writes
    /// to it, and a quiet terminal writes nothing: each app restart left the
    /// last app's readers open in it, until it ran out of files and refused
    /// every pane (2026-11-17: 78 dead readers, 259 of 256 files). Resizing each
    /// of its terminals one row shorter and back makes the programs repaint
    /// twice; writing those repaints, the host drops its dead readers. Only the
    /// height changes: a width the pane does not have makes a program like
    /// Claude Code wrap its repaint, miss lines when erasing it, and leave
    /// copies behind. Run on each connect, it clears the last app's readers
    /// before this one adds its own. A newer host checks its readers itself.
    fn sweep_dead_readers(&mut self) {
        let mut swept = Vec::new();
        for host in self.older.iter_mut().filter(|h| older_than(&h.welcome.version, (0, 7, 3))) {
            let Ok(list) = host.list() else { continue };
            for t in list.iter().filter(|t| t.rows > 1) {
                let _ = host.resize(&t.id, t.cols, t.rows - 1);
            }
            swept.push(list);
        }
        if swept.is_empty() {
            return;
        }
        // A program takes a moment to repaint; two resizes in a row would be
        // read as one, back at the size it already had, and repaint nothing.
        std::thread::sleep(Duration::from_millis(300));
        let older = self.older.iter_mut().filter(|h| older_than(&h.welcome.version, (0, 7, 3)));
        for (host, list) in older.zip(swept) {
            for t in &list {
                let _ = host.resize(&t.id, t.cols, t.rows);
            }
        }
    }

    /// The process id of this build's host.
    pub fn pid(&self) -> u32 {
        self.current.welcome.pid
    }

    /// A connection failed mid-request: dial every host again before the next one.
    pub fn is_broken(&self) -> bool {
        self.current.is_broken() || self.older.iter().any(Client::is_broken)
    }

    /// Every running terminal, on any host.
    pub fn list(&mut self) -> Result<Vec<Info>, String> {
        let mut all = self.current.list()?;
        self.owners.clear();
        let mut kept = Vec::new();
        for mut host in std::mem::take(&mut self.older) {
            match host.list() {
                Ok(list) if list.is_empty() => {
                    let _ = host.quit();
                }
                Ok(list) => {
                    for info in &list {
                        self.owners.insert(info.id.clone(), kept.len());
                    }
                    all.extend(list);
                    kept.push(host);
                }
                // Gone (it exited or was killed): its terminals went with it.
                Err(_) => {}
            }
        }
        self.older = kept;
        Ok(all)
    }

    /// `id` where it runs, on any host. None when no host runs it.
    pub fn find(&mut self, id: &str) -> Result<Option<Info>, String> {
        Ok(self.list()?.into_iter().find(|t| t.id == id))
    }

    /// `id`'s output for an app's views: a copy that starts where the host's
    /// screen of it ends (see `Output::follow_screen`), and the stream of what
    /// comes after. A host that keeps no screen sends the output it has.
    pub fn follow(&mut self, id: &str) -> Result<(Output, Box<dyn Iterator<Item = String> + Send>), String> {
        let screen = self.snapshot(id).transpose()?;
        let host = self.client_for(id);
        Ok(match screen {
            Some(screen) => {
                let (recent, from, stream) = host.attach_from(id, screen.end)?;
                let mut output = Output::starting_at(from);
                output.push(&recent);
                (output, Box::new(stream))
            }
            None if host.welcome.offsets => {
                let (recent, from, stream) = host.attach_from(id, 0)?;
                let mut output = Output::starting_at(from);
                output.push(&recent);
                (output, Box::new(stream))
            }
            None => {
                let (recent, stream) = host.attach_recent(id)?;
                let mut output = Output::default();
                output.push(&recent);
                (output, Box::new(stream.into_iter()))
            }
        })
    }

    /// The host that runs `id`: an older one only for a terminal it already has.
    pub fn client_for(&self, id: &str) -> &Client {
        self.owners.get(id).map_or(&self.current, |&i| &self.older[i])
    }

    fn client_for_mut(&mut self, id: &str) -> &mut Client {
        match self.owners.get(id) {
            Some(&i) => &mut self.older[i],
            None => &mut self.current,
        }
    }

    /// Start `id` on this build's host, or find it running on any host.
    pub fn open(&mut self, id: &str, spawn: &Spawn) -> Result<(bool, Option<u32>), String> {
        // Fresh owners: an older host's terminal that has since exited must
        // start again on this build's host, not on the older one.
        self.list()?;
        self.client_for_mut(id).open(id, spawn)
    }

    pub fn write(&mut self, id: &str, data: &str) -> Result<(), String> {
        self.client_for_mut(id).write(id, data)
    }

    pub fn resize(&mut self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        self.client_for_mut(id).resize(id, cols, rows)
    }

    /// `id`'s screen, when its host keeps screens.
    pub fn snapshot(&mut self, id: &str) -> Option<Result<Snapshot, String>> {
        let host = self.client_for_mut(id);
        host.welcome.screens.then(|| host.snapshot(id))
    }

    pub fn close(&mut self, id: &str) -> Result<(), String> {
        let older = self.owners.contains_key(id);
        self.client_for_mut(id).close(id)?;
        if older {
            let _ = self.list(); // the older host may have had its last terminal
        }
        Ok(())
    }
}

/// The binary the host runs from: a copy in the data folder, never the file
/// in the install. Nothing of the install may be running while it is replaced:
/// the Windows installer kills every process imaged under the install folder,
/// an AppImage's files vanish when the app that mounted them exits, and on
/// macOS a manual install (closing the app, dragging the new one over it) must
/// not meet a running file inside the old bundle.
fn host_binary(dir: &Path, osd: &Path) -> Result<PathBuf, String> {
    let folder = dir.join("termd");
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let name = format!("osd-{}{}", build_of(osd)?, std::env::consts::EXE_SUFFIX);
    let target = folder.join(&name);
    if !target.is_file() {
        let tmp = folder.join(format!(".{name}.{}", std::process::id()));
        std::fs::copy(osd, &tmp).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
    }
    // Older copies; one still running is refused (Windows) or kept by its
    // process until it exits (Linux).
    if let Ok(entries) = std::fs::read_dir(&folder) {
        for entry in entries.flatten() {
            if entry.file_name() != name.as_str() {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Ok(target)
}

fn spawn_detached(exe: &Path, dir: &Path) -> Result<(), String> {
    use std::process::Stdio;
    let mut command = crate::runtime::quiet_command(exe);
    command
        .arg("termd")
        .arg("--dir")
        .arg(dir)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        // Out of the app's job, if it is in one that kills its members on exit.
        command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB);
        if let Ok(child) = command.spawn() {
            return reap(child);
        }
        command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    let child = command.spawn().map_err(|e| format!("{}: {e}", exe.display()))?;
    reap(child)
}

/// Collect the exit status of a host that ends while we still run.
fn reap(mut child: std::process::Child) -> Result<(), String> {
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_view_sizes_a_terminal_and_the_others_follow_until_they_take_over() {
        let web = Viewer { id: "tab1".into(), kind: "web".into() };
        let mut c = Controller::default();
        let seen = c.watch(80, 24);
        assert_eq!(seen.try_recv().unwrap(), Control { by: None, cols: 80, rows: 24 });

        // Nobody controls it: the first view to size it takes it.
        assert!(c.resize(&Viewer::desktop(), 60, 22));
        assert_eq!(seen.try_recv().unwrap().by, Some(Viewer::desktop()));
        // Another view's box is ignored, an unnamed (older) page's too.
        assert!(!c.resize(&web, 50, 21));
        assert!(!c.resize(&Viewer::unnamed(), 50, 21));
        assert!(seen.try_recv().is_err());
        assert!(c.resize(&Viewer::desktop(), 61, 22));
        assert_eq!(seen.try_recv().unwrap(), Control { by: Some(Viewer::desktop()), cols: 61, rows: 22 });

        // Taking over; then the one that left lets go of nothing.
        c.claim(web.clone(), 50, 21);
        assert_eq!(seen.try_recv().unwrap(), Control { by: Some(web.clone()), cols: 50, rows: 21 });
        c.release("desktop", 50, 21);
        assert!(seen.try_recv().is_err());
        c.release("tab1", 50, 21);
        assert_eq!(seen.try_recv().unwrap(), Control { by: None, cols: 50, rows: 21 });
    }

    #[test]
    fn a_viewer_names_itself_plainly() {
        assert!(Viewer::desktop().is_valid());
        assert!(Viewer { id: "a1-b2".into(), kind: "phone".into() }.is_valid());
        assert!(!Viewer { id: "a b".into(), kind: "web".into() }.is_valid());
        assert!(!Viewer { id: "x".into(), kind: "tv".into() }.is_valid());
        assert!(!Viewer { id: "".into(), kind: "web".into() }.is_valid());
    }

    #[test]
    fn a_reattaching_reader_gets_recent_output_then_live_output() {
        let mut out = Output::default();
        out.push("$ ls\r\n");
        let early = out.subscribe();
        out.push("a.txt\r\n");
        let late = out.subscribe();
        assert_eq!(early.try_iter().collect::<Vec<_>>(), ["$ ls\r\n", "a.txt\r\n"]);
        assert_eq!(late.try_iter().collect::<Vec<_>>(), ["$ ls\r\na.txt\r\n"]);
        drop(early);
        out.push("$ ");
        assert_eq!(out.readers.len(), 1);
        assert_eq!(late.try_iter().collect::<Vec<_>>(), ["$ "]);
    }

    #[test]
    fn a_replay_asks_the_new_screen_nothing() {
        let mut out = Output::default();
        // What Claude Code sends as it starts, split across reads.
        out.push("\x1b[c\x1b]10;?\x1b\\\x1b]11;?\x07\x1b]4;0;?;1");
        out.push(";?\x1b\\\x1b[6n\x1b[>q\x1b[?u\x1b[?2004$p\x1bP$q m\x1b\\");
        out.push("\x1b[1;31mhi\x1b[0m\x1b]0;title\x07\x1b[?2004h$ ");
        let replay = out.subscribe().try_iter().collect::<Vec<_>>();
        assert_eq!(replay, ["\x1b[1;31mhi\x1b[0m\x1b]0;title\x07\x1b[?2004h$ "]);
        assert_eq!(strip_queries("a\x1b[6"), "a\x1b[6");
        assert_eq!(strip_queries("中\x1b[c文"), "中文");
    }

    #[test]
    fn a_reader_can_follow_on_from_an_offset_it_has_seen() {
        let mut out = Output::starting_at(0);
        out.push("\x1b[6n$ ls\r\n");
        out.push("a.txt\r\n");
        // From where an earlier reader left off: the rest, unaltered.
        let (text, from, rx) = out.follow(10);
        assert_eq!((text.as_str(), from), ("a.txt\r\n", Some(10)));
        out.push("$ ");
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), ["$ "]);
        // From where nothing is held any more, or mid-character: everything.
        let (text, from, _) = out.follow(99);
        assert_eq!((text.as_str(), from), ("\x1b[6n$ ls\r\na.txt\r\n$ ", Some(0)));
        let mut wide = Output::starting_at(7);
        wide.push("中");
        assert_eq!(wide.follow(8).1, Some(7));
        assert_eq!(wide.follow(10).0, "");
        // Offsets move with what is dropped from the front.
        let mut long = Output::starting_at(0);
        let chunk = "x".repeat(100 * 1024);
        for _ in 0..5 {
            long.push(&chunk);
        }
        assert_eq!(long.follow(0).1, Some(5 * chunk.len() as u64 - long.recent_len as u64));
        // A copy that joined at an unknown point knows no offsets.
        assert_eq!(Output::default().follow(0).1, None);
    }

    #[test]
    fn a_view_gets_the_screen_then_exactly_the_output_after_it() {
        let shot = |end| Snapshot { data: "[screen]".into(), end, cols: 80, rows: 24 };
        // The host's screen is behind this copy: the output since it comes too.
        let mut out = Output::starting_at(10);
        out.push("ab中");
        let behind = out.follow_screen(&shot(12));
        assert_eq!(behind.recv().unwrap(), "[screen]中");
        // Ahead of it: what is still on its way is in the screen already.
        let ahead = out.follow_screen(&shot(18));
        let mid_character = out.follow_screen(&shot(19));
        out.push("cd");
        out.push("e中f");
        assert_eq!(ahead.recv().unwrap(), "[screen]");
        assert_eq!(ahead.recv().unwrap(), "中f");
        assert_eq!(mid_character.recv().unwrap(), "[screen]");
        assert_eq!(mid_character.recv().unwrap(), "f");
        assert_eq!(behind.recv().unwrap(), "cd");
        assert_eq!(behind.recv().unwrap(), "e中f");
    }

    #[test]
    fn the_hosts_screen_follows_its_output_and_size() {
        let mut out = Output::with_screen(10, 3);
        out.push("hello");
        out.resize(20, 4);
        let shot = out.snapshot().unwrap();
        assert_eq!((shot.end, shot.cols, shot.rows), (5, 20, 4));
        assert!(shot.data.contains("hello"));
        assert_eq!(Output::starting_at(0).snapshot(), None, "the app's copy keeps no screen");
    }

    #[test]
    fn recent_output_is_capped_in_whole_chunks() {
        let mut out = Output::default();
        let chunk = "x".repeat(100 * 1024);
        for _ in 0..5 {
            out.push(&chunk);
        }
        assert!(out.recent_len <= RECENT_BYTES);
        assert!(out.recent.iter().all(|c| c.len() == chunk.len()));
    }

    #[test]
    fn a_character_split_across_reads_arrives_whole() {
        let rule = "a─b".as_bytes();
        let mut pending = rule[..2].to_vec();
        assert_eq!(take_utf8(&mut pending), "a");
        assert_eq!(pending, vec![0xE2]);
        pending.extend_from_slice(&rule[2..]);
        assert_eq!(take_utf8(&mut pending), "─b");
        assert!(pending.is_empty());
    }

    #[test]
    fn every_split_point_of_wide_text_decodes_losslessly() {
        let text = "设计 ⏺ 🧪 ─│ ok";
        let bytes = text.as_bytes();
        for cut in 0..=bytes.len() {
            let mut pending = bytes[..cut].to_vec();
            let mut out = take_utf8(&mut pending);
            pending.extend_from_slice(&bytes[cut..]);
            out += &take_utf8(&mut pending);
            assert_eq!(out, text, "cut at {cut}");
        }
    }

    #[test]
    fn invalid_bytes_do_not_stall_the_terminal() {
        let mut pending = vec![b'a', 0x80, b'b'];
        assert_eq!(take_utf8(&mut pending), "a\u{FFFD}b");
        assert!(pending.is_empty());
    }

    #[test]
    fn a_spawn_round_trips_through_a_command() {
        let mut command = CommandBuilder::new("/bin/sh");
        command.arg("-l");
        command.cwd("/tmp");
        command.env("OSD_PROBE", "1");
        let spawn = Spawn::from_command(&command, 80, 24);
        assert_eq!(spawn.argv, ["/bin/sh", "-l"]);
        assert_eq!(spawn.cwd.as_deref(), Some("/tmp"));
        assert!(spawn.env.contains(&("OSD_PROBE".into(), "1".into())));
        let back = spawn.command();
        assert_eq!(back.get_argv(), command.get_argv());
        assert_eq!(back.get_env("OSD_PROBE").and_then(|v| v.to_str()), Some("1"));
    }

    /// Read `attached` until `want` shows up, or fail after a few seconds.
    #[cfg(unix)]
    fn read_until(attached: impl Iterator<Item = String> + Send + 'static, want: &str) -> String {
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            let mut seen = String::new();
            for chunk in attached {
                seen += &chunk;
                if tx.send(seen.clone()).is_err() {
                    return;
                }
            }
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut seen = String::new();
        while !seen.contains(want) {
            let left = deadline.saturating_duration_since(Instant::now());
            seen = rx.recv_timeout(left).unwrap_or_else(|_| panic!("never saw {want:?} in {seen:?}"));
        }
        seen
    }

    #[cfg(unix)]
    #[test]
    fn a_terminal_outlives_its_client_and_replays_to_the_next() {
        let dir = std::env::temp_dir().join(format!("osd-termd-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let host_dir = dir.clone();
        std::thread::spawn(move || run(&host_dir, None, VERSION));
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut first = loop {
            match Client::connect_at(&state_path(&dir, VERSION)) {
                Ok(c) => break c,
                Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                Err(e) => panic!("host never came up: {e}"),
            }
        };
        assert_eq!(first.welcome.protocol, PROTOCOL);

        let mut command = CommandBuilder::new("/bin/sh");
        command.env("PS1", "$ ");
        let spawn = Spawn::from_command(&command, 80, 24);
        let (created, pid) = first.open("t1", &spawn).unwrap();
        assert!(created && pid.is_some());
        let live = first.attach("t1").unwrap();
        first.write("t1", "echo kept-$((40+2))\n").unwrap();
        read_until(live, "kept-42");

        // The app goes away (update, crash, quit); the shell does not.
        drop(first);
        let mut second = Client::connect_at(&state_path(&dir, VERSION)).unwrap();
        let (created, again) = second.open("t1", &spawn).unwrap();
        assert!(!created, "a running terminal is found, not started again");
        assert_eq!(again, pid);
        assert_eq!(second.list().unwrap().iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), ["t1"]);
        // The new client is replayed what it missed, and the shell still answers.
        let replay = second.attach("t1").unwrap();
        second.write("t1", "echo still-$((6*7))\n").unwrap();
        let seen = read_until(replay, "still-42");
        assert!(seen.contains("kept-42"), "recent output is replayed: {seen:?}");
        // From an offset: the output after it, and where that is.
        assert!(second.welcome.offsets);
        let (all, from, _) = second.attach_from("t1", 0).unwrap();
        assert_eq!(from, 0);
        let at = all.find("still-42").unwrap() as u64;
        let (rest, from, _) = second.attach_from("t1", at).unwrap();
        assert_eq!(from, at);
        assert!(rest.starts_with("still-42"), "{rest:?}");

        // Closing ends it, and its stream ends with it.
        let ending = second.attach("t1").unwrap();
        second.close("t1").unwrap();
        let _ = ending.count(); // returns only because the stream ended
        assert!(second.list().unwrap().is_empty());
        assert!(second.write("t1", "x").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A host of `version` serving `dir` in this process, once it answers.
    #[cfg(unix)]
    fn host_of(dir: &Path, version: &'static str) -> Client {
        let host_dir = dir.to_path_buf();
        std::thread::spawn(move || run(&host_dir, None, version));
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match Client::connect_at(&state_path(dir, version)) {
                Ok(c) => return c,
                Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                Err(e) => panic!("host {version} never came up: {e}"),
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_update_opens_new_terminals_in_its_own_host_and_keeps_the_old_ones_where_they_run() {
        let dir = std::env::temp_dir().join(format!("osd-termd-update-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let spawn = Spawn::from_command(&CommandBuilder::new("/bin/sh"), 80, 24);

        // Before the update: the old build's host runs a terminal.
        let mut old = host_of(&dir, "0.0.1");
        old.open("old-term", &spawn).unwrap();
        drop(old);

        // After it: this build's host beside the old one, not instead of it.
        let current = host_of(&dir, VERSION);
        let mut hosts = Hosts::around(current, &dir, VERSION);
        assert_eq!(hosts.older.len(), 1, "the old host still runs its terminal");
        let (created, _) = hosts.open("old-term", &spawn).unwrap();
        assert!(!created, "the old terminal is reached where it runs");
        assert_eq!(hosts.client_for("old-term").welcome.version, "0.0.1");
        let live = hosts.client_for("old-term").attach("old-term").unwrap();
        hosts.write("old-term", "echo old-$((40+2))\n").unwrap();
        read_until(live, "old-42");

        let (created, _) = hosts.open("new-term", &spawn).unwrap();
        assert!(created);
        assert_eq!(hosts.client_for("new-term").welcome.version, VERSION, "a new terminal opens in this build's host");
        let mut ids: Vec<String> = hosts.list().unwrap().into_iter().map(|i| i.id).collect();
        ids.sort();
        assert_eq!(ids, ["new-term", "old-term"]);

        // The old host's last terminal closes: it is asked to go, and does.
        hosts.close("old-term").unwrap();
        assert!(hosts.older.is_empty());
        assert!(!state_path(&dir, "0.0.1").exists(), "the old host withdrew its state file");
        assert!(older_state_paths(&dir, VERSION).is_empty());
        hosts.close("new-term").unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An app that starts after the one that opened its terminals (a restart,
    /// an update) reaches each where it runs, whether or not it has shown it
    /// yet: before 2026-12-30 a message sent to a terminal on a Screen not
    /// opened since the restart was "no such terminal" for half an hour.
    #[cfg(unix)]
    #[test]
    fn a_new_client_reaches_terminals_it_never_opened_where_they_run() {
        let dir = std::env::temp_dir().join(format!("osd-termd-unopened-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let spawn = Spawn::from_command(&CommandBuilder::new("/bin/sh"), 80, 24);

        // The last app: a terminal on an older build's host, one on this build's.
        let mut old = host_of(&dir, "0.0.1");
        old.open("p-old", &spawn).unwrap();
        drop(old);
        let mut last = Hosts::around(host_of(&dir, VERSION), &dir, VERSION);
        last.open("p-new", &spawn).unwrap();
        last.write("p-new", "echo before-$((40+2))\n").unwrap();
        read_until(last.client_for("p-new").attach("p-new").unwrap(), "before-42");
        drop(last);

        // A new app: it has opened nothing.
        let mut hosts = Hosts::around(Client::connect_at(&state_path(&dir, VERSION)).unwrap(), &dir, VERSION);
        assert_eq!(hosts.find("p-old").unwrap().map(|t| t.id).as_deref(), Some("p-old"));
        assert_eq!(hosts.find("p-new").unwrap().map(|t| (t.cols, t.rows)), Some((80, 24)));
        for (id, host) in [("p-old", "0.0.1"), ("p-new", VERSION)] {
            assert_eq!(hosts.client_for(id).welcome.version, host);
            let (output, stream) = hosts.follow(id).unwrap();
            drop(output);
            hosts.write(id, "echo sent-$((6*7))\n").unwrap();
            read_until(stream, "sent-42");
        }
        // The screen it follows from holds what came before it.
        let shot = hosts.snapshot("p-new").unwrap().unwrap();
        assert!(shot.data.contains("before-42"), "{:?}", shot.data);

        // Running nowhere: the host says so.
        assert_eq!(hosts.find("p9").unwrap().map(|t| t.id), None);
        assert_eq!(hosts.write("p9", "x"), Err("no such terminal".to_string()));
        assert!(hosts.follow("p9").is_err());

        hosts.close("p-old").unwrap();
        hosts.close("p-new").unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A paste into a program that is not reading yet (Claude Code starting)
    /// fills the PTY's input queue; the other terminals must not wait for it.
    #[cfg(unix)]
    #[test]
    fn a_paste_nobody_reads_yet_holds_up_no_other_terminal() {
        let dir = std::env::temp_dir().join(format!("osd-termd-paste-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut host = host_of(&dir, VERSION);
        let mut starting = CommandBuilder::new("/bin/sh");
        starting.args(["-c", "sleep 4; cat > /dev/null"]);
        host.open("starting", &Spawn::from_command(&starting, 80, 24)).unwrap();
        host.open("other", &Spawn::from_command(&CommandBuilder::new("/bin/sh"), 80, 24)).unwrap();
        let other = host.attach("other").unwrap();

        let at = Instant::now();
        host.write("starting", &"pasted line\n".repeat(700)).unwrap(); // ~8 KB, far past the queue
        host.write("other", "echo other-$((40+2))\n").unwrap();
        read_until(other, "other-42");
        assert!(at.elapsed() < Duration::from_secs(2), "waited {:?} behind the paste", at.elapsed());

        host.close("starting").unwrap();
        host.close("other").unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn the_host_keeps_each_terminals_screen() {
        let dir = std::env::temp_dir().join(format!("osd-termd-screen-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut host = host_of(&dir, VERSION);
        assert!(host.welcome.screens);
        host.open("t", &Spawn::from_command(&CommandBuilder::new("/bin/sh"), 40, 10)).unwrap();
        let out = host.attach("t").unwrap();
        host.write("t", "echo screen-$((40+2))\n").unwrap();
        read_until(out, "screen-42");
        host.resize("t", 50, 12).unwrap();
        let shot = host.snapshot("t").unwrap();
        assert_eq!((shot.cols, shot.rows), (50, 12));
        assert!(shot.data.contains("screen-42"), "{:?}", shot.data);
        assert!(shot.end > 0);
        host.close("t").unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_hosts_before_the_reader_check_are_swept() {
        assert!(older_than("0.7.0", (0, 7, 3)));
        assert!(older_than("0.7.2", (0, 7, 3)));
        assert!(!older_than("0.7.3", (0, 7, 3)));
        assert!(!older_than("0.8.0", (0, 7, 3)));
        assert!(!older_than("1.0.0-beta.1", (0, 7, 3)));
        assert!(older_than("garbage", (0, 7, 3)));
        assert!(!older_than("0.7.3-33839312", (0, 7, 3)), "a build reads as its version");
    }

    #[test]
    fn two_builds_of_one_version_are_two_hosts() {
        let dir = std::env::temp_dir().join(format!("osd-termd-builds-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (release, test) = (dir.join("osd-release"), dir.join("osd-test"));
        std::fs::write(&release, [0u8; 10]).unwrap();
        std::fs::write(&test, [0u8; 11]).unwrap();
        let (a, b) = (build_of(&release).unwrap(), build_of(&test).unwrap());
        assert_ne!(a, b);
        assert!(a.starts_with(VERSION) && b.starts_with(VERSION));
        // The release's host, still running terminals, is older to the test build.
        std::fs::write(state_path(&dir, &a), "{}").unwrap();
        assert_eq!(older_state_paths(&dir, &b), [state_path(&dir, &a)]);
        assert!(any_host(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hosts_from_before_versioned_state_files_count_as_older() {
        let dir = std::env::temp_dir().join(format!("osd-termd-names-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let shared = format!("termd-v{PROTOCOL}.json");
        let other = format!("termd-v{PROTOCOL}-0.0.1.json");
        let mine = format!("termd-v{PROTOCOL}-{VERSION}.json");
        for name in [&shared, &other, &mine, &"termd-v9.json".to_string(), &"other.json".to_string()] {
            std::fs::write(dir.join(name), "{}").unwrap();
        }
        let names: Vec<String> = older_state_paths(&dir, VERSION)
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        // Another protocol's hosts are never ours to drive.
        assert_eq!(names, [other, shared]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_reader_that_went_away_is_seen_without_a_write() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let reader = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (host_side, _) = listener.accept().unwrap();
        assert!(!reader_gone(&host_side), "a connected reader is still there");
        drop(reader);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !reader_gone(&host_side) {
            assert!(Instant::now() < deadline, "a closed reader is never seen");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn a_wrong_token_is_refused() {
        let dir = std::env::temp_dir().join(format!("osd-termd-token-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let host_dir = dir.clone();
        std::thread::spawn(move || run(&host_dir, None, VERSION));
        let deadline = Instant::now() + Duration::from_secs(5);
        let state = loop {
            if let Ok(s) = read_state(&state_path(&dir, VERSION)) {
                break s;
            }
            assert!(Instant::now() < deadline, "host never came up");
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(dial(state.port, "wrong").is_err());
        assert!(dial(state.port, &state.token).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
