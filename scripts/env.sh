#!/bin/bash
# Environment configuration for Nexus, sourced by bin/nexus.
# Sets NEXUS_ROOT, NEXUS_HOME, NEXUS_NODE and NEXUS_PYTHON, and loads optional
# non-secret settings from ~/.nexus/env (KEY=VALUE lines, e.g. NEXUS_HOME=...).
# Never put API keys in that file: Nexus does not need any.

: "${NEXUS_ROOT:?NEXUS_ROOT must be set before sourcing env.sh}"
NEXUS_HOME="${NEXUS_HOME:-$HOME/.nexus}"

if [ -f "$NEXUS_HOME/env" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    key=${line%%=*}
    val=${line#*=}
    case "$key" in
      NEXUS_HOME|NEXUS_NODE|NEXUS_PYTHON|NEXUS_CORE_BIN|NO_COLOR|EDITOR) export "$key=$val" ;;
      PATH) # extra folders to search (e.g. where an AI CLI is installed); prepended, never replaces PATH
        case "$val" in *'$'*|*'`'*) ;; *) PATH="$val:$PATH" ;; esac ;;
      *) ;; # only whitelisted keys are honoured
    esac
  done < "$NEXUS_HOME/env"
fi

# Terminal.app launched from Finder or a minimal shell may not have Homebrew on PATH.
for d in /opt/homebrew/bin /usr/local/bin; do
  case ":$PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && PATH="$PATH:$d" ;; esac
done
export PATH

if [ -z "${NEXUS_NODE:-}" ]; then
  NEXUS_NODE=$(command -v node 2>/dev/null || true)
  if [ -z "$NEXUS_NODE" ]; then
    for n in /opt/homebrew/bin/node /usr/local/bin/node; do [ -x "$n" ] && { NEXUS_NODE=$n; break; }; done
  fi
fi
if [ -z "${NEXUS_NODE:-}" ]; then
  echo "nexus: Node.js was not found. Install it (brew install node) and re-run ./install.sh" >&2
  exit 1
fi

if [ -z "${NEXUS_PYTHON:-}" ] && [ -x "$NEXUS_ROOT/.venv/bin/python3" ]; then
  NEXUS_PYTHON="$NEXUS_ROOT/.venv/bin/python3"
fi

export NEXUS_HOME NEXUS_NODE
[ -n "${NEXUS_PYTHON:-}" ] && export NEXUS_PYTHON
true
