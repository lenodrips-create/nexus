#!/bin/bash
# Nexus AI installer for macOS (Apple Silicon and Intel). Also works on Linux
# for development. Installs nothing without asking and never uses sudo.
#
#   ./install.sh            interactive install
#   ./install.sh --yes      approve every (non-privileged) step automatically
#   ./install.sh --no-path  do not offer to edit your shell startup file
set -u

ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/scripts/lib.sh"

NO_PATH=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) export NEXUS_ASSUME_YES=1 ;;
    --no-path) NO_PATH=1 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 64 ;;
  esac
done

if [ "$(id -u)" = "0" ] && [ "${NEXUS_ALLOW_ROOT:-}" != "1" ]; then
  echo "Please run the installer as your normal user, not as root/sudo." >&2
  echo "(Inside a disposable container or CI job you may set NEXUS_ALLOW_ROOT=1.)" >&2
  exit 1
fi

nx_extend_path
printf '%sNEXUS AI%s installer\n' "$C_BOLD" "$C_RESET"
printf '%s%s%s\n' "$C_DIM" "Installs into $ROOT (project-local; no global npm packages)." "$C_RESET"

# ------------------------------------------------------------------ system
nx_title "1. System"
OS=$(nx_os); ARCH=$(nx_arch)
if nx_is_macos; then
  nx_ok "macOS $(nx_macos_version) on $ARCH"
  if nx_rosetta; then nx_warn "this shell runs under Rosetta (x86_64 emulation); a native arm64 Terminal is faster"; fi
else
  nx_warn "$OS detected. Nexus targets macOS Terminal.app; continuing for development use."
fi
MEM=$(nx_mem_bytes); nx_ok "memory: $((MEM / 1024 / 1024 / 1024)) GB"
nx_ok "shell: ${SHELL:-unknown}"
BREW=$(nx_find_brew || true)
if [ -n "$BREW" ]; then nx_ok "Homebrew: $BREW"; else nx_info "Homebrew not found (only needed to install missing tools)"; fi

# ------------------------------------------------------------ dependencies
nx_title "2. Dependencies"
MISSING=""

check_node() {
  if command -v node >/dev/null 2>&1; then
    local v; v=$(nx_extract_version "$(node --version)")
    if nx_version_ge "$v" 18.17; then nx_ok "Node.js $v"; return 0; fi
    nx_fail "Node.js $v is too old (need 18.17 or newer)"
  else
    nx_fail "Node.js not found — runs the orchestrator and terminal interface"
  fi
  return 1
}
check_python() {
  if command -v python3 >/dev/null 2>&1; then
    local v; v=$(nx_extract_version "$(python3 --version 2>&1)")
    if ! nx_version_ge "$v" 3.9; then nx_fail "Python $v is too old (need 3.9+)"; return 1; fi
    if ! python3 -c 'import sqlite3, venv' >/dev/null 2>&1; then nx_fail "Python $v lacks the sqlite3/venv modules"; return 1; fi
    nx_ok "Python $v (sqlite3 $(python3 -c 'import sqlite3; print(sqlite3.sqlite_version)'))"
    return 0
  fi
  nx_fail "python3 not found — runs memory, analysis and context compression"
  return 1
}
check_rust() {
  if command -v cargo >/dev/null 2>&1; then
    local v; v=$(nx_extract_version "$(rustc --version 2>/dev/null)")
    if nx_version_ge "$v" 1.74; then nx_ok "Rust $v"; return 0; fi
    nx_fail "Rust $v is too old (need 1.74+; run: rustup update)"
  else
    nx_fail "Rust/Cargo not found — builds the subprocess, search and system-stats core"
  fi
  return 1
}

check_node || MISSING="$MISSING node"
command -v npm >/dev/null 2>&1 && nx_ok "npm $(npm --version)" || MISSING="$MISSING node"
check_python || MISSING="$MISSING python"
check_rust || MISSING="$MISSING rust"
command -v git >/dev/null 2>&1 && nx_ok "git $(nx_extract_version "$(git --version)")" || nx_info "git not found (optional)"

install_with_brew() {
  local formula=$1 why=$2
  if [ -z "$BREW" ]; then
    nx_hint "Homebrew is not installed. You do not need it: see the no-Homebrew steps below."
    return 1
  fi
  if nx_confirm "Install $formula with Homebrew ($why)?" n; then
    "$BREW" install "$formula" && return 0
    nx_fail "brew install $formula failed"
  fi
  return 1
}

for dep in $(echo "$MISSING" | tr ' ' '\n' | sort -u); do
  case "$dep" in
    node) install_with_brew node "JavaScript runtime for the Nexus CLI" || nx_hint "Node.js without Homebrew: download the installer from https://nodejs.org, then run ./install.sh again" ;;
    python) nx_is_macos && nx_hint "macOS: 'xcode-select --install' also provides python3 3.9"; install_with_brew python "Python 3 for memory and analysis" ;;
    rust) install_with_brew rust "compiler for the Nexus performance core" || {
      nx_hint "Rust without Homebrew (official installer). Run these two commands, one at a time, then ./install.sh again:"
      nx_hint "  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y"
      nx_hint "  source \"\$HOME/.cargo/env\""
    } ;;
  esac
done
nx_extend_path
FAILED=0
check_node >/dev/null || FAILED=1
check_python >/dev/null || FAILED=1
check_rust >/dev/null || FAILED=1
if [ $FAILED = 1 ]; then
  nx_fail "Required tools are still missing, so the nexus command was NOT installed yet. Install them (hints above) and run ./install.sh again from this folder."
  exit 1
fi

nx_title "3. AI command-line tools (your existing subscriptions)"
FOUND_AI=0
for cli in claude codex gemini copilot ollama; do
  if command -v "$cli" >/dev/null 2>&1; then nx_ok "$cli found"; FOUND_AI=1; else nx_info "$cli not installed"; fi
done
if [ $FOUND_AI = 0 ]; then
  nx_warn "No supported AI CLI found. Install at least one, e.g.:"
  nx_hint "Claude Code:  npm install -g @anthropic-ai/claude-code   (then run 'claude' and log in)"
  nx_hint "Codex CLI:    npm install -g @openai/codex             (then 'codex login')"
  nx_hint "Gemini CLI:   npm install -g @google/gemini-cli        (then run 'gemini', Login with Google)"
  nx_hint "Ollama:       brew install ollama                      (local, free)"
fi

# ------------------------------------------------------------------ build
nx_title "4. Building"
cd "$ROOT" || exit 1
printf '  %s·%s compiling the Rust core (first build takes a minute)...\n' "$C_DIM" "$C_RESET"
if cargo build --release --quiet --manifest-path rust/Cargo.toml; then nx_ok "rust/target/release/nexus-core"; else nx_fail "Rust build failed"; exit 1; fi

printf '  %s·%s installing TypeScript build tools locally (node_modules)...\n' "$C_DIM" "$C_RESET"
if [ -f package-lock.json ]; then NPM_CMD="ci"; else NPM_CMD="install"; fi
if npm "$NPM_CMD" --no-audit --no-fund --loglevel=error >/dev/null; then nx_ok "npm $NPM_CMD"; else nx_fail "npm $NPM_CMD failed"; exit 1; fi
if npm run --silent build >/dev/null; then nx_ok "TypeScript compiled to dist/"; else nx_fail "TypeScript build failed (run: npm run build)"; exit 1; fi

printf '  %s·%s creating isolated Python environment (.venv)...\n' "$C_DIM" "$C_RESET"
if [ ! -x .venv/bin/python3 ]; then python3 -m venv .venv || { nx_fail "python3 -m venv failed"; exit 1; }; fi
if .venv/bin/python3 python/service.py --selftest >/dev/null; then nx_ok "Python service self-test (stdlib only, nothing to pip install)"; else nx_fail "Python self-test failed"; exit 1; fi

chmod +x bin/nexus scripts/*.sh install.sh 2>/dev/null

# ---------------------------------------------------------------- configure
nx_title "5. Configuration"
NEXUS_HOME="${NEXUS_HOME:-$HOME/.nexus}"
for d in "$NEXUS_HOME" "$NEXUS_HOME/backups" "$NEXUS_HOME/reports" "$NEXUS_HOME/logs" "$NEXUS_HOME/run"; do
  mkdir -p "$d" && chmod 700 "$d"
done
nx_ok "data directory: $NEXUS_HOME"
if [ -f "$NEXUS_HOME/config.json" ]; then
  nx_ok "keeping existing $NEXUS_HOME/config.json"
else
  "$ROOT/bin/nexus" config reset --yes >/dev/null && nx_ok "wrote default $NEXUS_HOME/config.json"
fi

# ------------------------------------------------------------------ command
nx_title "6. The 'nexus' command"
BIN_DIR="$HOME/.local/bin"
LINK="$BIN_DIR/nexus"
if [ -L "$LINK" ] && [ "$(readlink "$LINK")" = "$ROOT/bin/nexus" ]; then
  nx_ok "$LINK already points to this install"
elif nx_confirm "Create $LINK -> $ROOT/bin/nexus ?" y; then
  mkdir -p "$BIN_DIR"
  if [ -e "$LINK" ] && [ ! -L "$LINK" ]; then nx_fail "$LINK exists and is not a symlink; leaving it alone"; else ln -sf "$ROOT/bin/nexus" "$LINK" && nx_ok "linked $LINK"; fi
else
  nx_info "skipped; you can run $ROOT/bin/nexus directly"
fi
case ":$PATH:" in
  *":$BIN_DIR:"*) nx_ok "$BIN_DIR is on your PATH" ;;
  *)
    RC=$(nx_shell_rc)
    if [ $NO_PATH = 1 ]; then
      nx_info "add $BIN_DIR to PATH yourself (--no-path given)"
    elif grep -q "$NX_MARK_BEGIN" "$RC" 2>/dev/null; then
      nx_ok "$RC already adds $BIN_DIR (open a new Terminal window)"
    elif nx_confirm "Add $BIN_DIR to PATH in $RC ?" y; then
      printf '\n%s\nexport PATH="$HOME/.local/bin:$PATH"\n%s\n' "$NX_MARK_BEGIN" "$NX_MARK_END" >> "$RC"
      nx_ok "updated $RC — open a new Terminal window (or run: source $RC)"
    else
      nx_info "not changed; add this line to $RC: export PATH=\"\$HOME/.local/bin:\$PATH\""
    fi
    ;;
esac

# ---------------------------------------------------------------- diagnose
nx_title "7. Diagnostics"
/bin/bash "$ROOT/scripts/doctor.sh" --quick || nx_warn "doctor reported problems (see above)"

printf '\n%sDone.%s Next steps:\n' "$C_BOLD" "$C_RESET"
printf '  nexus providers     # check which AI subscriptions are ready\n'
printf '  nexus               # start the interactive session in the current folder\n'
printf '  nexus team "Build a responsive portfolio website"\n'
