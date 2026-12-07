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
// The record may hold secrets, so: one file per pane, in an owner-only folder,
// only the variables the user changed, deleted when the pane is closed.
//
// Terminals also follow the account chosen in Settings → Agents for Claude Code
// and Codex, as Orca's do. A new shell starts with that account's folder set
// (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), so whatever starts the agent there runs
// as it — an alias to the agent's full path skips any shell function. The
// scripts' `claude` and `codex` read the choice again at every start, so a
// switch reaches the terminals already open too. A shell set up this way is
// marked (`<pane>.accounts` beside its record, holding the shell's pid), so one
// from before can be told apart — macOS shows no other process's environment —
// and brought up to date in place (`bring_up_to_date`).
use std::path::{Path, PathBuf};

use osd_core::agent_accounts::{self, AgentKind};
use portable_pty::CommandBuilder;
use tauri::{AppHandle, Manager};

const ZSHENV: &str = include_str!("../shell-integration/zsh/.zshenv");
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

/// Set `command` up to record and restore the pane's exports. Any failure
/// leaves the command as it was: a terminal without the hook still has to open.
pub fn prepare(app: &AppHandle, shell: &str, id: &str, command: &mut CommandBuilder) {
    let Some(data) = data_dir(app) else { return };
    let _ = prepare_in(&data, shell, id, crate::env_of(app).data_dir(), command);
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

/// What to type at the prompt of a zsh or bash from before, so that its
/// `claude` and `codex` follow the accounts too: source the script with the
/// accounts folder. A leading space keeps it out of history where the shell
/// is set to; Ctrl-U first clears whatever was half typed.
pub fn bring_up_to_date(app: &AppHandle) -> Result<String, String> {
    let data = data_dir(app).ok_or("no data folder")?;
    let script = data.join("shell-integration").join("agent-accounts.sh");
    install(&script, AGENT_ACCOUNTS)?;
    let accounts = agent_accounts::selections_dir(crate::env_of(app).data_dir());
    Ok(format!(
        "\x15 builtin source {} {}\r",
        shell_quote(&script.display().to_string()),
        shell_quote(&accounts.display().to_string())
    ))
}

/// Single-quoted for zsh and bash.
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Start the shell as the agent's chosen account: its folder set, and what the
/// scripts need to tell it from a folder the user exports later
/// (`OSD_<AGENT>_SET`) and to put the user's own back (`OSD_<AGENT>_OWN`).
/// What would pick another login (an API key) stays: other tools in the shell
/// may need it, and the scripts' `claude` and `codex` take it out.
fn start_as_chosen(command: &mut CommandBuilder, kind: AgentKind, account_data: &Path) {
    let var = kind.home_var();
    let own = std::env::var(var).unwrap_or_default();
    let chosen = std::fs::read_to_string(agent_accounts::selection_file(account_data, kind)).unwrap_or_default();
    let set = if Path::new(&chosen).is_absolute() && Path::new(&chosen).is_dir() {
        command.env(var, &chosen);
        chosen
    } else {
        own.clone()
    };
    let tag = match kind {
        AgentKind::Claude => "CLAUDE",
        AgentKind::Codex => "CODEX",
    };
    command.env(format!("OSD_{tag}_SET"), set);
    command.env(format!("OSD_{tag}_OWN"), own);
}

fn prepare_in(data: &Path, shell: &str, id: &str, account_data: &Path, command: &mut CommandBuilder) -> Result<(), String> {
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
        }
        Shell::Other => unreachable!(),
    }
    command.env("OSD_TERM_ENV_FILE", &record);
    command.env(ACCOUNTS_VAR, agent_accounts::selections_dir(account_data));
    for kind in [AgentKind::Claude, AgentKind::Codex] {
        start_as_chosen(command, kind, account_data);
    }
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
        prepare_in(&data, "/bin/zsh", "p7", &data, &mut command).unwrap();
        let env = |k: &str| command.get_env(k).map(|v| v.to_string_lossy().into_owned());
        assert_eq!(env("CLAUDE_CONFIG_DIR"), Some(home.display().to_string()));
        assert_eq!(env("OSD_CLAUDE_SET"), Some(home.display().to_string()));
        // No Codex account chosen: its folder is what the app had.
        assert_eq!(env("OSD_CODEX_SET"), env("OSD_CODEX_OWN"));
        assert_eq!(env(ACCOUNTS_VAR), Some(data.join("agent-accounts").display().to_string()));
        assert!(data.join("shell-integration/agent-accounts.sh").is_file());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn paths_are_typed_quoted() {
        assert_eq!(shell_quote("/Users/a/Library/Application Support/x"), "'/Users/a/Library/Application Support/x'");
        assert_eq!(shell_quote("/it's"), "'/it'\\''s'");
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
