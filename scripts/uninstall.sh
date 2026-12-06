#!/bin/bash
# Remove Nexus AI. Asks before deleting anything; never uses sudo.
#   uninstall.sh [--yes] [--purge]   --purge also deletes ~/.nexus (memory, backups, reports)
set -u
ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/scripts/lib.sh"
PURGE=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) export NEXUS_ASSUME_YES=1 ;;
    --purge) PURGE=1 ;;
    *) echo "unknown option: $arg" >&2; exit 64 ;;
  esac
done
NEXUS_HOME="${NEXUS_HOME:-$HOME/.nexus}"

printf '%sNEXUS AI%s uninstaller\n' "$C_BOLD" "$C_RESET"

LINK="$HOME/.local/bin/nexus"
if [ -L "$LINK" ]; then
  if [ "$(readlink "$LINK")" = "$ROOT/bin/nexus" ]; then rm -f "$LINK" && nx_ok "removed $LINK"
  else nx_info "$LINK points elsewhere ($(readlink "$LINK")); left alone"; fi
else
  nx_info "no $LINK symlink"
fi

for rc in "$HOME/.zshrc" "$HOME/.bash_profile" "$HOME/.bashrc" "$HOME/.profile"; do
  [ -f "$rc" ] || continue
  if grep -q "$NX_MARK_BEGIN" "$rc"; then
    if nx_confirm "Remove the Nexus PATH lines from $rc ?" y; then
      tmp="$rc.nexus-tmp.$$"
      awk -v b="$NX_MARK_BEGIN" -v e="$NX_MARK_END" '$0==b{skip=1;next} $0==e{skip=0;next} !skip' "$rc" > "$tmp" && cat "$tmp" > "$rc" && rm -f "$tmp"
      nx_ok "cleaned $rc"
    fi
  fi
done

# Stop running sessions first so nothing is writing to the database.
if [ -d "$NEXUS_HOME/run" ]; then
  for f in "$NEXUS_HOME"/run/*.json; do
    [ -f "$f" ] || continue
    pid=$(basename "$f" .json)
    kill -TERM "$pid" 2>/dev/null && nx_ok "stopped running session (pid $pid)"
    rm -f "$f"
  done
fi

if [ -d "$NEXUS_HOME" ]; then
  if [ $PURGE = 1 ] || nx_confirm "Delete $NEXUS_HOME (conversation memory, file backups, reports, config)? This cannot be undone." n; then
    rm -rf "$NEXUS_HOME" && nx_ok "deleted $NEXUS_HOME"
  else
    nx_info "kept $NEXUS_HOME"
  fi
fi

if nx_confirm "Delete build artifacts in $ROOT (node_modules, dist, rust/target, .venv)?" y; then
  rm -rf "$ROOT/node_modules" "$ROOT/dist" "$ROOT/rust/target" "$ROOT/.venv"
  nx_ok "build artifacts removed"
fi

printf '\nNexus has been uninstalled. The source folder %s was not deleted; remove it yourself if you no longer need it.\n' "$ROOT"
