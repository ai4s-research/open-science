# Open Science terminal integration (see terminal_env.rs). A login shell reads
# .zprofile from $ZDOTDIR, still this folder: run the user's own, with their
# ZDOTDIR, as zsh would have. Homebrew and most installers put PATH here.
if [[ -n ${__osd_user_zdotdir+x} ]]; then
  ZDOTDIR=$__osd_user_zdotdir
else
  unset ZDOTDIR
fi
[[ -f ${ZDOTDIR:-$HOME}/.zprofile ]] && builtin source "${ZDOTDIR:-$HOME}/.zprofile"
# Their .zprofile may move ZDOTDIR too; remember what it ended as.
if [[ -n ${ZDOTDIR+x} ]]; then
  __osd_user_zdotdir=$ZDOTDIR
else
  unset __osd_user_zdotdir
fi
ZDOTDIR=$__osd_wrapper
