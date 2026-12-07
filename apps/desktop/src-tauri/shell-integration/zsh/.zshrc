# Open Science terminal integration (see terminal_env.rs): run the user's
# .zshrc, then restore what they exported by hand before the app last closed,
# and keep recording it at every prompt.
if [[ -n ${__osd_user_zdotdir+x} ]]; then
  ZDOTDIR=$__osd_user_zdotdir
else
  unset ZDOTDIR
fi
# /etc/zshrc ran while ZDOTDIR still pointed at this folder: point what it
# derived from it back at the user's own.
[[ $HISTFILE == $__osd_wrapper/.zsh_history ]] && HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history
[[ -r ${ZDOTDIR:-$HOME}/.zkbd/${TERM}-${VENDOR} ]] && builtin source "${ZDOTDIR:-$HOME}/.zkbd/${TERM}-${VENDOR}"
unset __osd_wrapper __osd_user_zdotdir
[[ -f ${ZDOTDIR:-$HOME}/.zshrc ]] && builtin source "${ZDOTDIR:-$HOME}/.zshrc"

# `claude` and `codex` run as the account chosen in Settings → Agents. The shell
# started with that account's folder set (terminal_env.rs); these read the
# choice again at every start, so a switch made later reaches this terminal
# too: a file in $OSD_AGENT_ACCOUNTS names the folder, empty for the agent's own
# sign-in, which puts back the folder the app started with ($OSD_*_OWN). Kept:
# - a `claude` or `codex` function of the user's own, which wins;
# - a folder exported after the shell started (by hand, by the startup files,
#   or restored from before a relaunch), which is the user's choice here.
# An alias still reaches these: `function` keeps it out of the definition.
# `env -u` takes out what would pick another login.
if [[ -n $OSD_AGENT_ACCOUNTS ]] && ! typeset -f claude >/dev/null 2>&1; then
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
if [[ -n $OSD_AGENT_ACCOUNTS ]] && ! typeset -f codex >/dev/null 2>&1; then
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

# The environment as the startup files leave it. Only what differs from this
# is recorded: the startup files run again on every launch anyway.
typeset -gA __osd_env_base
() {
  local k
  for k in ${(k)parameters[(R)*export*]}; do __osd_env_base[$k]=${(P)k}; done
}
[[ -n $OSD_TERM_ENV_FILE && -r $OSD_TERM_ENV_FILE ]] && builtin source "$OSD_TERM_ENV_FILE"
typeset -g __osd_env_last=

__osd_env_save() {
  local status_=$? k out=
  [[ -n $OSD_TERM_ENV_FILE ]] || return $status_
  for k in ${(ok)parameters[(R)*export*]}; do
    case $k in PWD|OLDPWD|SHLVL|_|ZDOTDIR|OSD_TERM_ENV_FILE) continue ;; esac
    if (( ! ${+__osd_env_base[$k]} )) || [[ ${__osd_env_base[$k]} != "${(P)k}" ]]; then
      out+="export $k=${(q)${(P)k}}"$'\n'
    fi
  done
  for k in ${(ok)__osd_env_base}; do
    [[ ${parameters[$k]} == *export* ]] || out+="unset $k"$'\n'
  done
  if [[ $out != "$__osd_env_last" ]]; then
    if [[ -n $out ]]; then
      print -rn -- "$out" >| "$OSD_TERM_ENV_FILE.tmp" 2>/dev/null &&
        command mv -f "$OSD_TERM_ENV_FILE.tmp" "$OSD_TERM_ENV_FILE" 2>/dev/null
    else
      command rm -f "$OSD_TERM_ENV_FILE" 2>/dev/null
    fi
    __osd_env_last=$out
  fi
  return $status_
}
typeset -ga precmd_functions
precmd_functions+=(__osd_env_save)
