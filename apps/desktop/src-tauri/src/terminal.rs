// A real shell in a pane.
//
// The contract is borrowed from Orca: a terminal is a PTY the UI owns by id —
// open it, write to it, resize it, close it, and read its bytes as they arrive.
// So is where the PTY lives: in the terminal host (`osd termd`, osd-core
// termd.rs), a background process that outlives the app. An update, a crash or
// a quit leaves every shell, and the Claude Code / Codex in it, running; the
// next app finds them by pane id, replays their recent output and carries on.
//
// This module is the host's client. It keeps, per terminal it has attached,
// the output stream the window and web clients read. Whether a terminal runs
// is the host's to say, never this module's: a terminal is attached the first
// time anything asks for it (its pane shown, a web view, `osd term`), and one
// whose pane has not been shown since the app started is running all the same.
// Taking "attached" for "running" made `osd term send` and `osd term read`
// answer "no such terminal" for every terminal on a Screen not opened since a
// restart (2026-12-30: 33 minutes of messages to one).
//
// A reopened pane does not get the shell's raw recent output: that was drawn
// for whatever widths the pane had over time, with the cursor moves of the
// programs that drew it, so replayed into one size it lands in the wrong
// places and the resize repaints the pane once spliced in come back as
// copies. The window saves its screen instead (`terminal_save_screen`), with
// the offset into the output it covers; a reopen draws that screen at the size
// it was saved at and replays only the output after it.
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};

use osd_core::termd::{self, Control, Controller, Hosts, Info, Output, Spawn, Viewer};
use portable_pty::CommandBuilder;
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

/// A terminal this app has attached.
struct Attached {
    output: Arc<Mutex<Output>>,
    pid: Option<u32>,
    /// (rows, cols), as last set from here.
    size: (u16, u16),
    /// Which view sizes it: the window, or a web tab (see `termd::Controller`).
    control: Controller,
}

#[derive(Default)]
struct Inner {
    /// This build's host and any older ones still running terminals.
    host: Option<Hosts>,
    terminals: HashMap<String, Attached>,
}

/// One lock for the host connection and the attached terminals: an open is a
/// check, a host call and an insert, and two opens for one id (a remount) must
/// not both get past the check.
#[derive(Default)]
pub struct TerminalState(Arc<Mutex<Inner>>);

type Shared = Arc<Mutex<Inner>>;

/// Where this app's terminal host is: the data folder, and the bundled `osd`
/// whose build names the host (see `termd::Hosts::ensure`).
struct Place {
    dir: PathBuf,
    osd: PathBuf,
}

fn place(app: &AppHandle) -> Result<Place, String> {
    Ok(Place { dir: data_dir(app)?, osd: bundled_osd()? })
}

fn shared(app: &AppHandle) -> Shared {
    app.state::<TerminalState>().0.clone()
}

impl Inner {
    /// A request to the host, starting the host if none runs. A connection the
    /// host dropped (it restarted) is dialled again, once.
    fn call<T>(&mut self, place: &Place, f: impl Fn(&mut Hosts) -> Result<T, String>) -> Result<T, String> {
        for _ in 0..2 {
            let host = match &mut self.host {
                Some(host) => host,
                None => self.host.insert(Hosts::ensure(&place.dir, &place.osd)?),
            };
            let result = f(host);
            if !host.is_broken() {
                return result;
            }
            self.host = None;
        }
        Err("the terminal host is not answering".into())
    }

    /// Whether any host may be running. With none, no terminal runs, and
    /// asking whether one does would start a host for nothing.
    fn any_host(&self, place: &Place) -> bool {
        self.host.is_some() || termd::any_host(&place.dir)
    }

    /// `id` as its host runs it. None when no host runs it.
    fn find(&mut self, place: &Place, id: &str) -> Result<Option<Info>, String> {
        if !self.any_host(place) {
            return Ok(None);
        }
        self.call(place, |host| host.find(id))
    }

    /// `id`, attached now if its host runs it and this app has not attached it
    /// yet. None when no host runs it.
    fn attached(&mut self, place: &Place, me: &Shared, id: &str) -> Result<Option<&mut Attached>, String> {
        if !self.terminals.contains_key(id) {
            let Some(t) = self.find(place, id)? else { return Ok(None) };
            self.attach(place, me, id.to_string(), t.cols, t.rows, t.pid)?;
        }
        Ok(self.terminals.get_mut(id))
    }

    /// Follow `id`, which its host runs, for the views (see `view`): a copy of
    /// its output from where the host's screen of it ends, kept current by a
    /// reader until the shell exits.
    fn attach(&mut self, place: &Place, me: &Shared, id: String, cols: u16, rows: u16, pid: Option<u32>) -> Result<(), String> {
        let (output, stream) = self.call(place, |host| host.follow(&id))?;
        let output = Arc::new(Mutex::new(output));
        let reader_output = output.clone();
        let reader_state = Arc::downgrade(me);
        let reader_id = id.clone();
        std::thread::spawn(move || {
            for chunk in stream {
                if let Ok(mut out) = reader_output.lock() {
                    out.push(&chunk);
                }
            }
            // The shell exited (or the host went away with it): readers' channels
            // close, and the id is free for a new shell — if it still names this one.
            if let Ok(mut out) = reader_output.lock() {
                out.end();
            }
            if let Some(state) = reader_state.upgrade() {
                if let Ok(mut inner) = state.lock() {
                    if inner.terminals.get(&reader_id).is_some_and(|t| Arc::ptr_eq(&t.output, &reader_output)) {
                        inner.terminals.remove(&reader_id);
                    }
                }
            }
        });
        let size = (rows.max(1), cols.max(1));
        self.terminals.insert(id, Attached { output, pid, size, control: Controller::default() });
        Ok(())
    }
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// The bundled `osd`, which runs the host. Tauri bundles it next to the app
/// binary under its plain name (in development: `scripts/dev/build-osd-sidecar.sh`).
fn bundled_osd() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let name = if cfg!(windows) { "osd.exe" } else { "osd" };
    let path = exe.parent().ok_or("no app folder")?.join(name);
    if path.is_file() {
        Ok(path)
    } else {
        Err(format!("terminal host missing: {} (dev: scripts/dev/build-osd-sidecar.sh)", path.display()))
    }
}

/// Each shell's process id, keyed by the pane that owns it: the status bar
/// says WHICH terminal is using the memory. Every shell the host runs, shown
/// or not: one on a Screen not opened since the app started uses memory too.
pub fn pids(state: &TerminalState) -> HashMap<String, u32> {
    let Ok(mut inner) = state.0.lock() else { return HashMap::new() };
    if let Some(Ok(running)) = inner.host.as_mut().map(Hosts::list) {
        return running.into_iter().filter_map(|t| Some((t.id, t.pid?))).collect();
    }
    inner.terminals.iter().filter_map(|(id, t)| Some((id.clone(), t.pid?))).collect()
}

/// The terminal host's process id, once this app has reached it: what the
/// terminals' programs (a dev server, say) run under.
pub fn host_pid(state: &TerminalState) -> Option<u32> {
    state.0.lock().ok()?.host.as_ref().map(Hosts::pid)
}

/// The shell to run. `$SHELL` is the user's actual choice; the fallbacks only
/// matter on a machine that does not set it.
fn default_shell() -> String {
    if cfg!(windows) {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".to_string())
    } else {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string())
    }
}

/// Start a shell, or attach the one already running under this pane's id.
///
/// `id` is the caller's own handle for it — the pane's leaf id — so a reopen
/// after a reload or a relaunch finds the same shell without asking for a name.
#[tauri::command(async)]
pub fn terminal_open(
    app: AppHandle,
    id: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<Opened, String> {
    open(&app, id, cwd, cols, rows)
}

#[derive(Serialize)]
pub struct Opened {
    /// True when a new shell was started; false when `id` was already running
    /// (a remount, a web client sharing these Screens, or a shell that
    /// outlived the last app). Only a new shell may be sent the pane's
    /// startup command.
    pub created: bool,
    /// The size the shell runs at: what its screen is drawn at. A pane
    /// reopening on a running shell starts at it and resizes from there.
    pub cols: u16,
    pub rows: u16,
}

fn open(app: &AppHandle, id: String, cwd: Option<String>, cols: u16, rows: u16) -> Result<Opened, String> {
    let (state, place) = (shared(app), place(app)?);
    let mut inner = state.lock().map_err(|_| "terminal state poisoned")?;
    if let Some(t) = inner.terminals.get(&id) {
        let (rows, cols) = t.size;
        return Ok(Opened { created: false, cols, rows });
    }

    // A running shell keeps its size: opening it at the pane's would make its
    // program repaint before the pane has drawn what came before.
    let running = inner.call(&place, |host| host.find(&id))?;
    let (cols, rows) = running.map_or((cols, rows), |t| (t.cols, t.rows));
    let spawn = Spawn::from_command(&shell_command(app, &id, cwd), cols, rows);
    let (created, pid) = inner.call(&place, |host| host.open(&id, &spawn))?;
    // Only a shell started now was set up as `spawn` says; one found running
    // keeps what it started with.
    if let (true, Some(pid)) = (created, pid) {
        crate::terminal_env::mark_follows(app, &id, pid);
    }
    inner.attach(&place, &state, id, cols, rows, pid)?;
    Ok(Opened { created, cols: cols.max(1), rows: rows.max(1) })
}

/// The command a pane's shell starts with. Built here, not in the host: the
/// host was started by whichever app came first, possibly an older one.
fn shell_command(app: &AppHandle, id: &str, cwd: Option<String>) -> CommandBuilder {
    let shell = default_shell();
    let mut command = CommandBuilder::new(&shell);
    if let Some(dir) = cwd.filter(|d| std::path::Path::new(d).is_dir()) {
        command.cwd(dir);
    }
    // Tell the shell what it is talking to, or curses programs assume the
    // dumbest possible terminal and render as if formatting did not exist.
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    // Launched from Finder the app has no LANG, so the shell would start in the
    // C locale: zsh then echoes typed CJK as escapes and counts its bytes as
    // columns. The user's rc files still run after and can override.
    if std::env::var_os("LANG").is_none() {
        command.env("LANG", "en_US.UTF-8");
    }
    // The app's proxy setting, same as the sidecar gets. Launched from Finder
    // the app inherits no shell env, so without this a Claude Code / Codex
    // started (or auto-resumed) here cannot reach its API behind a proxy and
    // hangs silently. The user's rc files still run after and can override.
    for (k, v) in crate::runtime::sidecar_proxy_env(app) {
        command.env(k, v);
    }
    // Which pane this is, so `osd screen add --here` run in it finds it.
    command.env("OSD_PANE", id);
    // Windows has no login files: PATH is in the registry, and this process
    // holds it as of launch. A CLI installed since then is found in the next
    // terminal, as in Windows Terminal.
    #[cfg(windows)]
    command.env("PATH", osd_core::runtime::windows_current_path());
    // The shell restores what the user exported by hand before it last ended
    // (see terminal_env.rs). On macOS it is a login shell, as Terminal.app,
    // iTerm2 and Orca start it: /etc/zprofile (path_helper), ~/.zprofile,
    // ~/.bash_profile and ~/.profile are where Homebrew and most installers put
    // PATH, and an app launched from Finder has only launchd's bare PATH to
    // hand on. Elsewhere the desktop session already ran the login files.
    crate::terminal_env::prepare(app, &shell, id, cfg!(target_os = "macos"), &mut command);
    command
}

/// A terminal's output, for the window: its screen (see `view`), then live
/// output, then `exit`.
#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TerminalEvent {
    /// The data that follows draws the terminal's screen at this size, on an
    /// empty one. Not sent for a shell on an older host, which keeps no
    /// screen: its recent output comes instead.
    Screen { cols: u16, rows: u16 },
    Data { data: String },
    /// Who controls it now, and its size.
    Control(Control),
    Exit,
}

#[tauri::command(async)]
pub fn terminal_subscribe(app: AppHandle, id: String, on_event: Channel<TerminalEvent>) {
    let (viewed, changes) = match place(&app) {
        Ok(place) => (view(&shared(&app), &place, &id), watch(&shared(&app), &place, &id)),
        Err(_) => (None, None),
    };
    if let Some(changes) = changes {
        let on_event = on_event.clone();
        std::thread::spawn(move || {
            for control in changes {
                if on_event.send(TerminalEvent::Control(control)).is_err() {
                    return;
                }
            }
        });
    }
    std::thread::spawn(move || {
        if let Some((size, rx)) = viewed {
            let first = size.map(|(cols, rows)| TerminalEvent::Screen { cols, rows });
            for event in first.into_iter().chain(rx.into_iter().flat_map(|chunk| in_pieces(&chunk))) {
                if on_event.send(event).is_err() {
                    return; // The window is gone.
                }
            }
        }
        let _ = on_event.send(TerminalEvent::Exit);
    });
}

/// Tauri sends a channel message of less JSON than this in one `eval`, in
/// order. A bigger one it parks and has the window fetch, and when that fetch
/// fails (Tauri only logs it to the console) its place in the channel's order
/// stays empty: every later message waits behind it, and the pane draws
/// nothing more until relaunch. So no event comes near it; the rest of the
/// event fits in the margin.
const IPC_EVAL_MAX: usize = 8192 - 256;

/// One chunk as events under `IPC_EVAL_MAX`, cut after a newline where one
/// is near.
fn in_pieces(data: &str) -> Vec<TerminalEvent> {
    let json_len = |c: char| match c {
        '"' | '\\' | '\u{8}' | '\u{c}' | '\n' | '\r' | '\t' => 2,
        c if (c as u32) < 0x20 => 6,
        c => c.len_utf8(),
    };
    let mut cuts = vec![0];
    let (mut size, mut after_newline) = (0, None);
    for (i, c) in data.char_indices() {
        let start = *cuts.last().unwrap();
        if size + json_len(c) > IPC_EVAL_MAX {
            let cut = after_newline.filter(|&n| n > start).unwrap_or(i);
            cuts.push(cut);
            size = data[cut..i].chars().map(json_len).sum();
            after_newline = None;
        }
        size += json_len(c);
        if c == '\n' {
            after_newline = Some(i + 1);
        }
    }
    cuts.push(data.len());
    cuts.windows(2).map(|w| TerminalEvent::Data { data: data[w[0]..w[1]].to_string() }).collect()
}

/// A view's stream of `id`: the screen the host keeps and the output after
/// it, then live output, with the screen's size. A shell on an older host
/// has no screen: its recent output instead, queries taken out (see
/// `strip_queries`). None when no host runs `id`.
fn view(state: &Shared, place: &Place, id: &str) -> Option<(Option<(u16, u16)>, Receiver<String>)> {
    let mut inner = state.lock().ok()?;
    let output = inner.attached(place, state, id).ok()??.output.clone();
    let screen = inner.call(place, |host| host.snapshot(id).transpose()).ok().flatten();
    let mut output = output.lock().ok()?;
    Some(match screen {
        Some(screen) => (Some((screen.cols, screen.rows)), output.follow_screen(&screen)),
        None => (None, output.subscribe()),
    })
}

/// What every live terminal is doing: its shell's folder and the coding agent
/// running in it (see `terminal_probe.rs`). Polled by the layout every few
/// seconds so a relaunch can reopen each terminal where it was.
///
/// The host is asked under the lock and the probing happens outside it:
/// probing reads files (and on macOS may run `lsof` once per Codex process),
/// and keystrokes must not wait behind that.
#[tauri::command(async)]
pub fn terminal_probe(app: AppHandle) -> HashMap<String, crate::terminal_probe::TerminalProbe> {
    let Ok(place) = place(&app) else { return HashMap::new() };
    let state = shared(&app);
    let listed = match state.lock() {
        // Every terminal a host runs, whether or not its pane has been shown.
        // No host, nothing to ask (and no host to start for it).
        Ok(mut inner) if inner.any_host(&place) => inner.call(&place, |host| host.list()),
        _ => return HashMap::new(),
    };
    let accounts = accounts(&app);
    listed
        .unwrap_or_default()
        .into_iter()
        .map(|t| {
            let mut probe = crate::terminal_probe::probe(t.pid, t.foreground, &accounts);
            probe.predates_accounts = t.pid.is_some_and(|pid| {
                crate::terminal_probe::is_set_up_shell(pid) && !crate::terminal_env::follows_accounts(&app, &t.id, pid)
            });
            (t.id, probe)
        })
        .collect()
}

fn accounts(app: &AppHandle) -> crate::terminal_probe::Accounts {
    use osd_core::agent_accounts::{homes, AgentKind};
    let env = crate::env_of(app);
    let data = env.data_dir();
    crate::terminal_probe::Accounts { claude: homes(data, AgentKind::Claude), codex: homes(data, AgentKind::Codex) }
}

/// Restart terminal `id` in a new shell running `command`, as Orca restarts a
/// pane onto a newly selected account: the old shell and everything in it are
/// ended, and a new one starts in the same pane, at the folder the old one was
/// in, with the environment a new terminal gets now (the selected accounts,
/// terminal_env.rs). Through the host, so a pane not on screen restarts too;
/// one on screen is then built again by the window to show the new shell.
#[tauri::command(async)]
pub fn terminal_respawn(app: AppHandle, id: String, command: String) -> Result<(), String> {
    let (state, place) = (shared(&app), place(&app)?);
    let mut inner = state.lock().map_err(|_| "terminal state poisoned")?;
    let t = inner.call(&place, |host| host.find(&id))?.ok_or("the terminal has closed")?;
    let cwd = t.pid.and_then(crate::terminal_probe::shell_cwd);
    inner.terminals.remove(&id);
    inner.call(&place, |host| host.close(&id))?;
    let spawn = Spawn::from_command(&shell_command(&app, &id, cwd), t.cols, t.rows);
    let (created, pid) = inner.call(&place, |host| host.open(&id, &spawn))?;
    if let (true, Some(pid)) = (created, pid) {
        crate::terminal_env::mark_follows(&app, &id, pid);
    }
    let typed = format!("{command}\r");
    inner.call(&place, |host| host.write(&id, &typed))
}

/// Keystrokes, paste, anything the pane types.
///
/// Off the main thread, like every command here that takes the state lock: an
/// open holds it while the host starts a shell, and a main thread waiting on
/// it freezes the whole window. Off it, commands may run out of order, so the
/// pane sends one terminal's requests one at a time (terminalTransport.ts).
#[tauri::command(async)]
pub fn terminal_write(app: AppHandle, id: String, data: String) -> Result<(), String> {
    write(&shared(&app), &place(&app)?, &id, &data)
}

/// Straight to the host that runs `id`, attached or not: it alone knows
/// whether `id` runs, and says "no such terminal" when it does not.
fn write(state: &Shared, place: &Place, id: &str, data: &str) -> Result<(), String> {
    let mut inner = state.lock().map_err(|_| "terminal state poisoned")?;
    if !inner.any_host(place) {
        return Err("no such terminal".into());
    }
    inner.call(place, |host| host.write(id, data))
}

/// The pane changed size. Without this the shell keeps wrapping to the old
/// width and every full-screen program draws into the wrong box.
/// The files copied in Finder, Explorer or a Linux file manager, as absolute
/// paths. The webview keeps them from a page's paste event, so without this
/// ⌘V of copied files reached the terminal as nothing. Empty when the
/// clipboard holds no files.
#[tauri::command]
pub fn clipboard_file_paths() -> Vec<String> {
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.get().file_list())
        .map(|paths| paths.into_iter().map(|p| p.to_string_lossy().into_owned()).collect())
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn terminal_resize(app: AppHandle, id: String, cols: u16, rows: u16) -> Result<(), String> {
    resize(&shared(&app), &place(&app)?, &id, Viewer::desktop(), false, cols, rows)
}

/// The window takes control of the terminal from a web tab, at its own size.
#[tauri::command(async)]
pub fn terminal_claim(app: AppHandle, id: String, cols: u16, rows: u16) -> Result<(), String> {
    resize(&shared(&app), &place(&app)?, &id, Viewer::desktop(), true, cols, rows)
}

/// The window no longer shows the terminal (its pane closed).
#[tauri::command(async)]
pub fn terminal_release(app: AppHandle, id: String) {
    release(&shared(&app), &id, &Viewer::desktop().id);
}

/// `who` sized its view of `id`; with `claim`, it takes control first. A
/// view following another one changes nothing.
fn resize(state: &Shared, place: &Place, id: &str, who: Viewer, claim: bool, cols: u16, rows: u16) -> Result<(), String> {
    let (cols, rows) = (cols.max(1), rows.max(1));
    let mut inner = state.lock().map_err(|_| "terminal state poisoned")?;
    let Some(terminal) = inner.attached(place, state, id)? else {
        return Ok(()); // A resize for a shell that already exited is not an error.
    };
    if claim {
        terminal.control.claim(who, cols, rows);
    } else if !terminal.control.resize(&who, cols, rows) {
        return Ok(());
    }
    terminal.size = (rows, cols);
    inner.call(place, |host| host.resize(id, cols, rows))
}

/// Nothing to let go of in a terminal this app has not attached.
fn release(state: &Shared, id: &str, who: &str) {
    let Ok(mut inner) = state.lock() else { return };
    if let Some(t) = inner.terminals.get_mut(id) {
        let (rows, cols) = t.size;
        t.control.release(who, cols, rows);
    }
}

fn watch(state: &Shared, place: &Place, id: &str) -> Option<Receiver<Control>> {
    let mut inner = state.lock().ok()?;
    let t = inner.attached(place, state, id).ok()??;
    let (rows, cols) = t.size;
    Some(t.control.watch(cols, rows))
}

/// `id`'s size as (rows, cols): as this app last set it, or as its host runs
/// it. None when no host runs it.
fn size(state: &Shared, place: &Place, id: &str) -> Option<(u16, u16)> {
    let mut inner = state.lock().ok()?;
    if let Some(t) = inner.terminals.get(id) {
        return Some(t.size);
    }
    inner.find(place, id).ok()?.map(|t| (t.rows, t.cols))
}

/// Whether a host runs `id`, attached or not.
fn running(state: &Shared, place: &Place, id: &str) -> bool {
    let Ok(mut inner) = state.lock() else { return false };
    inner.terminals.contains_key(id) || inner.find(place, id).is_ok_and(|t| t.is_some())
}

/// Kill the shell and forget it. Called when the pane closes.
#[tauri::command(async)]
pub fn terminal_close(app: AppHandle, id: String) -> Result<(), String> {
    close(&app, &id)
}

fn close(app: &AppHandle, id: &str) -> Result<(), String> {
    let (state, place) = (shared(app), place(app)?);
    let mut inner = state.lock().map_err(|_| "terminal state poisoned")?;
    inner.terminals.remove(id);
    let result = inner.call(&place, |host| host.close(id));
    crate::terminal_env::forget(app, id);
    result
}

/// End the shells whose panes are gone: the window's own (web clients' ids
/// start with `w`, see terminalTransport.ts) that no restored pane names.
/// Called once at startup with the restored layout. A pane closed while the
/// host kept running otherwise leaves its shell, and whatever agent is in it,
/// running where no pane shows it — and leaf ids are reused, so the next new
/// pane of that id would attach to it.
pub fn prune(app: &AppHandle, open: &[String]) {
    // Screens the window saved before the host kept them (0.7.3 and earlier).
    if let Ok(dir) = data_dir(app) {
        let _ = std::fs::remove_dir_all(dir.join("terminal-screens"));
    }
    let Ok(place) = place(app) else { return };
    let state = shared(app);
    let Ok(mut inner) = state.lock() else { return };
    // Only when some host already runs: there is nothing to prune in a new one.
    if !inner.any_host(&place) {
        return;
    }
    let open: HashSet<&str> = open.iter().map(String::as_str).collect();
    let Ok(running) = inner.call(&place, |host| host.list()) else { return };
    for t in running {
        if !t.id.starts_with('w') && !open.contains(t.id.as_str()) && !inner.terminals.contains_key(&t.id) {
            let _ = inner.call(&place, |host| host.close(&t.id));
        }
    }
}

/// The desktop's shells, offered to the remote-access gateway. Which of them a
/// web client may touch, and whether it may at all, is the gateway's call.
pub struct GatewayTerminals(pub AppHandle);

impl osd_core::gateway::Terminals for GatewayTerminals {
    fn open(&self, id: &str, cwd: Option<String>, cols: u16, rows: u16) -> Result<bool, String> {
        open(&self.0, id.to_string(), cwd, cols, rows).map(|o| o.created)
    }
    fn write(&self, id: &str, data: &str) -> Result<(), String> {
        write(&shared(&self.0), &place(&self.0)?, id, data)
    }
    fn resize(&self, id: &str, who: &Viewer, cols: u16, rows: u16) -> Result<(), String> {
        resize(&shared(&self.0), &place(&self.0)?, id, who.clone(), false, cols, rows)
    }
    fn claim(&self, id: &str, who: Viewer, cols: u16, rows: u16) -> Result<(), String> {
        resize(&shared(&self.0), &place(&self.0)?, id, who, true, cols, rows)
    }
    fn release(&self, id: &str, who: &str) {
        release(&shared(&self.0), id, who)
    }
    fn watch(&self, id: &str) -> Option<Receiver<Control>> {
        watch(&shared(&self.0), &place(&self.0).ok()?, id)
    }
    fn close(&self, id: &str) -> Result<(), String> {
        close(&self.0, id)
    }
    fn subscribe(&self, id: &str) -> Option<Receiver<String>> {
        view(&shared(&self.0), &place(&self.0).ok()?, id).map(|(_, rx)| rx)
    }
    fn size(&self, id: &str) -> Option<(u16, u16)> {
        size(&shared(&self.0), &place(&self.0).ok()?, id)
    }
    fn running(&self, id: &str) -> bool {
        place(&self.0).is_ok_and(|place| running(&shared(&self.0), &place, id))
    }
}

#[cfg(test)]
mod tests {

    use super::*;

    #[test]
    fn falls_back_to_a_real_shell_when_the_environment_names_none() {
        // Never empty: an empty command would fail to spawn with no explanation.
        assert!(!default_shell().is_empty());
    }

    #[test]
    fn the_window_hears_its_screen_then_data_then_exit() {
        let screen = TerminalEvent::Screen { cols: 80, rows: 24 };
        assert_eq!(serde_json::to_value(screen).unwrap(), serde_json::json!({ "kind": "screen", "cols": 80, "rows": 24 }));
        let data = TerminalEvent::Data { data: "$ ".into() };
        assert_eq!(serde_json::to_value(data).unwrap(), serde_json::json!({ "kind": "data", "data": "$ " }));
        let exit = serde_json::to_value(TerminalEvent::Exit).unwrap();
        assert_eq!(exit, serde_json::json!({ "kind": "exit" }));
    }

    /// What `osd term read` and `osd term send` reach, through the gateway:
    /// a new app (a restart) that has shown none of the terminals the last one
    /// opened, on this build's host and on an older build's. 2026-12-30: 33
    /// minutes of `osd term send` to a terminal on a Screen not opened since a
    /// restart, each answered "no such terminal".
    #[cfg(unix)]
    #[test]
    fn a_terminal_its_host_runs_is_reached_before_its_pane_is_shown() {
        let root = std::env::temp_dir().join(format!("osd-unshown-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("data");
        std::fs::create_dir_all(&dir).unwrap();
        // This build's host is named by the test binary; an older build's by
        // a file of another size.
        let osd = std::env::current_exe().unwrap();
        let older = root.join("osd-older");
        std::fs::write(&older, b"an older build").unwrap();
        let sh = Spawn::from_command(&CommandBuilder::new("/bin/sh"), 80, 24);

        // Before an update, the older build opened a terminal; after it, this
        // build's app opened another, and went away. (In that order: a host
        // with no terminals is told to leave by the other build's client.)
        termd::serve_in_process(&dir, &older).unwrap();
        Hosts::ensure(&dir, &older).unwrap().open("p-old", &sh).unwrap();
        termd::serve_in_process(&dir, &osd).unwrap();
        let mut last = Hosts::ensure(&dir, &osd).unwrap();
        last.open("p1077", &sh).unwrap();
        last.write("p1077", "echo before-$((40+2))\n").unwrap();
        drop(last);

        // The new one: no host reached yet, nothing attached.
        let state = TerminalState::default();
        let place = Place { dir: dir.clone(), osd: osd.clone() };
        assert!(state.0.lock().unwrap().host.is_none());
        let read_until = |rx: Receiver<String>, want: &str| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            let mut seen = String::new();
            while !seen.contains(want) {
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                seen += &rx.recv_timeout(left).unwrap_or_else(|_| panic!("never saw {want:?} in {seen:?}"));
            }
            seen
        };

        // `osd term send`: typed straight into each, where it runs.
        assert!(running(&state.0, &place, "p1077") && running(&state.0, &place, "p-old"));
        write(&state.0, &place, "p1077", "echo after-$((6*7))\n").unwrap();
        write(&state.0, &place, "p-old", "echo old-$((6*7))\n").unwrap();
        // `osd term read`: its screen, what came before it included, and its size.
        let (_, rx) = view(&state.0, &place, "p1077").expect("attached on demand");
        let seen = read_until(rx, "after-42");
        assert!(seen.contains("before-42"), "{seen:?}");
        assert_eq!(size(&state.0, &place, "p1077"), Some((24, 80)));
        let (_, rx) = view(&state.0, &place, "p-old").expect("on the older host");
        read_until(rx, "old-42");
        // A web view resizing it before the window has shown it.
        resize(&state.0, &place, "p-old", Viewer::unnamed(), false, 100, 30).unwrap();
        assert_eq!(size(&state.0, &place, "p-old"), Some((30, 100)));

        // Running nowhere: the host says so, and nothing is attached for it.
        assert_eq!(write(&state.0, &place, "p9", "x"), Err("no such terminal".to_string()));
        assert!(view(&state.0, &place, "p9").is_none());
        assert!(!running(&state.0, &place, "p9"));
        assert_eq!(size(&state.0, &place, "p9"), None);
        assert!(!state.0.lock().unwrap().terminals.contains_key("p9"));

        // No host at all: none is started to say so.
        let nowhere = Place { dir: root.join("empty"), osd };
        let fresh = TerminalState::default();
        assert_eq!(write(&fresh.0, &nowhere, "p1", "x"), Err("no such terminal".to_string()));
        assert!(!running(&fresh.0, &nowhere, "p1"));
        assert!(fresh.0.lock().unwrap().host.is_none() && !termd::any_host(&nowhere.dir));

        let mut hosts = Hosts::ensure(&dir, &place.osd).unwrap();
        hosts.close("p1077").unwrap();
        hosts.close("p-old").unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn no_event_is_big_enough_for_tauri_to_send_it_by_fetch() {
        let line = format!("\x1b[38;2;1;2;3m{}\x1b[39m\r\n", "中".repeat(40));
        let big = line.repeat(400);
        let events = in_pieces(&big);
        let mut text = String::new();
        for (i, event) in events.iter().enumerate() {
            assert!(serde_json::to_string(event).unwrap().len() < 8192, "event {i} too big");
            let TerminalEvent::Data { data } = event else { panic!() };
            // Cut after a newline where there is one.
            assert!(data.ends_with('\n'));
            text += data;
        }
        assert!(events.len() > 4);
        assert_eq!(text, big);
        // No newline to cut after: cut anywhere, still whole characters.
        let pieces = in_pieces(&"\x1b".repeat(5000));
        assert!(pieces.len() > 1);
        for p in &pieces {
            assert!(serde_json::to_string(p).unwrap().len() < 8192);
        }
    }
}
