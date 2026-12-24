// Signing Claude Code and Codex in as more than one account, and starting them
// as one (`osd_core::agent_accounts` keeps the folders).
//
// The sign-in is the agent's own: `claude auth login` or `codex login`, run in
// the new account's folder. This app never sees a password or a token; it
// relays what the command prints (the sign-in link, a prompt for a code) and
// reads back who ended up signed in. Starting an agent as an account checks
// that again, so a folder whose login expired or changed fails loudly instead
// of running as someone else.
use std::collections::HashMap;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use osd_core::agent_accounts::{self, Account, AgentKind, Identity};
use tauri::{AppHandle, Emitter, Manager};

const LINE_EVENT: &str = "agent-login:line";
const DONE_EVENT: &str = "agent-login:done";

/// Long enough to open the link in another browser and sign in there.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const STATUS_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginLine {
    login_id: String,
    line: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoginDone {
    login_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) account: Option<Account>,
    /// `duplicate-default`, `duplicate`, `not-signed-in`, `wrong-account` or
    /// `failed`; the UI words it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<&'static str>,
    /// The email of a duplicate or of the wrong account, or the agent's own
    /// last words on a failure.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) detail: Option<String>,
}

struct Login {
    kind: AgentKind,
    child: Child,
    stdin: Option<ChildStdin>,
    /// The account this sign-in is for: the one being created, or the one
    /// being signed in again.
    account_id: String,
    /// Whether this sign-in created its folder. A cancelled or failed FRESH
    /// sign-in discards the folder; an existing account's folder is never
    /// discarded — its login may be expired, but it is still the account.
    fresh: bool,
}

/// Where a sign-in's output and outcome go. The window listens as Tauri
/// events; the gateway relays them to the web client that asked
/// (`acp.rs::GatewayAcp`). The engine is the same either way.
pub(crate) trait LoginNotify: Send + Sync + 'static {
    fn line(&self, line: &str);
    fn done(&self, done: &LoginDone);
}

/// The window's sink: the events `lib/agentAccounts.ts` listens for, routed
/// there by the login's id.
struct EmitNotify {
    app: AppHandle,
    login_id: String,
}

impl LoginNotify for EmitNotify {
    fn line(&self, line: &str) {
        let _ = self.app.emit(LINE_EVENT, LoginLine { login_id: self.login_id.clone(), line: line.to_string() });
    }
    fn done(&self, done: &LoginDone) {
        let _ = self.app.emit(DONE_EVENT, done);
    }
}

#[derive(Default)]
pub struct AccountsState {
    logins: Mutex<HashMap<String, Login>>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountsView {
    /// Who the agent's own folder is signed in as; None when no one is or it
    /// could not be read.
    default: Option<Identity>,
    accounts: Vec<Account>,
}

fn data_dir(app: &AppHandle) -> PathBuf {
    crate::env_of(app).data_dir().to_path_buf()
}

/// The agent's command with the user's PATH and the app's proxy, as a terminal
/// would run it.
fn agent_command(app: &AppHandle, kind: AgentKind, home: Option<&Path>) -> std::process::Command {
    let mut cmd = crate::runtime::quiet_command(kind.binary());
    let (set, unset) = agent_env(app, kind, home);
    for (k, v) in set {
        cmd.env(k, v);
    }
    for k in unset {
        cmd.env_remove(k);
    }
    cmd
}

/// The variables `agent_command` sets and removes, for callers that start the
/// agent some other way (on a pseudo-terminal).
pub(crate) fn agent_env(app: &AppHandle, kind: AgentKind, home: Option<&Path>) -> agent_accounts::LaunchEnv {
    let mut set = vec![("PATH".to_string(), crate::runtime::enriched_path())];
    set.extend(crate::runtime::sidecar_proxy_env(app).into_iter().map(|(k, v)| (k.to_string(), v)));
    let mut unset = Vec::new();
    if let Some(home) = home {
        let (account_set, account_unset) = agent_accounts::launch_env(kind, home);
        set.extend(account_set);
        unset = account_unset;
    }
    (set, unset)
}

/// Run a short command and return its stdout, killing it if it hangs.
fn output_within(mut cmd: std::process::Command, limit: Duration) -> Result<String, String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().ok_or("no stdout")?;
    let reader = std::thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.read_to_string(&mut out);
        out
    });
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < limit => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("the agent did not answer".into());
            }
        }
    }
    Ok(reader.join().unwrap_or_default())
}

/// Who a folder is signed in as. `home` None is the agent's own default.
fn identity(app: &AppHandle, kind: AgentKind, home: Option<&Path>) -> Option<Identity> {
    match kind {
        AgentKind::Claude => {
            let mut cmd = agent_command(app, kind, home);
            cmd.args(["auth", "status", "--json"]);
            agent_accounts::parse_claude_status(&output_within(cmd, STATUS_TIMEOUT).ok()?)
        }
        AgentKind::Codex => {
            let folder = match home {
                Some(h) => h.to_path_buf(),
                None => kind.default_home().ok()?,
            };
            agent_accounts::codex_identity(&folder)
        }
    }
}

#[tauri::command]
pub async fn agent_accounts(app: AppHandle, kind: String) -> Result<AccountsView, String> {
    let kind = AgentKind::parse(&kind)?;
    tauri::async_runtime::spawn_blocking(move || AccountsView {
        default: identity(&app, kind, None),
        accounts: agent_accounts::list(&data_dir(&app), kind),
    })
    .await
    .map_err(|e| e.to_string())
}

/// Start signing a new account in. Returns the login's id; what the command
/// prints arrives as `agent-login:line` and the outcome as `agent-login:done`.
#[tauri::command]
pub fn agent_account_login(app: AppHandle, kind: String) -> Result<String, String> {
    let kind = AgentKind::parse(&kind)?;
    let login_id = format!("login-{}", osd_core::runtime::random_hex(5));
    let notify = Arc::new(EmitNotify { app: app.clone(), login_id: login_id.clone() });
    begin_login(&app, kind, login_id.clone(), None, false, notify)?;
    Ok(login_id)
}

/// Sign an EXISTING account in again, in its own folder: what an expired or
/// revoked login needs, where `agent_account_login` would refuse the same
/// email as a duplicate. The outcome keeps the account's id, so everything
/// keyed by it — conversations, defaults — carries on.
#[tauri::command]
pub fn agent_account_relogin(app: AppHandle, kind: String, id: String) -> Result<String, String> {
    let kind = AgentKind::parse(&kind)?;
    let login_id = format!("login-{}", osd_core::runtime::random_hex(5));
    let notify = Arc::new(EmitNotify { app: app.clone(), login_id: login_id.clone() });
    begin_login(&app, kind, login_id.clone(), Some(id), false, notify)?;
    Ok(login_id)
}

/// The engine both commands and the gateway relay share: run the agent's own
/// sign-in command, stream what it prints, and judge the outcome when it ends.
/// `relayed` says the user is NOT at this machine: Codex then signs in by
/// device code (link + one-time code, finished on any device) instead of its
/// localhost callback, which only a browser on this host can reach.
pub(crate) fn begin_login(
    app: &AppHandle,
    kind: AgentKind,
    login_id: String,
    existing: Option<String>,
    relayed: bool,
    notify: Arc<dyn LoginNotify>,
) -> Result<(), String> {
    let data = data_dir(app);
    let fresh = existing.is_none();
    let (account_id, home) = match existing {
        None => agent_accounts::create(&data, kind)?,
        Some(id) => {
            agent_accounts::find(&data, kind, &id)?;
            let home = agent_accounts::home_dir(&data, kind, &id)?;
            agent_accounts::prepare(kind, &home)?;
            (id, home)
        }
    };
    let mut cmd = agent_command(app, kind, Some(&home));
    match kind {
        // One way through, the same for every account: the user opens the
        // printed link (a private window for a second account) and pastes
        // back the code it shows, hence stdin stays open. Claude Code would
        // otherwise open the default browser itself, where the account
        // already signed in would answer.
        AgentKind::Claude => {
            #[cfg(unix)]
            cmd.env("BROWSER", "true");
            cmd.args(["auth", "login", "--claudeai"])
        }
        AgentKind::Codex if relayed => cmd.args(["login", "--device-auth"]),
        AgentKind::Codex => cmd.args(["login"]),
    };
    let mut child = match cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(e) => {
            if fresh {
                let _ = agent_accounts::remove(&data, kind, &account_id);
            }
            return Err(format!("could not start {}: {e}", kind.binary()));
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdin = child.stdin.take();
    app.state::<AccountsState>()
        .logins
        .lock()
        .unwrap()
        .insert(login_id.clone(), Login { kind, child, stdin, account_id: account_id.clone(), fresh });

    let last_said = Arc::new(Mutex::new(String::new()));
    for stream in [stdout.map(|s| Box::new(s) as Box<dyn Read + Send>), stderr.map(|s| Box::new(s) as Box<dyn Read + Send>)]
        .into_iter()
        .flatten()
    {
        let notify = notify.clone();
        let last_said = last_said.clone();
        std::thread::spawn(move || relay_lines(notify.as_ref(), stream, &last_said));
    }

    let app2 = app.clone();
    std::thread::spawn(move || finish_login(app2, login_id, kind, home, last_said, notify));
    Ok(())
}

/// Relay output by line, and by prompt: "Paste code here if prompted >" has no
/// newline and is exactly the line that matters.
fn relay_lines(notify: &dyn LoginNotify, stream: Box<dyn Read + Send>, last_said: &Mutex<String>) {
    let mut reader = BufReader::new(stream);
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    let emit = |buf: &mut Vec<u8>| {
        let line = String::from_utf8_lossy(buf).trim().to_string();
        buf.clear();
        if !line.is_empty() {
            // The last thing it said that is not a prompt or a link: on a
            // failure, that is the reason ("Invalid code", an OAuth error).
            if !line.ends_with('>') && !line.contains("https://") {
                *last_said.lock().unwrap() = line.clone();
            }
            notify.line(&line);
        }
    };
    loop {
        match reader.read(&mut byte) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                buf.push(byte[0]);
                if byte[0] == b'\n' || (byte[0] == b'>' && reader.buffer().is_empty()) {
                    emit(&mut buf);
                }
            }
        }
    }
    emit(&mut buf);
}

/// Wait for the sign-in command, then keep the account only if the right
/// someone is signed in: someone NEW for a fresh sign-in, and for an existing
/// account the SAME one it was added as.
fn finish_login(
    app: AppHandle,
    login_id: String,
    kind: AgentKind,
    home: PathBuf,
    last_said: Arc<Mutex<String>>,
    notify: Arc<dyn LoginNotify>,
) {
    let started = Instant::now();
    let ended = loop {
        let state = app.state::<AccountsState>();
        let mut logins = state.logins.lock().unwrap();
        let Some(login) = logins.get_mut(&login_id) else {
            break None; // cancelled: the canceller cleans up
        };
        match login.child.try_wait() {
            Ok(Some(status)) => {
                let completed = status.success();
                let login = logins.remove(&login_id);
                break login.map(|l| (l, completed));
            }
            Ok(None) if started.elapsed() < LOGIN_TIMEOUT => {}
            _ => {
                let login = logins.remove(&login_id);
                if let Some(mut login) = login {
                    let _ = login.child.kill();
                    let _ = login.child.wait();
                    // Timed out or unreadable: NOT a completed sign-in.
                    break Some((login, false));
                }
                break None;
            }
        }
        drop(logins);
        std::thread::sleep(Duration::from_millis(200));
    };
    let Some((login, completed)) = ended else {
        return;
    };
    let (account_id, fresh) = (login.account_id, login.fresh);
    let data = data_dir(&app);
    let outcome: Result<Account, (&'static str, Option<String>)> = match identity(&app, kind, Some(&home)) {
        None => {
            let said = last_said.lock().unwrap().clone();
            Err(("not-signed-in", (!said.is_empty()).then_some(said)))
        }
        // An existing account's folder already holds a login — expired, but
        // one its agent still names as signed in. Only a sign-in whose
        // command SUCCEEDED may read as done; a failed or timed-out one
        // would otherwise report the old login as a fresh success.
        Some(_) if !fresh && !completed => {
            let said = last_said.lock().unwrap().clone();
            Err(("not-signed-in", (!said.is_empty()).then_some(said)))
        }
        Some(who) if fresh => {
            let others = agent_accounts::list(&data, kind);
            let default = identity(&app, kind, None);
            if default.as_ref().is_some_and(|d| d.same_account(&who)) {
                Err(("duplicate-default", who.email.clone()))
            } else if others.iter().any(|a| a.identity.same_account(&who)) {
                Err(("duplicate", who.email.clone()))
            } else {
                let account = Account { id: account_id.clone(), kind, identity: who, added_at_ms: now_ms() };
                agent_accounts::save(&data, &account).map(|()| account).map_err(|e| ("failed", Some(e)))
            }
        }
        Some(who) => match agent_accounts::find(&data, kind, &account_id) {
            Err(e) => Err(("failed", Some(e))),
            // The same account again (or one that never had an email to
            // compare): keep its id and age, refresh what the agent reports.
            Ok(was) if who.same_account(&was.identity) || was.identity.email.is_none() => {
                let account = Account { id: account_id.clone(), kind, identity: who, added_at_ms: was.added_at_ms };
                agent_accounts::save(&data, &account).map(|()| account).map_err(|e| ("failed", Some(e)))
            }
            // Someone ELSE answered the link. Their login must not stay: a
            // terminal, or the usage poller, would quietly run as them (only
            // ACP starts re-check identity). The account entry stays — its
            // own login was expired anyway, so wiping loses nothing.
            Ok(_) => {
                wipe_login(kind, &home);
                Err(("wrong-account", who.email.clone()))
            }
        },
    };
    let done = match outcome {
        Ok(account) => LoginDone { login_id, account: Some(account), error: None, detail: None },
        Err((error, detail)) => {
            if fresh {
                let _ = discard(&app, kind, &account_id);
            }
            LoginDone { login_id, account: None, error: Some(error), detail }
        }
    };
    notify.done(&done);
}

/// Type into the sign-in command: the code a browser showed.
#[tauri::command]
pub fn agent_account_login_input(app: AppHandle, login_id: String, text: String) -> Result<(), String> {
    let state = app.state::<AccountsState>();
    // The write happens OUTSIDE the lock: a command that never reads its stdin
    // (Codex) can block a write once the pipe fills, and the sign-ins lock
    // sits under locks every gateway request may take.
    let mut stdin = {
        let mut logins = state.logins.lock().unwrap();
        logins
            .get_mut(&login_id)
            .and_then(|l| l.stdin.take())
            .ok_or("this sign-in has ended")?
    };
    let written = stdin
        .write_all(format!("{}\n", text.trim()).as_bytes())
        .and_then(|()| stdin.flush())
        .map_err(|e| e.to_string());
    // Put it back for the next code, if the sign-in is still running.
    if let Some(login) = state.logins.lock().unwrap().get_mut(&login_id) {
        login.stdin = Some(stdin);
    }
    written
}

#[tauri::command]
pub fn agent_account_login_cancel(app: AppHandle, login_id: String) -> Result<(), String> {
    let removed = app.state::<AccountsState>().logins.lock().unwrap().remove(&login_id);
    if let Some(mut login) = removed {
        let _ = login.child.kill();
        let _ = login.child.wait();
        if login.fresh {
            let _ = discard(&app, login.kind, &login.account_id);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn agent_account_remove(app: AppHandle, kind: String, id: String) -> Result<(), String> {
    let kind = AgentKind::parse(&kind)?;
    discard(&app, kind, &id)
}

/// Remove only the LOGIN a folder holds — the keychain entry (Claude, macOS),
/// `.credentials.json` (Claude elsewhere) or `auth.json` (Codex) — keeping the
/// folder and the account entry. What a sign-in answered by the wrong person
/// must leave behind: signed out, still the user's account.
fn wipe_login(kind: AgentKind, home: &Path) {
    match kind {
        AgentKind::Claude => {
            #[cfg(target_os = "macos")]
            {
                let _ = crate::runtime::quiet_command("security")
                    .args(["delete-generic-password", "-s", &agent_accounts::claude_keychain_service(home)])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            let _ = std::fs::remove_file(home.join(".credentials.json"));
        }
        AgentKind::Codex => {
            let _ = std::fs::remove_file(home.join("auth.json"));
        }
    }
}

/// Delete an account's folder and, on macOS, Claude Code's keychain entry for
/// it: the login lives there, not in the folder.
fn discard(app: &AppHandle, kind: AgentKind, id: &str) -> Result<(), String> {
    let data = data_dir(app);
    if let Ok(home) = agent_accounts::home_dir(&data, kind, id) {
        wipe_keychain(kind, &home);
    }
    // The folder's fate is the answer: a caller must not report a removal
    // that left the credential on disk.
    agent_accounts::remove(&data, kind, id)
}

/// Delete the macOS keychain login a Claude folder holds. Codex's login, and
/// Claude's elsewhere, live in the folder and go with it.
fn wipe_keychain(kind: AgentKind, home: &std::path::Path) {
    #[cfg(target_os = "macos")]
    if kind == AgentKind::Claude {
        let _ = crate::runtime::quiet_command("security")
            .args(["delete-generic-password", "-s", &agent_accounts::claude_keychain_service(home)])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (kind, home);
    }
}

/// The environment that starts an agent as this account, after checking the
/// folder is still signed in as the account it was added as. Called before
/// every start: a login that expired, or was replaced in a terminal, must not
/// quietly run the conversation as someone else.
pub fn launch_env(app: &AppHandle, kind: AgentKind, id: &str) -> Result<agent_accounts::LaunchEnv, String> {
    let data = data_dir(app);
    let account = agent_accounts::find(&data, kind, id)?;
    let home = agent_accounts::home_dir(&data, kind, id)?;
    agent_accounts::prepare(kind, &home)?;
    let label = account.identity.email.clone().unwrap_or_else(|| id.to_string());
    match identity(app, kind, Some(&home)) {
        Some(now) if now.same_account(&account.identity) => {}
        // No email to compare (a Codex login kept in the keyring): signed in is
        // the most that can be checked.
        Some(_) if account.identity.email.is_none() => {}
        Some(now) => {
            return Err(format!(
                "The account {label} is now signed in as {}. Remove it in Settings → Agents and add it again.",
                now.email.unwrap_or_default()
            ))
        }
        None => {
            return Err(format!(
                "{label} is signed out. Sign it in again in Settings → Agents, or pick another account."
            ))
        }
    }
    Ok(agent_accounts::launch_env(kind, &home))
}

/// Choose the account a `claude` typed into a terminal runs as from now on
/// (`id` None: the agent's own sign-in). Every terminal's `claude` reads the
/// choice at each start (shell-integration), so it reaches the terminals
/// already open. Returns the account's folder.
#[tauri::command(async)]
pub fn agent_account_select(app: AppHandle, kind: String, id: Option<String>) -> Result<Option<String>, String> {
    select(&app, AgentKind::parse(&kind)?, id.as_deref())
}

/// The selection itself, shared with the gateway relay: verify the id, make
/// sure the folder stands, persist the choice.
/// One gateway account mutation at a time: a select must not write a
/// selection for an account a concurrent remove is deleting, and a remove's
/// liveness checks must not interleave with its discard. A start that has
/// resolved its launch environment but not yet registered its child can still
/// slip past `child_running_as`; that window is accepted — such a child fails
/// on its missing folder instead of running as the wrong login.
fn accounts_guard() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap()
}

pub(crate) fn select(app: &AppHandle, kind: AgentKind, id: Option<&str>) -> Result<Option<String>, String> {
    let _accounts = accounts_guard();
    let data = data_dir(app);
    let home = match id {
        Some(id) => {
            agent_accounts::find(&data, kind, id)?;
            let home = agent_accounts::home_dir(&data, kind, id)?;
            agent_accounts::prepare(kind, &home)?;
            Some(home.display().to_string())
        }
        None => None,
    };
    osd_core::runtime::write_atomic(&agent_accounts::selection_file(&data, kind), home.as_deref().unwrap_or(""))?;
    Ok(home)
}

/// Is a sign-in (the desktop's or a relayed one — both live in this map)
/// still running for this account?
fn login_in_flight(app: &AppHandle, kind: AgentKind, id: &str) -> bool {
    let state = app.state::<AccountsState>();
    let logins = state.logins.lock().unwrap();
    logins.values().any(|l| l.kind == kind && l.account_id == id)
}

/// A remove for a caller who cannot see this screen (the gateway): refused
/// with the reason while anything still runs or signs in as the account —
/// deleting the folder and keychain login out from under a live child would
/// strand it, and a finishing sign-in would recreate an unlisted ghost folder.
pub(crate) fn remove_checked(app: &AppHandle, kind: AgentKind, id: &str) -> Result<(), String> {
    let _accounts = accounts_guard();
    let kind_word = match kind {
        AgentKind::Claude => "claude",
        AgentKind::Codex => "codex",
    };
    remove_checked_in(
        &data_dir(app),
        kind,
        id,
        login_in_flight(app, kind, id),
        crate::acp::child_running_as(app, kind_word, id),
        &|home| wipe_keychain(kind, home),
    )
}

/// The checks and the removal on plain inputs, testable without a running
/// app: the wrapper above supplies the three things only one knows — the
/// sign-ins in flight, the live agent children, and the keychain.
fn remove_checked_in(
    data: &std::path::Path,
    kind: AgentKind,
    id: &str,
    login_running: bool,
    child_running: bool,
    wipe_keychain: &dyn Fn(&std::path::Path),
) -> Result<(), String> {
    agent_accounts::find(data, kind, id)?;
    if login_running {
        return Err("a sign-in for this account is still running — finish or cancel it first".into());
    }
    if child_running {
        return Err("an agent is still running as this account — stop it first".into());
    }
    let home = agent_accounts::home_dir(data, kind, id).ok();
    if let Some(home) = &home {
        if crate::plan_usage::claude_running_in(home) {
            return Err("a CLI is still running as this account — close it first".into());
        }
        wipe_keychain(home);
    }
    // The folder's fate is the answer: never report a removal that left the
    // credential on disk.
    agent_accounts::remove(data, kind, id)?;
    // The selection must not outlive the account: a terminal reading it at
    // its next start would try to run as a folder that is gone.
    if agent_accounts::selected_id(data, kind).as_deref() == Some(id) {
        osd_core::runtime::write_atomic(&agent_accounts::selection_file(data, kind), "")?;
    }
    Ok(())
}

/// The folder an account runs in, for a terminal resuming its conversation.
#[tauri::command]
pub fn agent_account_home(app: AppHandle, kind: String, id: String) -> Result<String, String> {
    let kind = AgentKind::parse(&kind)?;
    let data = data_dir(&app);
    agent_accounts::find(&data, kind, &id)?;
    Ok(agent_accounts::home_dir(&data, kind, &id)?.display().to_string())
}

/// Whether a sign-in is still running, for the gateway's cap accounting.
pub(crate) fn login_running(app: &AppHandle, login_id: &str) -> bool {
    app.state::<AccountsState>().logins.lock().unwrap().contains_key(login_id)
}

/// Kill every sign-in still waiting when the app exits.
pub fn shutdown(app: &AppHandle) {
    let logins: Vec<(String, Login)> = app.state::<AccountsState>().logins.lock().unwrap().drain().collect();
    for (_, mut login) in logins {
        let _ = login.child.kill();
        let _ = login.child.wait();
        if login.fresh {
            // Exit-time cleanup is best-effort: nothing is left to report to.
            let _ = discard(app, login.kind, &login.account_id);
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A listable account in a fresh data dir of its own.
    fn an_account(name: &str) -> (std::path::PathBuf, String) {
        let data = std::env::temp_dir().join(format!("osd-accounts-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data);
        let (id, _home) = agent_accounts::create(&data, AgentKind::Claude).unwrap();
        agent_accounts::save(
            &data,
            &agent_accounts::Account {
                id: id.clone(),
                kind: AgentKind::Claude,
                identity: Default::default(),
                added_at_ms: 1,
            },
        )
        .unwrap();
        (data, id)
    }

    #[test]
    fn a_checked_removal_refuses_whatever_still_runs_as_the_account() {
        let (data, id) = an_account("busy");
        let keychain: &dyn Fn(&std::path::Path) = &|_| {};

        // No silent success for an account that is not there.
        assert!(remove_checked_in(&data, AgentKind::Claude, "acct-zzzzz", false, false, keychain)
            .unwrap_err()
            .contains("removed"));
        // The ladder, in order: a sign-in, then a child, then a CLI.
        assert!(remove_checked_in(&data, AgentKind::Claude, &id, true, false, keychain)
            .unwrap_err()
            .contains("finish or cancel it first"));
        assert!(remove_checked_in(&data, AgentKind::Claude, &id, false, true, keychain)
            .unwrap_err()
            .contains("stop it first"));
        // The CLI check reads the real session markers: one with THIS test's
        // pid is a live Claude as far as the guard can tell.
        let home = agent_accounts::home_dir(&data, AgentKind::Claude, &id).unwrap();
        let sessions = home.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(sessions.join(format!("{}.json", std::process::id())), "{}").unwrap();
        assert!(remove_checked_in(&data, AgentKind::Claude, &id, false, false, keychain)
            .unwrap_err()
            .contains("close it first"));
        // Refused means untouched.
        assert!(home.exists());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn a_checked_removal_wipes_the_login_and_clears_a_selection_naming_it() {
        let (data, id) = an_account("gone");
        // The account is the chosen one.
        let home = agent_accounts::home_dir(&data, AgentKind::Claude, &id).unwrap();
        osd_core::runtime::write_atomic(
            &agent_accounts::selection_file(&data, AgentKind::Claude),
            &home.display().to_string(),
        )
        .unwrap();
        assert_eq!(agent_accounts::selected_id(&data, AgentKind::Claude).as_deref(), Some(id.as_str()));

        let wiped = std::sync::Mutex::new(Vec::new());
        remove_checked_in(&data, AgentKind::Claude, &id, false, false, &|h| {
            wiped.lock().unwrap().push(h.to_path_buf());
        })
        .unwrap();

        // The keychain wipe saw the account's folder, the folder is gone, and
        // the selection did not outlive it.
        assert_eq!(*wiped.lock().unwrap(), vec![home.clone()]);
        assert!(!home.exists());
        assert_eq!(agent_accounts::selected_id(&data, AgentKind::Claude), None);

        // Removing another account leaves a selection naming someone else.
        let (id2, home2) = agent_accounts::create(&data, AgentKind::Claude).unwrap();
        agent_accounts::save(
            &data,
            &agent_accounts::Account {
                id: id2.clone(),
                kind: AgentKind::Claude,
                identity: Default::default(),
                added_at_ms: 2,
            },
        )
        .unwrap();
        let (id3, home3) = agent_accounts::create(&data, AgentKind::Claude).unwrap();
        agent_accounts::save(
            &data,
            &agent_accounts::Account {
                id: id3.clone(),
                kind: AgentKind::Claude,
                identity: Default::default(),
                added_at_ms: 3,
            },
        )
        .unwrap();
        osd_core::runtime::write_atomic(
            &agent_accounts::selection_file(&data, AgentKind::Claude),
            &home2.display().to_string(),
        )
        .unwrap();
        remove_checked_in(&data, AgentKind::Claude, &id3, false, false, &|_| {}).unwrap();
        assert!(!home3.exists());
        assert_eq!(agent_accounts::selected_id(&data, AgentKind::Claude).as_deref(), Some(id2.as_str()));
        let _ = std::fs::remove_dir_all(&data);
    }
}
