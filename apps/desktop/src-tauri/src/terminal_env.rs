// What the user exported by hand in a terminal, kept across a relaunch.
//
// Shells live in the terminal host and outlive the app (see osd-core termd.rs),
// but not a reboot or a host that exits. Then whatever `export` was typed into
// one — a proxy, an API key, an activated environment — would be lost, and the
// restored pane (and the Claude Code / Codex it resumes) would come back
// without it. So the shell writes down what it has: a small hook in zsh and bash records, at every prompt, the
// exported variables that differ from what the startup files produced, as a
// script the next shell of the same pane sources after those startup files.
//
// The hook is loaded without touching the user's dotfiles: zsh through a
// ZDOTDIR wrapper that runs their files first, bash through `--rcfile`. Other
// shells (fish, PowerShell, cmd) open as before, unrecorded.
//
// On macOS the shell is a login shell (see terminal.rs): zsh gets `-l` and the
// wrapper runs the user's .zprofile too; bash, which reads no `--rcfile` as a
// login shell, runs its login files from the rcfile instead.
//
// The record may hold secrets, so: one file per pane, in an owner-only folder,
// only the variables the user changed, deleted when the pane is closed.
//
// Terminals also follow the account chosen in Settings → Agents, as Orca's do
// (its `claude-profile-router.ts`, `codex-home.ts`, shell functions):
// - Claude Code: a new shell starts with the chosen account's folder set
//   (`CLAUDE_CONFIG_DIR`, and `OSD_CLAUDE_INJECTED` naming it as the app's), and
//   the scripts' `claude` reads the choice again at every start, so a switch
//   reaches the terminals already open too.
// - Codex: a new shell starts with the chosen account's `CODEX_HOME`, which the
//   scripts keep over the user's startup files; an open shell keeps its own.
// A shell set up this way is marked (`<pane>.accounts` beside its record,
// holding the shell's pid), so one from before can be told apart: macOS shows
// no other process's environment.
use std::path::{Path, PathBuf};

use osd_core::agent_accounts::{self, AgentKind};
use portable_pty::CommandBuilder;
use tauri::{AppHandle, Manager};

const ZSHENV: &str = include_str!("../shell-integration/zsh/.zshenv");
const ZPROFILE: &str = include_str!("../shell-integration/zsh/.zprofile");
const ZSHRC: &str = include_str!("../shell-integration/zsh/.zshrc");
const BASH_RCFILE: &str = include_str!("../shell-integration/bash-rcfile");
const AGENT_ACCOUNTS: &str = include_str!("../shell-integration/agent-accounts.sh");

fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok()
}

/// The folder holding every pane's record.
fn records_dir(data: &Path) -> PathBuf {
    data.join("terminal-env")
}

/// A pane's record. None for an id that is not a plain id: it names a file.
fn record_path(data: &Path, id: &str) -> Option<PathBuf> {
    let plain = !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    plain.then(|| records_dir(data).join(format!("{id}.sh")))
}

#[derive(Debug, PartialEq)]
enum Shell {
    Zsh,
    Bash,
    Other,
}

fn shell_kind(shell: &str) -> Shell {
    match Path::new(shell).file_name().and_then(|n| n.to_str()) {
        Some("zsh") => Shell::Zsh,
        Some("bash") => Shell::Bash,
        _ => Shell::Other,
    }
}

/// Write `contents` to `path` unless it already holds exactly that. Never
/// rewritten in place: another pane's shell may be reading it this moment.
fn install(path: &Path, contents: &str) -> Result<(), String> {
    if std::fs::read_to_string(path).is_ok_and(|c| c == contents) {
        return Ok(());
    }
    osd_core::runtime::write_atomic(path, contents)
}

#[cfg(unix)]
fn owner_only(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
}

#[cfg(not(unix))]
fn owner_only(_dir: &Path) -> Result<(), String> {
    Ok(())
}

/// Set `command` up to record and restore the pane's exports, as a login
/// shell when `login`. Any failure leaves the hook out: a terminal without it
/// still has to open, and still as a login shell.
pub fn prepare(app: &AppHandle, shell: &str, id: &str, login: bool, command: &mut CommandBuilder) {
    start(data_dir(app).as_deref(), crate::env_of(app).data_dir(), shell, id, login, command);
}

fn start(data: Option<&Path>, account_data: &Path, shell: &str, id: &str, login: bool, command: &mut CommandBuilder) {
    let hooked = data.is_some_and(|data| prepare_in(data, shell, id, login, account_data, command).is_ok());
    // bash with `-l` would skip the rcfile; it reads the login files from there.
    let from_rcfile = hooked && shell_kind(shell) == Shell::Bash;
    if login && !from_rcfile && takes_login_flag(shell) {
        command.arg("-l");
    }
}

/// Shells known to take `-l` for a login shell. Any other starts as it did
/// rather than meet a flag it may refuse.
fn takes_login_flag(shell: &str) -> bool {
    matches!(
        Path::new(shell).file_name().and_then(|n| n.to_str()),
        Some("zsh" | "bash" | "fish" | "sh" | "ksh" | "tcsh")
    )
}

/// Set in a shell that follows the accounts: the folder naming them.
const ACCOUNTS_VAR: &str = "OSD_AGENT_ACCOUNTS";

/// The mark of a pane whose shell follows the accounts: that shell's pid. A
/// pid, not just a file: a pane keeps its id across shells, and only the shell
/// that was set up follows.
fn accounts_mark(data: &Path, id: &str) -> Option<PathBuf> {
    record_path(data, id).map(|p| p.with_extension("accounts"))
}

/// The shell `pid` in pane `id` follows the accounts: called once it is
/// spawned set up (or brought up to date), never for one found running.
pub fn mark_follows(app: &AppHandle, id: &str, pid: u32) {
    if let Some(mark) = data_dir(app).and_then(|d| accounts_mark(&d, id)) {
        let _ = std::fs::write(mark, pid.to_string());
    }
}

/// Whether the shell `pid` in pane `id` follows the accounts.
pub fn follows_accounts(app: &AppHandle, id: &str, pid: u32) -> bool {
    data_dir(app)
        .and_then(|d| accounts_mark(&d, id))
        .and_then(|p| std::fs::read_to_string(p).ok())
        .is_some_and(|m| m.trim() == pid.to_string())
}

/// The chosen account's folder, if one is chosen and still there.
fn chosen(account_data: &Path, kind: AgentKind) -> Option<String> {
    let home = std::fs::read_to_string(agent_accounts::selection_file(account_data, kind)).ok()?;
    (Path::new(&home).is_absolute() && Path::new(&home).is_dir()).then_some(home)
}

/// Claude Code, as Orca's terminals: where the choice is read (always), the
/// user's own folder (to put back for the agent's own sign-in), and, with an
/// account chosen, its folder, marked as set by the app. What would pick
/// another login (an API key) stays, as in Orca.
fn start_claude_as_chosen(command: &mut CommandBuilder, account_data: &Path) {
    command.env(ACCOUNTS_VAR, agent_accounts::selections_dir(account_data));
    command.env_remove("OSD_CLAUDE_INJECTED");
    if let Some(own) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        command.env("OSD_CLAUDE_OWN", own);
    }
    if let Some(home) = chosen(account_data, AgentKind::Claude) {
        command.env("CLAUDE_CONFIG_DIR", &home);
        command.env("OSD_CLAUDE_INJECTED", &home);
    }
}

/// Codex, as Orca's terminals: the chosen account's folder, also as
/// `OSD_CODEX_HOME` for the scripts to keep over the user's startup files.
/// With none chosen the user's own `CODEX_HOME` stays.
fn start_codex_as_chosen(command: &mut CommandBuilder, account_data: &Path) {
    command.env_remove("OSD_CODEX_HOME");
    if let Some(home) = chosen(account_data, AgentKind::Codex) {
        command.env("CODEX_HOME", &home);
        command.env("OSD_CODEX_HOME", &home);
    }
}

fn prepare_in(
    data: &Path,
    shell: &str,
    id: &str,
    login: bool,
    account_data: &Path,
    command: &mut CommandBuilder,
) -> Result<(), String> {
    let kind = shell_kind(shell);
    if kind == Shell::Other {
        return Ok(());
    }
    let record = record_path(data, id).ok_or("not a plain pane id")?;
    let records = records_dir(data);
    std::fs::create_dir_all(&records).map_err(|e| e.to_string())?;
    owner_only(&records)?;

    let integration = data.join("shell-integration");
    install(&integration.join("agent-accounts.sh"), AGENT_ACCOUNTS)?;
    match kind {
        Shell::Zsh => {
            let dir = integration.join("zsh");
            install(&dir.join(".zshenv"), ZSHENV)?;
            install(&dir.join(".zprofile"), ZPROFILE)?;
            install(&dir.join(".zshrc"), ZSHRC)?;
            // The wrapper hands the user's own ZDOTDIR back; unset stays unset.
            if let Some(user) = std::env::var_os("ZDOTDIR") {
                command.env("OSD_USER_ZDOTDIR", user);
            }
            command.env("ZDOTDIR", &dir);
        }
        Shell::Bash => {
            let rcfile = integration.join("bash-rcfile");
            install(&rcfile, BASH_RCFILE)?;
            command.arg("--rcfile");
            command.arg(&rcfile);
            if login {
                command.env("OSD_LOGIN_SHELL", "1");
            }
        }
        Shell::Other => unreachable!(),
    }
    command.env("OSD_TERM_ENV_FILE", &record);
    start_claude_as_chosen(command, account_data);
    start_codex_as_chosen(command, account_data);
    Ok(())
}

/// The pane is closed for good: its record goes with it.
pub fn forget(app: &AppHandle, id: &str) {
    if let Some(data) = data_dir(app) {
        for path in [record_path(&data, id), accounts_mark(&data, id)].into_iter().flatten() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Delete the records of panes that no longer exist — closed while their
/// terminal was never opened, or while the app was going down. Leaf ids are
/// reused once the highest one is gone, so a leftover would otherwise be
/// sourced into an unrelated new pane.
#[tauri::command(async)]
pub fn terminal_env_prune(app: AppHandle, open: Vec<String>) {
    if let Some(data) = data_dir(&app) {
        prune_in(&data, &open);
    }
    // The same list ends the shells of those panes, still running in the host.
    crate::terminal::prune(&app, &open);
}

fn prune_in(data: &Path, open: &[String]) {
    let Ok(entries) = std::fs::read_dir(records_dir(data)) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let pane = name
            .strip_suffix(".sh")
            .or_else(|| name.strip_suffix(".sh.tmp"))
            .or_else(|| name.strip_suffix(".accounts"));
        if !pane.is_some_and(|p| open.iter().any(|o| o == p)) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pane_id_names_a_file_only_when_it_is_a_plain_id() {
        let data = Path::new("/data");
        assert_eq!(record_path(data, "p12"), Some(PathBuf::from("/data/terminal-env/p12.sh")));
        assert_eq!(record_path(data, "../p1"), None);
        assert_eq!(record_path(data, "a/b"), None);
        assert_eq!(record_path(data, ""), None);
    }

    #[test]
    fn a_new_shell_starts_as_the_chosen_account_and_is_marked() {
        let data = std::env::temp_dir().join(format!("osd-term-acct-{}", std::process::id()));
        let home = data.join("agent-accounts/claude/acct-1/home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(agent_accounts::selection_file(&data, AgentKind::Claude), home.display().to_string()).unwrap();
        let mut command = CommandBuilder::new("/bin/zsh");
        prepare_in(&data, "/bin/zsh", "p7", false, &data, &mut command).unwrap();
        let env = |k: &str| command.get_env(k).map(|v| v.to_string_lossy().into_owned());
        assert_eq!(env("CLAUDE_CONFIG_DIR"), Some(home.display().to_string()));
        assert_eq!(env("OSD_CLAUDE_INJECTED"), Some(home.display().to_string()));
        // No Codex account chosen: nothing of the app's.
        assert_eq!(env("OSD_CODEX_HOME"), None);
        assert_eq!(env(ACCOUNTS_VAR), Some(data.join("agent-accounts").display().to_string()));
        assert!(data.join("shell-integration/agent-accounts.sh").is_file());
        let _ = std::fs::remove_dir_all(&data);
    }

    /// A throwaway HOME where `login_file` alone puts a tool on PATH, as an
    /// installer that writes only ~/.zprofile or ~/.bash_profile leaves it,
    /// with `rc_file` and `extra` marking that they ran.
    #[cfg(unix)]
    fn home_with_login_tool(tag: &str, login_file: &str, rc_file: &str, extra: &[(&str, &str)]) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let home = std::env::temp_dir().join(format!("osd-login-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let bin = home.join("tools/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let tool = bin.join("osd-login-tool");
        std::fs::write(&tool, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(home.join(login_file), format!("export PATH=\"{}:$PATH\"\n", bin.display())).unwrap();
        std::fs::write(home.join(rc_file), "export OSD_RC_RAN=1\n").unwrap();
        for (file, body) in extra {
            std::fs::write(home.join(file), body).unwrap();
        }
        home
    }

    /// What `script` prints in `shell` started as a pane's terminal, from an
    /// app holding launchd's bare PATH. None when this machine has no `shell`.
    #[cfg(unix)]
    fn in_terminal(shell: &str, home: &Path, login: bool, script: &str) -> Option<String> {
        let shell = ["/bin", "/usr/bin"].iter().map(|d| format!("{d}/{shell}")).find(|p| Path::new(p).exists())?;
        let data = home.join("app-data");
        let mut command = CommandBuilder::new(&shell);
        command.env_clear();
        command.env("HOME", home);
        command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        command.env("TERM", "dumb");
        start(Some(&data), &data, &shell, "p1", login, &mut command);
        let argv = command.get_argv();
        let out = std::process::Command::new(&argv[0])
            .args(&argv[1..])
            .args(["-i", "-c", script])
            .env_clear()
            .envs(command.iter_full_env_as_str())
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .unwrap();
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    #[cfg(unix)]
    #[test]
    fn a_login_zsh_finds_what_only_zprofile_puts_on_path() {
        let home = home_with_login_tool("zsh", ".zprofile", ".zshrc", &[(".zlogin", "export OSD_ZLOGIN_RAN=1\n")]);
        let script = "print -r -- \"$(command -v osd-login-tool)|$OSD_RC_RAN|$OSD_ZLOGIN_RAN|$+functions[__osd_env_save]\"";
        let Some(login) = in_terminal("zsh", &home, true, script) else { return };
        let tool = home.join("tools/bin/osd-login-tool").display().to_string();
        // The tool, the user's .zshrc and .zlogin, and the app's hook after them.
        assert_eq!(login.trim(), format!("{tool}|1|1|1"));
        // Started as it was before, a non-login shell never read .zprofile.
        let plain = in_terminal("zsh", &home, false, script).unwrap();
        assert_eq!(plain.trim(), "|1||1");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn a_login_bash_reads_its_profile_through_the_rcfile() {
        let home = home_with_login_tool("bash", ".bash_profile", ".bashrc", &[]);
        let script = "echo \"$(command -v osd-login-tool)|$OSD_RC_RAN|$OSD_LOGIN_SHELL|$(type -t __osd_env_save)\"";
        let Some(login) = in_terminal("bash", &home, true, script) else { return };
        let tool = home.join("tools/bin/osd-login-tool").display().to_string();
        // As `bash -l`: .bash_profile, not .bashrc (that is the profile's to
        // source); the hook is still installed and the flag is not left behind.
        assert_eq!(login.trim(), format!("{tool}|||function"));
        let plain = in_terminal("bash", &home, false, script).unwrap();
        assert_eq!(plain.trim(), "|1||function");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn only_shells_known_to_take_it_get_the_login_flag() {
        let flags = |shell: &str| {
            let mut command = CommandBuilder::new(shell);
            start(None, Path::new("/nonexistent"), shell, "p1", true, &mut command);
            command.get_argv()[1..].iter().map(|a| a.to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        // Without the app's folder the hook is out, and the shell still logs in.
        assert_eq!(flags("/bin/zsh"), ["-l"]);
        assert_eq!(flags("/bin/bash"), ["-l"]);
        assert_eq!(flags("/opt/homebrew/bin/fish"), ["-l"]);
        assert!(flags("/usr/local/bin/elvish").is_empty());
        let mut command = CommandBuilder::new("/bin/zsh");
        start(None, Path::new("/nonexistent"), "/bin/zsh", "p1", false, &mut command);
        assert_eq!(command.get_argv().len(), 1, "not asked to log in, no flag");
    }

    #[test]
    fn only_zsh_and_bash_get_the_hook() {
        assert_eq!(shell_kind("/bin/zsh"), Shell::Zsh);
        assert_eq!(shell_kind("/opt/homebrew/bin/bash"), Shell::Bash);
        assert_eq!(shell_kind("/opt/homebrew/bin/fish"), Shell::Other);
        assert_eq!(shell_kind("powershell.exe"), Shell::Other);
    }

    #[test]
    fn pruning_keeps_the_records_of_open_panes_only() {
        let data = std::env::temp_dir().join(format!("osd-term-env-{}", std::process::id()));
        let records = records_dir(&data);
        std::fs::create_dir_all(&records).unwrap();
        for f in ["p1.sh", "p2.sh", "p2.sh.tmp", "p2.accounts", "p3.sh.tmp", "p3.accounts", "stray"] {
            std::fs::write(records.join(f), "").unwrap();
        }
        prune_in(&data, &["p2".to_string()]);
        let mut left: Vec<_> = std::fs::read_dir(&records)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left, ["p2.accounts", "p2.sh", "p2.sh.tmp"]);
        let _ = std::fs::remove_dir_all(&data);
    }
}
