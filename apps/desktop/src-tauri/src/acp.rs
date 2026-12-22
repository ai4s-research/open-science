// Supervising ACP agent children (#14, client direction).
//
// `AcpRuntime` (packages/sdk) speaks the Agent Client Protocol over an injected
// LINE transport and deliberately never spawns anything: the webview has no
// `child_process`, and the gateway web client — a phone — has no local process
// at all. So the child lives here, beside the OpenCode sidecar, and its stdio
// is relayed to the frontend as Tauri events — and, for a child the gateway
// started for a web client, through that client's mux stream too (`GatewayAcp`
// below): the process stays on this host either way, only the screen moves.
//
// Safety (AGENTS.md): starting an agent IS command execution, so nothing here
// ever starts one on its own. A child appears only when the user has configured
// that command in Settings and asked for it, it runs in the active workspace
// folder and nowhere else, and every child is killed when the app exits — an
// agent process outliving the window would keep model access the user thinks
// they closed.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::Mutex;

use osd_core::gateway::AcpFeed;
use tauri::{AppHandle, Emitter, Manager};

/// One line of agent stdout, relayed to the frontend. The payload carries the
/// agent id because several agents can be configured and running at once.
const LINE_EVENT: &str = "acp:line";
/// The child ended — the frontend fails every pending request rather than
/// waiting forever on an answer that can never come.
const EXIT_EVENT: &str = "acp:exit";

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpLine {
    pub agent_id: String,
    pub line: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpExit {
    pub agent_id: String,
    /// Why it ended, in the child's own words when it left any — an auth
    /// failure or "command not found" is the whole diagnostic value.
    pub reason: String,
}

/// The account an agent runs as: which agent's accounts, and which one.
#[derive(serde::Deserialize)]
pub struct AccountRef {
    pub kind: String,
    pub id: String,
}

struct Agent {
    child: Child,
    stdin: ChildStdin,
    logged_stdin: bool,
    /// The `sessions/<pid>.json` record this start left in its account's
    /// folder, removed when the child goes (see `start_blocking`).
    session_marker: Option<std::path::PathBuf>,
    /// The account this child runs as, so a remove can refuse while it lives
    /// (`agent_accounts::remove_checked`).
    account: Option<AccountRef>,
}

/// A gateway-started child's line feed (#14, web client). The desktop window's
/// own children have none: their lines go out as Tauri events alone. The
/// gateway's go out BOTH ways — the events carry the window's debugging view,
/// the relay carries the conversation — and the relay buffers everything until
/// the web client attaches, so the ACP handshake survives the gap between
/// `POST /v1/acp` and the mux follow.
enum Relay {
    /// No reader yet: hold every line (and the exit, if it beats the reader —
    /// the `Instant` is when it did, so an exit nobody ever comes for is not
    /// held forever).
    Buffering(Vec<AcpFeed>, usize, Option<std::time::Instant>),
    /// One reader, ever: a JSON-RPC peer owns its request ids.
    Attached(Sender<AcpFeed>),
}

/// The relay buffer cap. The handshake it exists to hold is a few KB; a child
/// that writes 256 KB with nobody attached is talking to a client that will
/// never hear it, and killing it is more honest than silently dropping lines
/// a JSON-RPC peer cannot miss.
const RELAY_BUFFER_MAX: usize = 256 * 1024;

/// How long an exited, never-attached child's feed waits for its reader. Past
/// this the client is not coming back, and the buffer — which holds a cap slot
/// and up to `RELAY_BUFFER_MAX` — is let go.
const RELAY_LINGER: std::time::Duration = std::time::Duration::from_secs(60);

#[derive(Default)]
pub struct AcpState {
    agents: Mutex<HashMap<String, Agent>>,
    relays: Mutex<HashMap<String, Relay>>,
    /// Gateway-relayed agent-account sign-ins' feeds, by their gateway-minted
    /// id: the same buffer-until-one-attach as `relays`, for the lines
    /// `agent_accounts::begin_login` produces instead of a child's stdout.
    login_relays: Mutex<HashMap<String, Relay>>,
}

impl AcpState {
    /// Wait until a registered child exits and remove exactly that entry.
    ///
    /// Returning `None` means another path stopped and removed the child.
    fn wait_for_exit(&self, agent_id: &str) -> Option<String> {
        loop {
            {
                let mut agents = self.agents.lock().unwrap();
                let status = match agents.get_mut(agent_id) {
                    None => return None,
                    Some(agent) => match agent.child.try_wait() {
                        Ok(Some(status)) => Some(match status.code() {
                            Some(code) => format!("code {code}"),
                            None => "a signal".to_string(),
                        }),
                        Ok(None) => None,
                        Err(_) => Some("an unknown status".to_string()),
                    },
                };
                if let Some(how) = status {
                    let removed = agents.remove(agent_id);
                    if let Some(marker) = removed.and_then(|a| a.session_marker) {
                        let _ = std::fs::remove_file(marker);
                    }
                    return Some(how);
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
    }
}

/// Feed one stdout line to the agent's relay, if it has one. False means the
/// unattached buffer overflowed: the relay is gone and the caller should stop
/// the child, because a JSON-RPC peer cannot survive missing lines.
fn relay_line(relays: &Mutex<HashMap<String, Relay>>, agent_id: &str, line: &str) -> bool {
    let mut relays = relays.lock().unwrap();
    match relays.get_mut(agent_id) {
        None => true,
        Some(Relay::Buffering(held, bytes, _)) => {
            *bytes += line.len();
            if *bytes > RELAY_BUFFER_MAX {
                relays.remove(agent_id);
                return false;
            }
            held.push(AcpFeed::Line(line.to_string()));
            true
        }
        Some(Relay::Attached(tx)) => {
            if tx.send(AcpFeed::Line(line.to_string())).is_err() {
                relays.remove(agent_id);
            }
            true
        }
    }
}

/// Feed the child's end to its relay. An attached reader gets it at once; an
/// unattached buffer keeps it, so a client that attaches late still learns how
/// the child ended. `acp_stop` never comes here — a stop on purpose closes the
/// relay silently, which the reader sees as its channel ending without an exit.
fn relay_exit(relays: &Mutex<HashMap<String, Relay>>, agent_id: &str, reason: String) {
    let mut relays = relays.lock().unwrap();
    match relays.get_mut(agent_id) {
        None => {}
        Some(Relay::Buffering(held, _, exited)) => {
            held.push(AcpFeed::Exit(reason));
            *exited = Some(std::time::Instant::now());
        }
        Some(Relay::Attached(tx)) => {
            let _ = tx.send(AcpFeed::Exit(reason));
            relays.remove(agent_id);
        }
    }
}

/// Hand a relay's feed to its one reader ever: the buffered lines first, then
/// live. An Attached relay answers None, not a second feed; a feed whose end
/// was already buffered is drained whole and let go.
fn relay_attach(relays: &Mutex<HashMap<String, Relay>>, id: &str) -> Option<Receiver<AcpFeed>> {
    let mut relays = relays.lock().unwrap();
    let Relay::Buffering(held, _, _) = relays.get_mut(id)? else {
        return None;
    };
    let (tx, rx) = std::sync::mpsc::channel();
    let mut ended = false;
    for feed in held.drain(..) {
        ended = ended || matches!(feed, AcpFeed::Exit(_));
        let _ = tx.send(feed);
    }
    if ended {
        relays.remove(id);
    } else {
        relays.insert(id.to_string(), Relay::Attached(tx));
    }
    Some(rx)
}

fn exit_reason(command: &str, how: &str, detail: &str) -> String {
    if detail.is_empty() {
        format!("{command} exited ({how})")
    } else {
        let tail: String = detail
            .chars()
            .rev()
            .take(500)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        format!("{command} exited ({how}): {tail}")
    }
}

/// Split whatever whole lines `buffer` now holds, leaving any trailing partial
/// line behind.
///
/// A read boundary lands mid-message routinely, and handing half a JSON object
/// to the peer would drop the message it belongs to — the frontend's transport
/// contract is whole lines.
pub(crate) fn take_lines(buffer: &mut String) -> Vec<String> {
    let mut out = Vec::new();
    while let Some(at) = buffer.find('\n') {
        let line: String = buffer.drain(..=at).collect();
        out.push(line.trim_end_matches(['\n', '\r']).to_string());
    }
    out
}

/// Start `command args…` as an ACP agent in the active workspace folder.
///
/// Idempotent per `agent_id`: a second call while one is running is a no-op, so
/// a double click cannot leave an orphan child holding a model session.
///
/// Async because starting as an account first asks the agent who is signed in
/// (about a second): a sync command would hold the main thread meanwhile.
#[tauri::command]
pub async fn acp_start(
    app: AppHandle,
    agent_id: String,
    command: String,
    args: Vec<String>,
    account: Option<AccountRef>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let key_agent = agent_id.clone();
        start_blocking(app, agent_id, key_agent, command, args, account)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn start_blocking(
    app: AppHandle,
    agent_id: String,
    // The configured agent the child runs as, for the API-key handoff lookup.
    // The desktop keys children by it, so there both ids are one; a gateway
    // child's own id is minted (`wa…`) and would never match a handoff.
    key_agent: String,
    command: String,
    args: Vec<String>,
    account: Option<AccountRef>,
) -> Result<(), String> {
    if command.trim().is_empty() {
        return Err("an ACP agent needs a command to run".into());
    }
    {
        let state = app.state::<AcpState>();
        let mut agents = state.agents.lock().unwrap();
        if let Some(existing) = agents.get_mut(&agent_id) {
            // Still alive? Then this call has nothing to do. A child that has
            // exited is cleared so the next start really starts one.
            match existing.child.try_wait() {
                Ok(None) => return Ok(()),
                _ => {
                    let removed = agents.remove(&agent_id);
                    if let Some(marker) = removed.and_then(|a| a.session_marker) {
                        let _ = std::fs::remove_file(marker);
                    }
                }
            }
        }
    }
    let cwd = crate::runtime::workspace_dir(&app)?;
    // Run as the conversation's account, checked before anything starts.
    let account_env = match &account {
        Some(a) => Some(crate::agent_accounts::launch_env(
            &app,
            osd_core::agent_accounts::AgentKind::parse(&a.kind)?,
            &a.id,
        )?),
        None => None,
    };
    // GUI-launched apps get a minimal PATH; an ACP agent is usually a node or
    // cargo binary the user installed, so give it the real one. Resolved once
    // and used for both the lookup and the child, so "found" and "started"
    // cannot disagree about which PATH they meant.
    let path_env = crate::runtime::enriched_path();
    // Resolve the name the way this machine's shell would BEFORE spawning.
    // `std::process::Command` does not expand PATHEXT on Windows, so `npx` —
    // which npm installs as `npx.cmd` — would be found by the picker (which
    // does expand it) and then fail to start (#172).
    let program = osd_core::which::resolve_program(&command, Some(&path_env));
    // quiet_command: an ACP agent is a console-subsystem binary, and a console
    // window opening beside the app for it is noise the user never asked for.
    let mut command_line = crate::runtime::quiet_command(&program);
    command_line
        .args(&args)
        .current_dir(&cwd)
        .env("PATH", &path_env);
    // The app's proxy setting, the same a terminal gets: Claude Code or Codex
    // run here must reach their API the way they do in the app's terminal.
    for (k, v) in crate::runtime::sidecar_proxy_env(&app) {
        command_line.env(k, v);
    }
    if let Some((set, unset)) = account_env {
        for (k, v) in set {
            command_line.env(k, v);
        }
        for k in unset {
            command_line.env_remove(k);
        }
    } else if let Some((var, key)) =
        osd_core::agent_keys::launch_key(&crate::env_of(&app), &key_agent, &cwd)
    {
        // The API key the user already gave OpenCode, for an agent with none.
        command_line.env(var, key);
    }
    let mut child = command_line
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => format!(
                "{command} is not installed, or not on your shell's PATH. Install it, or give its full path in Settings → Agents."
            ),
            _ => format!("could not start {command}: {e}"),
        })?;

    let stdout = child.stdout.take().ok_or("the agent has no stdout")?;
    let stderr = child.stderr.take().ok_or("the agent has no stderr")?;
    let stdin = child.stdin.take().ok_or("the agent has no stdin")?;
    let pid = child.id();

    // Reader: relay whole lines. stdout is the protocol; nothing is interpreted
    // here, which is the point — the wire format belongs to the SDK.
    {
        let app = app.clone();
        let id = agent_id.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut buffer = String::new();
            let mut saw_output = false;
            loop {
                let mut chunk = Vec::new();
                match reader.read_until(b'\n', &mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        buffer.push_str(&String::from_utf8_lossy(&chunk));
                        for line in take_lines(&mut buffer) {
                            if line.is_empty() {
                                continue;
                            }
                            if !saw_output {
                                crate::debug_log::append(
                                    &app,
                                    &format!(
                                        "[acp] first stdout line pid={pid} bytes={}",
                                        line.len()
                                    ),
                                );
                                saw_output = true;
                            }
                            if !relay_line(&app.state::<AcpState>().relays, &id, &line) {
                                // The unattached relay overflowed: no client
                                // will ever hear these lines, so end the child
                                // rather than let it run against a void.
                                crate::debug_log::append(&app, &format!("[acp] relay overflowed pid={pid}"));
                                let _ = acp_stop(app.clone(), id.clone());
                                break;
                            }
                            let _ = app.emit(
                                LINE_EVENT,
                                AcpLine {
                                    agent_id: id.clone(),
                                    line,
                                },
                            );
                        }
                    }
                }
            }
        });
    }
    // stderr is NOT protocol — agents log to it freely — so it is kept only as
    // the reason the child ended, which is where it is actually diagnostic.
    let last_error = std::sync::Arc::new(Mutex::new(String::new()));
    {
        let sink = last_error.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut held = sink.lock().unwrap();
                held.push_str(&line);
                held.push('\n');
                // Keep the tail only: a chatty agent must not grow this forever.
                if held.len() > 2000 {
                    let cut = held.len() - 1000;
                    let at = (cut..=held.len())
                        .find(|i| held.is_char_boundary(*i))
                        .unwrap_or(held.len());
                    *held = held.split_off(at);
                }
            }
        });
    }
    // The usage poller renews an added Claude account's login only while no
    // Claude runs as it, reading the `sessions/<pid>.json` records the
    // interactive CLI keeps (`plan_usage.rs::claude_running_in`). The ACP
    // adapter runs the SDK, which keeps none — invisible, this child and the
    // poller would race for the one rotating refresh token, and the loser's
    // next refresh is refused. So the host keeps the record for it.
    let session_marker = account
        .as_ref()
        .filter(|a| a.kind == "claude")
        .and_then(|a| {
            let data = crate::env_of(&app).data_dir().to_path_buf();
            osd_core::agent_accounts::home_dir(&data, osd_core::agent_accounts::AgentKind::Claude, &a.id).ok()
        })
        .map(|home| home.join("sessions").join(format!("{pid}.json")));
    if let Some(marker) = &session_marker {
        let written = marker
            .parent()
            .map(std::fs::create_dir_all)
            .unwrap_or(Ok(()))
            .and_then(|()| std::fs::write(marker, "{}"));
        if let Err(e) = written {
            // Not fatal: the agent runs; only the poller's deference is lost.
            crate::debug_log::append(&app, &format!("[acp] session record not written: {e}"));
        }
    }
    // Publish the child before its waiter starts. A process can exit immediately;
    // starting the waiter first would let it observe a missing map entry and leave
    // the frontend waiting for a response that can never arrive.
    app.state::<AcpState>().agents.lock().unwrap().insert(
        agent_id.clone(),
        Agent {
            child,
            stdin,
            logged_stdin: false,
            session_marker,
            account,
        },
    );
    crate::debug_log::append(&app, &format!("[acp] child started pid={pid}"));

    // Waiter: one exit event, so the frontend can fail pending requests instead
    // of hanging on a process that is gone.
    {
        let app = app.clone();
        let id = agent_id.clone();
        let command = command.clone();
        std::thread::spawn(move || {
            let Some(how) = app.state::<AcpState>().wait_for_exit(&id) else {
                return;
            };
            let detail = last_error.lock().unwrap().trim().to_string();
            crate::debug_log::append(&app, &format!("[acp] child exited pid={pid} status={how}"));
            let reason = exit_reason(&command, &how, &detail);
            // The relay's copy carries the exit status alone: the stderr tail
            // — and the command word itself, which can be a path — can name
            // things that are the desktop's business, not the wire's.
            relay_exit(&app.state::<AcpState>().relays, &id, exit_reason("the agent", &how, ""));
            let _ = app.emit(
                EXIT_EVENT,
                AcpExit {
                    agent_id: id,
                    reason,
                },
            );
        });
    }
    Ok(())
}

/// Write one already-framed line to the agent's stdin.
#[tauri::command]
pub fn acp_send(app: AppHandle, agent_id: String, line: String) -> Result<(), String> {
    let state = app.state::<AcpState>();
    let mut agents = state.agents.lock().unwrap();
    let agent = agents
        .get_mut(&agent_id)
        .ok_or("that agent is not running")?;
    let pid = agent.child.id();
    // The frontend frames its own messages; a missing newline would merge two
    // JSON-RPC messages into one unparseable line.
    let payload = if line.ends_with('\n') {
        line
    } else {
        format!("{line}\n")
    };
    agent
        .stdin
        .write_all(payload.as_bytes())
        .map_err(|e| format!("could not write to the agent: {e}"))?;
    agent.stdin.flush().map_err(|e| e.to_string())?;
    if !agent.logged_stdin {
        crate::debug_log::append(
            &app,
            &format!("[acp] first stdin write pid={pid} bytes={}", payload.len()),
        );
        agent.logged_stdin = true;
    }
    Ok(())
}

/// Stop one agent. The next start gets a fresh process.
#[tauri::command]
pub fn acp_stop(app: AppHandle, agent_id: String) -> Result<(), String> {
    let state = app.state::<AcpState>();
    // A stop on purpose closes the relay without an exit notice: an attached
    // reader sees its channel end, which the gateway reports as `gone`.
    state.relays.lock().unwrap().remove(&agent_id);
    let removed = state.agents.lock().unwrap().remove(&agent_id);
    if let Some(mut agent) = removed {
        let _ = agent.child.kill();
        let _ = agent.child.wait();
        if let Some(marker) = agent.session_marker.take() {
            let _ = std::fs::remove_file(marker);
        }
    }
    Ok(())
}

/// Which agents are running right now — the truth after a webview reload, which
/// loses every JS-side handle while the children keep running.
#[tauri::command]
pub fn acp_running(app: AppHandle) -> Vec<String> {
    let state = app.state::<AcpState>();
    let mut agents = state.agents.lock().unwrap();
    let mut live = Vec::new();
    for (id, agent) in agents.iter_mut() {
        if matches!(agent.child.try_wait(), Ok(None)) {
            live.push(id.clone());
        }
    }
    live
}

/// Does any live supervised child run as this account? `remove_checked` asks
/// before deleting the account's folder and keychain login out from under it.
pub(crate) fn child_running_as(app: &AppHandle, kind: &str, id: &str) -> bool {
    let state = app.state::<AcpState>();
    let mut agents = state.agents.lock().unwrap();
    agents.values_mut().any(|a| {
        a.account.as_ref().is_some_and(|acc| acc.kind == kind && acc.id == id)
            && matches!(a.child.try_wait(), Ok(None))
    })
}

/// The gateway's door to this supervisor (#14, web client direction): web
/// clients drive gateway-minted children through `osd_core::gateway::Acp`.
/// The gateway resolves WHAT to start from the desktop's published agent list
/// and mints every child id, so nothing here trusts the browser; this impl
/// only refuses the impossible (an id already in use) and wires the relay.
pub struct GatewayAcp(pub AppHandle);

impl osd_core::gateway::Acp for GatewayAcp {
    fn start(&self, id: &str, agent: &str, command: &str, args: &[String], account: Option<(String, String)>) -> Result<(), String> {
        let state = self.0.state::<AcpState>();
        {
            let agents = state.agents.lock().unwrap();
            let mut relays = state.relays.lock().unwrap();
            if agents.contains_key(id) || relays.contains_key(id) {
                // The gateway mints fresh ids: a collision is a replay, and
                // `start_blocking`'s adopt-if-running idempotency — right for
                // the window's own reconnects — would hand this caller a child
                // some other principal is driving.
                return Err("that agent id is already in use".into());
            }
            // The relay exists BEFORE the child, the same listeners-before-
            // start rule as the desktop transport: a fast agent's first line
            // has somewhere to land.
            relays.insert(id.to_string(), Relay::Buffering(Vec::new(), 0, None));
        }
        let account = account.map(|(kind, id)| AccountRef { kind, id });
        let started = start_blocking(self.0.clone(), id.to_string(), agent.to_string(), command.to_string(), args.to_vec(), account);
        if started.is_err() {
            self.0.state::<AcpState>().relays.lock().unwrap().remove(id);
        }
        started
    }

    fn attach(&self, id: &str) -> Option<Receiver<AcpFeed>> {
        relay_attach(&self.0.state::<AcpState>().relays, id)
    }

    fn send(&self, id: &str, line: &str) -> Result<(), String> {
        acp_send(self.0.clone(), id.to_string(), line.to_string())
    }

    fn stop(&self, id: &str) -> Result<(), String> {
        acp_stop(self.0.clone(), id.to_string())
    }

    fn running(&self, id: &str) -> bool {
        let state = self.0.state::<AcpState>();
        let alive = {
            let mut agents = state.agents.lock().unwrap();
            agents.get_mut(id).is_some_and(|a| matches!(a.child.try_wait(), Ok(None)))
        };
        // A child that exited but whose relay still holds its feed is not
        // done with: the client it buffered for may yet attach — for a while.
        // Past that the feed is let go, so the slot it holds comes free.
        alive || relay_live(&state.relays, id)
    }

    // Sign-ins: `agent_accounts::begin_login` is the engine (the same one the
    // desktop Settings runs); here its output goes into a relay of its own
    // instead of Tauri events, and its outcome becomes the feed's Exit — a
    // JSON object this host builds, which the command's own output can never
    // counterfeit (it arrives only as Lines).
    fn login_start(&self, id: &str, kind: &str, account: Option<&str>) -> Result<(), String> {
        let kind = osd_core::agent_accounts::AgentKind::parse(kind)?;
        let state = self.0.state::<AcpState>();
        {
            let mut relays = state.login_relays.lock().unwrap();
            if relays.contains_key(id) {
                return Err("that sign-in id is already in use".into());
            }
            // The relay exists BEFORE the command: its first line has
            // somewhere to land.
            relays.insert(id.to_string(), Relay::Buffering(Vec::new(), 0, None));
        }
        let notify = std::sync::Arc::new(RelayNotify { app: self.0.clone(), id: id.to_string() });
        // relayed: the user is at a browser somewhere else, so Codex must
        // sign in by device code, not its localhost callback.
        let started =
            crate::agent_accounts::begin_login(&self.0, kind, id.to_string(), account.map(str::to_string), true, notify);
        if started.is_err() {
            state.login_relays.lock().unwrap().remove(id);
        }
        started
    }

    fn login_attach(&self, id: &str) -> Option<Receiver<AcpFeed>> {
        relay_attach(&self.0.state::<AcpState>().login_relays, id)
    }

    fn login_input(&self, id: &str, text: &str) -> Result<(), String> {
        crate::agent_accounts::agent_account_login_input(self.0.clone(), id.to_string(), text.to_string())
    }

    fn login_cancel(&self, id: &str) -> Result<(), String> {
        // Closing the relay first reads as `gone` to an attached follower —
        // ended on purpose, not an outcome.
        self.0.state::<AcpState>().login_relays.lock().unwrap().remove(id);
        crate::agent_accounts::agent_account_login_cancel(self.0.clone(), id.to_string())
    }

    fn login_running(&self, id: &str) -> bool {
        crate::agent_accounts::login_running(&self.0, id) || relay_live(&self.0.state::<AcpState>().login_relays, id)
    }

    // Settings' own select and remove (`agent_accounts.rs`), with the check a
    // remote caller cannot make by looking at the screen: a remove is refused
    // while anything still runs or signs in as the account.
    fn account_select(&self, kind: &str, id: Option<&str>) -> Result<(), String> {
        let kind = osd_core::agent_accounts::AgentKind::parse(kind)?;
        crate::agent_accounts::select(&self.0, kind, id).map(|_| ())
    }

    fn account_remove(&self, kind: &str, id: &str) -> Result<(), String> {
        let kind = osd_core::agent_accounts::AgentKind::parse(kind)?;
        crate::agent_accounts::remove_checked(&self.0, kind, id)
    }
}

/// The gateway relay's sink for a sign-in's output (see `login_start`).
struct RelayNotify {
    app: AppHandle,
    id: String,
}

impl crate::agent_accounts::LoginNotify for RelayNotify {
    fn line(&self, line: &str) {
        // A sign-in says a few short lines; one that floods its unattached
        // buffer is broken, and past the cap its lines fall away with the
        // relay — there is no process to stop here, the engine times it out.
        let _ = relay_line(&self.app.state::<AcpState>().login_relays, &self.id, line);
    }
    fn done(&self, done: &crate::agent_accounts::LoginDone) {
        let outcome = serde_json::json!({
            "account": done.account,
            "error": done.error,
            "detail": done.detail,
        });
        relay_exit(&self.app.state::<AcpState>().login_relays, &self.id, outcome.to_string());
    }
}

/// Is this relay still something: live, or holding a feed its reader may yet
/// come for? Past `RELAY_LINGER` an exited, unattached feed is let go.
fn relay_live(relays: &Mutex<HashMap<String, Relay>>, id: &str) -> bool {
    let mut relays = relays.lock().unwrap();
    match relays.get(id) {
        Some(Relay::Buffering(_, _, Some(when))) if when.elapsed() > RELAY_LINGER => {
            relays.remove(id);
            false
        }
        Some(_) => true,
        None => false,
    }
}

/// Kill every agent. Called on app exit: an agent process that outlives the
/// window keeps model access the user believes they closed.
pub fn shutdown(app: &AppHandle) {
    let ids: Vec<String> = {
        let state = app.state::<AcpState>();
        let agents = state.agents.lock().unwrap();
        agents.keys().cloned().collect()
    };
    for id in ids {
        let _ = acp_stop(app.clone(), id);
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufReader, Read};
    use std::process::{Command, Stdio};

    use super::{exit_reason, take_lines, AcpState, Agent};

    #[test]
    fn an_immediately_exiting_registered_child_reports_its_stderr() {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--definitely-invalid-acp-test-flag")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = child.stderr.take().unwrap();
        let stdin = child.stdin.take().unwrap();
        let stderr_reader = std::thread::spawn(move || {
            let mut detail = String::new();
            BufReader::new(stderr).read_to_string(&mut detail).unwrap();
            detail
        });

        let state = AcpState::default();
        state.agents.lock().unwrap().insert(
            "instant".into(),
            Agent {
                child,
                stdin,
                logged_stdin: false,
                session_marker: None,
                account: None,
            },
        );

        let how = state.wait_for_exit("instant").unwrap();
        let detail = stderr_reader.join().unwrap();
        let reason = exit_reason("test-agent", &how, detail.trim());

        assert!(reason.starts_with("test-agent exited (code "));
        assert!(!detail.trim().is_empty());
        assert!(reason.contains(detail.trim()));
        assert!(!state.agents.lock().unwrap().contains_key("instant"));
    }

    #[test]
    fn a_relay_buffers_lines_until_read_and_keeps_the_exit() {
        use super::{relay_exit, relay_line, Relay};
        use osd_core::gateway::AcpFeed;

        let state = AcpState::default();
        // A desktop child (no relay): lines pass by untouched.
        assert!(relay_line(&state.relays, "desktop", "{}"));

        state.relays.lock().unwrap().insert("wa1".into(), Relay::Buffering(Vec::new(), 0, None));
        assert!(relay_line(&state.relays, "wa1", "{\"first\":1}"));
        assert!(relay_line(&state.relays, "wa1", "{\"second\":2}"));
        // The child ends before anyone attached: the feed keeps the exit too.
        relay_exit(&state.relays, "wa1", "agent exited (code 1)".into());

        let mut relays = state.relays.lock().unwrap();
        let Some(Relay::Buffering(held, _, _)) = relays.get_mut("wa1") else {
            panic!("the relay should still buffer");
        };
        assert_eq!(held.len(), 3);
        assert!(matches!(&held[0], AcpFeed::Line(l) if l.contains("first")));
        assert!(matches!(&held[2], AcpFeed::Exit(r) if r == "agent exited (code 1)"));
    }

    #[test]
    fn an_attached_relay_streams_and_ends_with_the_exit() {
        use super::{relay_exit, relay_line, Relay};
        use osd_core::gateway::AcpFeed;

        let state = AcpState::default();
        let (tx, rx) = std::sync::mpsc::channel();
        state.relays.lock().unwrap().insert("wa2".into(), Relay::Attached(tx));
        assert!(relay_line(&state.relays, "wa2", "{\"live\":1}"));
        relay_exit(&state.relays, "wa2", "agent exited (code 0)".into());
        assert!(matches!(rx.recv().unwrap(), AcpFeed::Line(l) if l.contains("live")));
        assert!(matches!(rx.recv().unwrap(), AcpFeed::Exit(_)));
        // The exit ends the relay: a later line meets no entry and passes by.
        assert!(rx.recv().is_err());
        assert!(!state.relays.lock().unwrap().contains_key("wa2"));
    }

    #[test]
    fn an_unattached_relay_that_overflows_asks_for_the_childs_end() {
        use super::{relay_line, Relay, RELAY_BUFFER_MAX};

        let state = AcpState::default();
        state.relays.lock().unwrap().insert("wa3".into(), Relay::Buffering(Vec::new(), 0, None));
        let chunk = "x".repeat(8 * 1024);
        let mut overflowed = false;
        for _ in 0..=(RELAY_BUFFER_MAX / chunk.len()) {
            if !relay_line(&state.relays, "wa3", &chunk) {
                overflowed = true;
                break;
            }
        }
        assert!(overflowed);
        // The relay is gone: a client attaching now gets nothing stale.
        assert!(!state.relays.lock().unwrap().contains_key("wa3"));
    }

    #[test]
    fn whole_lines_are_taken_and_a_partial_one_is_kept() {
        // The read boundary lands mid-message routinely; handing half a JSON
        // object to the peer would drop the message it belongs to.
        let mut buf = String::from("{\"a\":1}\n{\"b\":2}\n{\"c\":");
        assert_eq!(take_lines(&mut buf), vec!["{\"a\":1}", "{\"b\":2}"]);
        assert_eq!(buf, "{\"c\":");
        // The rest arrives and completes it.
        buf.push_str("3}\n");
        assert_eq!(take_lines(&mut buf), vec!["{\"c\":3}"]);
        assert!(buf.is_empty());
    }

    #[test]
    fn carriage_returns_are_stripped_and_nothing_is_taken_without_a_newline() {
        let mut buf = String::from("{\"a\":1}\r\n");
        assert_eq!(take_lines(&mut buf), vec!["{\"a\":1}"]);
        let mut partial = String::from("no newline yet");
        assert!(take_lines(&mut partial).is_empty());
        assert_eq!(partial, "no newline yet");
    }
}
