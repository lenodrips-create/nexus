#!/bin/bash
# Shared helpers for the Nexus install / doctor / uninstall scripts.
# Written for the Bash 3.2 that ships with macOS: no associative arrays,
# no ${var,,}, no mapfile, no GNU-only flags.

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != "dumb" ]; then
  C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'; C_RED=$'\033[31m'; C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'; C_CYAN=$'\033[36m'; C_RESET=$'\033[0m'
else
  C_BOLD=''; C_DIM=''; C_RED=''; C_GREEN=''; C_YELLOW=''; C_CYAN=''; C_RESET=''
fi

nx_title() { printf '\n%s%s%s\n' "$C_BOLD" "$1" "$C_RESET"; }
nx_ok()    { printf '  %s✓%s %s\n' "$C_GREEN" "$C_RESET" "$1"; }
nx_warn()  { printf '  %s!%s %s\n' "$C_YELLOW" "$C_RESET" "$1"; }
nx_fail()  { printf '  %s✗%s %s\n' "$C_RED" "$C_RESET" "$1"; }
nx_info()  { printf '  %s·%s %s\n' "$C_DIM" "$C_RESET" "$1"; }
nx_hint()  { printf '    %s%s%s\n' "$C_DIM" "$1" "$C_RESET"; }

# nx_confirm "Question" [default y|n]  -> 0 for yes.
# NEXUS_ASSUME_YES=1 (set by --yes) approves; without a terminal the default is "no".
nx_confirm() {
  local q=$1 def=${2:-n} ans
  if [ "${NEXUS_ASSUME_YES:-0}" = "1" ]; then printf '  %s? %s [auto-approved by --yes]\n' "$C_CYAN" "$q$C_RESET"; return 0; fi
  if [ ! -t 0 ]; then return 1; fi
  if [ "$def" = "y" ]; then printf '  %s?%s %s [Y/n] ' "$C_CYAN" "$C_RESET" "$q"; else printf '  %s?%s %s [y/N] ' "$C_CYAN" "$C_RESET" "$q"; fi
  read -r ans || ans=""
  [ -z "$ans" ] && ans=$def
  case "$ans" in [Yy]|[Yy][Ee][Ss]) return 0 ;; *) return 1 ;; esac
}

# nx_version_ge 3.10.2 3.9  -> true when $1 >= $2 (numeric, dotted)
nx_version_ge() {
  local a=$1 b=$2 i x y
  local IFS=.
  set -- $a; local a1=${1:-0} a2=${2:-0} a3=${3:-0}
  set -- $b; local b1=${1:-0} b2=${2:-0} b3=${3:-0}
  for i in 1 2 3; do
    eval "x=\$a$i; y=\$b$i"
    x=${x%%[!0-9]*}; y=${y%%[!0-9]*}
    x=${x:-0}; y=${y:-0}
    if [ "$x" -gt "$y" ]; then return 0; fi
    if [ "$x" -lt "$y" ]; then return 1; fi
  done
  return 0
}

nx_extract_version() { echo "$1" | grep -Eo '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1; }

nx_os() { uname -s; }
nx_arch() { uname -m; }
nx_is_macos() { [ "$(uname -s)" = "Darwin" ]; }

nx_macos_version() { if nx_is_macos; then sw_vers -productVersion 2>/dev/null; else echo ""; fi; }

nx_mem_bytes() {
  if nx_is_macos; then sysctl -n hw.memsize 2>/dev/null
  elif [ -r /proc/meminfo ]; then awk '/MemTotal/ {print $2 * 1024}' /proc/meminfo
  else echo 0; fi
}

nx_rosetta() { nx_is_macos && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = "1" ]; }

nx_find_brew() {
  if command -v brew >/dev/null 2>&1; then command -v brew; return 0; fi
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [ -x "$b" ] && { echo "$b"; return 0; }; done
  return 1
}

# Add common install locations so freshly installed tools are found.
nx_extend_path() {
  for d in /opt/homebrew/bin /usr/local/bin "$HOME/.cargo/bin" "$HOME/.local/bin"; do
    case ":$PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && PATH="$PATH:$d" ;; esac
  done
  export PATH
}

nx_shell_rc() {
  case "$(basename "${SHELL:-/bin/zsh}")" in
    zsh) echo "$HOME/.zshrc" ;;
    bash) if nx_is_macos; then echo "$HOME/.bash_profile"; else echo "$HOME/.bashrc"; fi ;;
    *) echo "$HOME/.profile" ;;
  esac
}

NX_MARK_BEGIN='# >>> nexus-ai >>>'
NX_MARK_END='# <<< nexus-ai <<<'
