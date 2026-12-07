# Open Science terminal integration (see terminal_env.rs), for zsh and bash,
# after the user's startup files: the accounts chosen in Settings → Agents, as
# Orca's terminals follow them (its claude-shell-function.ts and startup
# wrappers).
#
# Codex: the shell started with the chosen account's folder; it is kept over
# whatever the startup files set.
[[ -n ${OSD_CODEX_HOME-} ]] && export CODEX_HOME=$OSD_CODEX_HOME

# Claude Code: `claude` reads the choice at every start, so a switch reaches
# this terminal too. $OSD_AGENT_ACCOUNTS/claude.selected names the chosen
# account's folder (empty: Claude Code's own sign-in). A folder in
# CLAUDE_CONFIG_DIR that is neither the app's ($OSD_CLAUDE_INJECTED) nor the
# user's own ($OSD_CLAUDE_OWN) was set here on purpose, and wins. The own
# sign-in puts the user's own folder back. Only with a real `claude` and no
# `claude` function of the user's own (one an earlier version of this defined
# is replaced); an alias still reaches it, as `function` keeps the alias out
# of the definition.
__osd_claude_binary=$(unalias claude 2>/dev/null || :; command -v claude 2>/dev/null || :)
if [[ -n ${OSD_AGENT_ACCOUNTS-} && -n $__osd_claude_binary && -x $__osd_claude_binary ]] &&
  { ! typeset -f claude >/dev/null 2>&1 || typeset -f claude | command grep -q OSD_; }; then
  function claude {
    local home
    home=$(command cat -- "$OSD_AGENT_ACCOUNTS/claude.selected" 2>/dev/null)
    if [[ -n ${CLAUDE_CONFIG_DIR-} && $CLAUDE_CONFIG_DIR != "${OSD_CLAUDE_INJECTED-}" ]] &&
      [[ -z ${OSD_CLAUDE_OWN-} || ${CLAUDE_CONFIG_DIR%/} != "${OSD_CLAUDE_OWN%/}" ]]; then
      command claude "$@"
      return
    fi
    if [[ -z $home && -n ${CLAUDE_CONFIG_DIR-} && -n ${OSD_CLAUDE_OWN-} ]]; then
      command env -u OSD_CLAUDE_INJECTED CLAUDE_CONFIG_DIR="$OSD_CLAUDE_OWN" claude "$@"
      return
    fi
    if [[ -z $home ]]; then
      command env -u CLAUDE_CONFIG_DIR -u OSD_CLAUDE_INJECTED claude "$@"
      return
    fi
    # Not a full path: refuse rather than run as the wrong account.
    [[ $home == /* ]] || return 1
    # As the app makes it: an account's folder stays private.
    [[ -d $home ]] || command mkdir -p -m 700 -- "$home" 2>/dev/null
    command env CLAUDE_CONFIG_DIR="$home" OSD_CLAUDE_INJECTED="$home" claude "$@"
  }
fi
unset __osd_claude_binary
