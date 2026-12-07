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
// the output stream the window and web clients read.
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

use osd_core::termd::{self, Control, Controller, Hosts, Output, Spawn, Viewer};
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
pub struct TerminalState(Mutex<Inner>);

impl Inner {
    /// A request to the host, starting the host if none runs. A connection the
    /// host dropped (it restarted) is dialled again, once.
    fn call<T>(&mut self, app: &AppHandle, f: impl Fn(&mut Hosts) -> Result<T, String>) -> Result<T, String> {
        for _ in 0..2 {
            let host = match &mut self.host {
                Some(host) => host,
                None => self.host.insert(Hosts::ensure(&data_dir(app)?, &bundled_osd()?)?),
            };
            let result = f(host);
            if !host.is_broken() {
                return result;
            }
            self.host = None;
        }
        Err("the terminal host is not answering".into())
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

/// Each attached shell's process id, keyed by the pane that owns it: the status
/// bar says WHICH terminal is using the memory.
pub fn pids(state: &TerminalState) -> HashMap<String, u32> {
    let Ok(inner) = state.0.lock() else { return HashMap::new() };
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
    let state = app.state::<TerminalState>();
    let mut inner = state.0.lock().map_err(|_| "terminal state poisoned")?;
    if let Some(t) = inner.terminals.get(&id) {
        let (rows, cols) = t.size;
        return Ok(Opened { created: false, cols, rows });
    }

    // A running shell keeps its size: opening it at the pane's would make its
    // program repaint before the pane has drawn what came before.
    let running = inner.call(app, |host| host.list())?.into_iter().find(|t| t.id == id);
    let (cols, rows) = running.map_or((cols, rows), |t| (t.cols, t.rows));
    let spawn = Spawn::from_command(&shell_command(app, &id, cwd), cols, rows);
    let (created, pid) = inner.call(app, |host| host.open(&id, &spawn))?;
    // Only a shell started now was set up as `spawn` says; one found running
    // keeps what it started with.
    if let (true, Some(pid)) = (created, pid) {
        crate::terminal_env::mark_follows(app, &id, pid);
    }
    // This copy of the output is for the views (see `view`), from where the
    // host's screen is; an older host keeps no screen, and its recent output
    // is all there is.
    let screen = inner.call(app, |host| host.snapshot(&id).transpose())?;
    let host = inner.host.as_ref().ok_or("terminal host gone")?.client_for(&id);
    let (output, stream): (Output, Box<dyn Iterator<Item = String> + Send>) = match screen {
        Some(screen) => {
            let (recent, from, stream) = host.attach_from(&id, screen.end)?;
            let mut output = Output::starting_at(from);
            output.push(&recent);
            (output, Box::new(stream))
        }
        None if host.welcome.offsets => {
            let (recent, from, stream) = host.attach_from(&id, 0)?;
            let mut output = Output::starting_at(from);
            output.push(&recent);
            (output, Box::new(stream))
        }
        None => {
            let (recent, stream) = host.attach_recent(&id)?;
            let mut output = Output::default();
            output.push(&recent);
            (output, Box::new(stream.into_iter()))
        }
    };

    let output = Arc::new(Mutex::new(output));
    let reader_output = output.clone();
    let reader_app = app.clone();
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
        if let Some(state) = reader_app.try_state::<TerminalState>() {
            if let Ok(mut inner) = state.0.lock() {
                if inner.terminals.get(&reader_id).is_some_and(|t| Arc::ptr_eq(&t.output, &reader_output)) {
                    inner.terminals.remove(&reader_id);
                }
            }
        }
    });

    let size = (rows.max(1), cols.max(1));
    inner.terminals.insert(id, Attached { output, pid, size, control: Controller::default() });
    Ok(Opened { created, cols: size.1, rows: size.0 })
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
    // The shell restores what the user exported by hand before it last ended
    // (see terminal_env.rs).
    crate::terminal_env::prepare(app, &shell, id, &mut command);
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
    let viewed = view(&app, &id);
    if let Some(changes) = watch(&app, &id) {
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
/// `strip_queries`).
fn view(app: &AppHandle, id: &str) -> Option<(Option<(u16, u16)>, Receiver<String>)> {
    let state = app.state::<TerminalState>();
    let mut inner = state.0.lock().ok()?;
    let output = inner.terminals.get(id)?.output.clone();
    let screen = inner.call(app, |host| host.snapshot(id).transpose()).ok().flatten();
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
    let state = app.state::<TerminalState>();
    let listed = match state.0.lock() {
        // Nothing attached, nothing to ask (and no host to start for it).
        Ok(mut inner) if !inner.terminals.is_empty() => inner.call(&app, |host| host.list()),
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

/// Bring the zsh or bash in terminal `id`, from before terminals followed the
/// accounts chosen in Settings, up to date in place: what loads the accounts
/// is typed at its prompt (terminal_env.rs). Only at the prompt: typed into a
/// program running there, it would be that program's input.
#[tauri::command(async)]
pub fn terminal_bring_up_to_date(app: AppHandle, id: String) -> Result<(), String> {
    let state = app.state::<TerminalState>();
    let mut inner = state.0.lock().map_err(|_| "terminal state poisoned")?;
    let t = inner.call(&app, |host| host.list())?.into_iter().find(|t| t.id == id).ok_or("the terminal has closed")?;
    let shell = t.pid.filter(|pid| crate::terminal_probe::is_set_up_shell(*pid)).ok_or("not a zsh or bash")?;
    if t.foreground.is_some_and(|fg| fg != shell) {
        return Err("busy".into());
    }
    let typed = crate::terminal_env::bring_up_to_date(&app)?;
    inner.call(&app, |host| host.write(&id, &typed))?;
    crate::terminal_env::mark_follows(&app, &id, shell);
    Ok(())
}

/// Restart the agent running `session_id` in terminal `id` with `command`
/// (its resume command, as another account): the account switch. The whole
/// job in front is stopped (the agent and the tools it started), as Ctrl-C
/// would take it; once the agent has exited, the command is typed at the
/// shell's prompt. Through the host, so a terminal whose pane is not on
/// screen is restarted too. Nothing happens when another program, or another
/// session, is in front by now.
#[tauri::command(async)]
pub fn terminal_restart_agent(app: AppHandle, id: String, session_id: String, command: String) -> Result<(), String> {
    let state = app.state::<TerminalState>();
    let listed = state.0.lock().map_err(|_| "terminal state poisoned")?.call(&app, |host| host.list())?;
    let t = listed.into_iter().find(|t| t.id == id).ok_or("the terminal has closed")?;
    let (agent, pid) = crate::terminal_probe::agent_in(t.pid, t.foreground, &accounts(&app))
        .ok_or("the agent is no longer running there")?;
    if agent.session_id != session_id {
        return Err("another session is running there now".into());
    }
    stop_job(t.foreground.ok_or("no foreground job")?, pid)?;
    let typed = format!("{command}\r");
    let mut inner = state.0.lock().map_err(|_| "terminal state poisoned")?;
    inner.call(&app, |host| host.write(&id, &typed))
}

#[cfg(unix)]
fn stop_job(group: u32, pid: u32) -> Result<(), String> {
    use std::time::{Duration, Instant};
    let alive = || unsafe { libc::kill(pid as libc::pid_t, 0) } == 0;
    let gone_within = |wait: Duration| {
        let deadline = Instant::now() + wait;
        while alive() {
            if Instant::now() > deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        true
    };
    // SIGTERM lets the agent write what it has; one that hangs is killed.
    unsafe { libc::killpg(group as libc::pid_t, libc::SIGTERM) };
    if gone_within(Duration::from_secs(5)) {
        return Ok(());
    }
    unsafe { libc::killpg(group as libc::pid_t, libc::SIGKILL) };
    if gone_within(Duration::from_secs(2)) {
        Ok(())
    } else {
        Err("the agent did not exit".into())
    }
}

#[cfg(not(unix))]
fn stop_job(_group: u32, _pid: u32) -> Result<(), String> {
    Err("not supported on this platform".into())
}

/// Keystrokes, paste, anything the pane types.
///
/// Off the main thread, like every command here that takes the state lock: an
/// open holds it while the host starts a shell, and a main thread waiting on
/// it freezes the whole window. Off it, commands may run out of order, so the
/// pane sends one terminal's requests one at a time (terminalTransport.ts).
#[tauri::command(async)]
pub fn terminal_write(app: AppHandle, id: String, data: String) -> Result<(), String> {
    write(&app, &id, &data)
}

fn write(app: &AppHandle, id: &str, data: &str) -> Result<(), String> {
    let state = app.state::<TerminalState>();
    let mut inner = state.0.lock().map_err(|_| "terminal state poisoned")?;
    if !inner.terminals.contains_key(id) {
        return Err("no such terminal".into());
    }
    inner.call(app, |host| host.write(id, data))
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
    resize(&app, &id, Viewer::desktop(), false, cols, rows)
}

/// The window takes control of the terminal from a web tab, at its own size.
#[tauri::command(async)]
pub fn terminal_claim(app: AppHandle, id: String, cols: u16, rows: u16) -> Result<(), String> {
    resize(&app, &id, Viewer::desktop(), true, cols, rows)
}

/// The window no longer shows the terminal (its pane closed).
#[tauri::command(async)]
pub fn terminal_release(app: AppHandle, id: String) {
    release(&app, &id, &Viewer::desktop().id);
}

/// `who` sized its view of `id`; with `claim`, it takes control first. A
/// view following another one changes nothing.
fn resize(app: &AppHandle, id: &str, who: Viewer, claim: bool, cols: u16, rows: u16) -> Result<(), String> {
    let (cols, rows) = (cols.max(1), rows.max(1));
    let state = app.state::<TerminalState>();
    let mut inner = state.0.lock().map_err(|_| "terminal state poisoned")?;
    let Some(terminal) = inner.terminals.get_mut(id) else {
        return Ok(()); // A resize for a shell that already exited is not an error.
    };
    if claim {
        terminal.control.claim(who, cols, rows);
    } else if !terminal.control.resize(&who, cols, rows) {
        return Ok(());
    }
    terminal.size = (rows, cols);
    inner.call(app, |host| host.resize(id, cols, rows))
}

fn release(app: &AppHandle, id: &str, who: &str) {
    let state = app.state::<TerminalState>();
    let Ok(mut inner) = state.0.lock() else { return };
    if let Some(t) = inner.terminals.get_mut(id) {
        let (rows, cols) = t.size;
        t.control.release(who, cols, rows);
    }
}

fn watch(app: &AppHandle, id: &str) -> Option<Receiver<Control>> {
    let state = app.state::<TerminalState>();
    let mut inner = state.0.lock().ok()?;
    let t = inner.terminals.get_mut(id)?;
    let (rows, cols) = t.size;
    Some(t.control.watch(cols, rows))
}

/// Kill the shell and forget it. Called when the pane closes.
#[tauri::command(async)]
pub fn terminal_close(app: AppHandle, id: String) -> Result<(), String> {
    close(&app, &id)
}

fn close(app: &AppHandle, id: &str) -> Result<(), String> {
    let state = app.state::<TerminalState>();
    let mut inner = state.0.lock().map_err(|_| "terminal state poisoned")?;
    inner.terminals.remove(id);
    let result = inner.call(app, |host| host.close(id));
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
    let state = app.state::<TerminalState>();
    let Ok(mut inner) = state.0.lock() else { return };
    // Only when some host already runs: there is nothing to prune in a new one.
    if inner.host.is_none() {
        let Ok(dir) = data_dir(app) else { return };
        if !termd::any_host(&dir) {
            return;
        }
    }
    let open: HashSet<&str> = open.iter().map(String::as_str).collect();
    let Ok(running) = inner.call(app, |host| host.list()) else { return };
    for t in running {
        if !t.id.starts_with('w') && !open.contains(t.id.as_str()) && !inner.terminals.contains_key(&t.id) {
            let _ = inner.call(app, |host| host.close(&t.id));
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
        write(&self.0, id, data)
    }
    fn resize(&self, id: &str, who: &Viewer, cols: u16, rows: u16) -> Result<(), String> {
        resize(&self.0, id, who.clone(), false, cols, rows)
    }
    fn claim(&self, id: &str, who: Viewer, cols: u16, rows: u16) -> Result<(), String> {
        resize(&self.0, id, who, true, cols, rows)
    }
    fn release(&self, id: &str, who: &str) {
        release(&self.0, id, who)
    }
    fn watch(&self, id: &str) -> Option<Receiver<Control>> {
        watch(&self.0, id)
    }
    fn close(&self, id: &str) -> Result<(), String> {
        close(&self.0, id)
    }
    fn subscribe(&self, id: &str) -> Option<Receiver<String>> {
        view(&self.0, id).map(|(_, rx)| rx)
    }
    fn size(&self, id: &str) -> Option<(u16, u16)> {
        let state = self.0.state::<TerminalState>();
        let inner = state.0.lock().ok()?;
        Some(inner.terminals.get(id)?.size)
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn stopping_a_job_ends_it_and_what_it_started() {
        use std::os::unix::process::CommandExt;
        // A job in its own group, as a terminal's foreground job is: a shell
        // standing in for the agent, and a tool it started.
        let mut job = std::process::Command::new("sh")
            .args(["-c", "sleep 30 & wait"])
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = job.id();
        // Reaped as it exits, as the terminal's shell reaps its job.
        let reaper = std::thread::spawn(move || job.wait());
        std::thread::sleep(std::time::Duration::from_millis(200));
        super::stop_job(pid, pid).unwrap();
        reaper.join().unwrap().unwrap();
        // The group is gone: nothing left to signal.
        assert_eq!(unsafe { libc::killpg(pid as libc::pid_t, 0) }, -1);
    }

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
