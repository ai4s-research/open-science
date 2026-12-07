# Open Science terminal integration (see terminal_env.rs), for zsh and bash:
# `claude` and `codex` run as the account chosen in Settings → Agents.
#
# A new shell started with that account's folder set, and with what these
# need: $OSD_AGENT_ACCOUNTS, the folder whose `claude.selected` and
# `codex.selected` name the chosen account's folder (empty: the agent's own
# sign-in), and $OSD_*_SET / $OSD_*_OWN, the folder it started with and the one
# the app had. The startup scripts source this. A shell from before is brought
# up to date by sourcing it with the accounts folder as $1 (the app types it
# when asked), taking the folder it has as both.
#
# The choice is read again at every start, so a switch made later reaches this
# terminal too. Kept:
# - a `claude` or `codex` function of the user's own, which wins;
# - a folder exported after the shell started (by hand, by the startup files,
#   or restored from before a relaunch), which is the user's choice here.
# An alias still reaches these: `function` keeps it out of the definition.
# `env -u` takes out what would pick another login.
if [[ -z ${OSD_AGENT_ACCOUNTS-} && -n ${1-} ]]; then
  OSD_AGENT_ACCOUNTS=$1
  OSD_CLAUDE_SET=${CLAUDE_CONFIG_DIR-} OSD_CLAUDE_OWN=${CLAUDE_CONFIG_DIR-}
  OSD_CODEX_SET=${CODEX_HOME-} OSD_CODEX_OWN=${CODEX_HOME-}
fi
# Not the user's own: none yet, or one an earlier version of this defined.
__osd_ours() {
  ! typeset -f "$1" >/dev/null 2>&1 || typeset -f "$1" | command grep -q OSD_
}
if [[ -n ${OSD_AGENT_ACCOUNTS-} ]] && __osd_ours claude; then
  function claude {
    local home
    if [[ ${CLAUDE_CONFIG_DIR-} != "${OSD_CLAUDE_SET-}" ]]; then
      command claude "$@"
      return
    fi
    home=$(command cat -- "$OSD_AGENT_ACCOUNTS/claude.selected" 2>/dev/null)
    if [[ $home == /* ]]; then
      command env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN \
        -u AWS_BEARER_TOKEN_BEDROCK CLAUDE_CONFIG_DIR="$home" claude "$@"
    elif [[ -n ${OSD_CLAUDE_OWN-} ]]; then
      command env CLAUDE_CONFIG_DIR="$OSD_CLAUDE_OWN" claude "$@"
    else
      command env -u CLAUDE_CONFIG_DIR claude "$@"
    fi
  }
fi
if [[ -n ${OSD_AGENT_ACCOUNTS-} ]] && __osd_ours codex; then
  function codex {
    local home
    if [[ ${CODEX_HOME-} != "${OSD_CODEX_SET-}" ]]; then
      command codex "$@"
      return
    fi
    home=$(command cat -- "$OSD_AGENT_ACCOUNTS/codex.selected" 2>/dev/null)
    if [[ $home == /* ]]; then
      command env -u OPENAI_API_KEY -u CODEX_API_KEY CODEX_HOME="$home" codex "$@"
    elif [[ -n ${OSD_CODEX_OWN-} ]]; then
      command env CODEX_HOME="$OSD_CODEX_OWN" codex "$@"
    else
      command env -u CODEX_HOME codex "$@"
    fi
  }
fi
unset -f __osd_ours
