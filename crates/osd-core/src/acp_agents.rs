// The desktop's configured ACP agents, published for the gateway (#14).
//
// The agent list lives in the desktop webview's localStorage, which nothing
// outside the webview can read — so the desktop PUBLISHES it here (the same
// move as `web_accounts::write_desktop_layout`), and the gateway resolves a
// web client's "start agent X" against this file ON THE HOST. The browser only
// ever names an id; the command line it stands for never crosses the wire in
// either direction, and there is deliberately no gateway route that writes
// this file.
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::env::Env;
use crate::runtime::{runtime_root, tighten_private, random_hex};

/// One published agent: what the desktop user configured in Settings › Agents.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublishedAgent {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
}

/// Keep the file small and its shape boring: an attacker who can write it owns
/// the host anyway, but a malformed or truncated publish must never put a
/// half-built entry in front of the resolver.
const MAX_BYTES: usize = 64 * 1024;
const MAX_AGENTS: usize = 32;
const MAX_FIELD: usize = 1024;

fn file(env: &Env) -> Result<PathBuf, String> {
    Ok(runtime_root(env)?.join("acp-agents.json"))
}

/// An id becomes an audit target and a map key; keep it a plain token. The
/// desktop's own ids are `acp-N` and catalog ids like `cli-claude-code`, with
/// `~` separating an account suffix.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.~".contains(&b))
}

fn check(agents: &[PublishedAgent]) -> Result<(), String> {
    if agents.len() > MAX_AGENTS {
        return Err(format!("more than {MAX_AGENTS} agents"));
    }
    for a in agents {
        if !valid_id(&a.id) {
            return Err(format!("bad agent id {:?}", a.id));
        }
        if a.name.trim().is_empty() || a.name.len() > MAX_FIELD {
            return Err(format!("bad agent name for {}", a.id));
        }
        if a.command.trim().is_empty() || a.command.len() > MAX_FIELD {
            return Err(format!("agent {} has no command", a.id));
        }
        if a.args.iter().any(|arg| arg.len() > MAX_FIELD) {
            return Err(format!("agent {} has an oversized argument", a.id));
        }
        if agents.iter().filter(|b| b.id == a.id).count() > 1 {
            return Err(format!("duplicate agent id {}", a.id));
        }
    }
    Ok(())
}

/// Replace the published list. `json` is the desktop's own serialization of
/// its Settings entries; it is validated strictly and rewritten canonically.
pub fn write_acp_agents(env: &Env, json: &str) -> Result<(), String> {
    if json.len() > MAX_BYTES {
        return Err("agent list too large".into());
    }
    let agents: Vec<PublishedAgent> = serde_json::from_str(json).map_err(|e| e.to_string())?;
    check(&agents)?;
    let file = file(env)?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Temp + rename, owner-only: half a file would break every web start, and
    // the command lines are nobody else's business.
    let tmp = file.with_extension(format!("tmp-{}", random_hex(4)));
    let body = serde_json::to_string_pretty(&agents).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    tighten_private(&tmp);
    std::fs::rename(&tmp, &file).map_err(|e| e.to_string())
}

/// The published list, or empty when nothing was published (or it no longer
/// validates — a file this process would refuse to write is refused on read
/// too, rather than resolved against).
pub fn read_acp_agents(env: &Env) -> Vec<PublishedAgent> {
    let Ok(file) = file(env) else {
        return Vec::new();
    };
    let Ok(body) = std::fs::read_to_string(&file) else {
        return Vec::new();
    };
    if body.len() > MAX_BYTES {
        return Vec::new();
    }
    match serde_json::from_str::<Vec<PublishedAgent>>(&body) {
        Ok(agents) if check(&agents).is_ok() => agents,
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Env;

    fn env(name: &str) -> Env {
        let dir = std::env::temp_dir().join(format!("acpagents-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Env::new(dir.clone(), dir.join("res"), None, "0.0.0".into())
    }

    #[test]
    fn a_published_list_round_trips() {
        let env = env("roundtrip");
        let json = r#"[{"id":"cli-claude-code","name":"Claude Code","command":"npx","args":["@agentclientprotocol/claude-agent-acp"]}]"#;
        write_acp_agents(&env, json).unwrap();
        let agents = read_acp_agents(&env);
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, "cli-claude-code");
        assert_eq!(agents[0].command, "npx");
        assert_eq!(agents[0].args, vec!["@agentclientprotocol/claude-agent-acp"]);
    }

    #[test]
    fn nothing_published_reads_empty() {
        let env = env("empty");
        assert!(read_acp_agents(&env).is_empty());
    }

    #[test]
    fn bad_lists_are_refused() {
        let env = env("bad");
        // Not an array.
        assert!(write_acp_agents(&env, r#"{"id":"x"}"#).is_err());
        // Empty command: an entry the resolver could never start.
        assert!(write_acp_agents(&env, r#"[{"id":"a","name":"A","command":"  "}]"#).is_err());
        // An id with a path separator must never become a map key or target.
        assert!(write_acp_agents(&env, r#"[{"id":"../x","name":"A","command":"a"}]"#).is_err());
        // Duplicate ids: first-match resolution plus duplicates is a confusion vector.
        assert!(write_acp_agents(
            &env,
            r#"[{"id":"a","name":"A","command":"a"},{"id":"a","name":"B","command":"b"}]"#
        )
        .is_err());
        assert!(read_acp_agents(&env).is_empty());
    }

    #[test]
    fn an_account_suffixed_catalog_id_is_valid() {
        let env = env("suffix");
        let json = r#"[{"id":"cli-claude-code~a1b2c3","name":"Claude Code","command":"npx","args":[]}]"#;
        write_acp_agents(&env, json).unwrap();
        assert_eq!(read_acp_agents(&env).len(), 1);
    }
}
