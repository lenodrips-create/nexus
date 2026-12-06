#!/bin/bash
# nexus doctor — diagnose the Nexus installation and environment.
#   doctor.sh          full report
#   doctor.sh --quick  skip provider login checks (used by the installer)
set -u
ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/scripts/lib.sh"
QUICK=0
[ "${1:-}" = "--quick" ] && QUICK=1
PROBLEMS=0
problem() { nx_fail "$1"; [ -n "${2:-}" ] && nx_hint "$2"; PROBLEMS=$((PROBLEMS + 1)); }
nx_extend_path
NEXUS_HOME="${NEXUS_HOME:-$HOME/.nexus}"

nx_title "System"
if nx_is_macos; then
  nx_ok "macOS $(nx_macos_version) ($(sysctl -n machdep.cpu.brand_string 2>/dev/null || nx_arch))"
  nx_rosetta && nx_warn "running under Rosetta translation"
else
  nx_info "$(nx_os) $(uname -r) — Nexus is designed for macOS; Linux works for development"
fi
nx_ok "architecture: $(nx_arch)"
nx_ok "memory: $(( $(nx_mem_bytes) / 1024 / 1024 / 1024 )) GB"
nx_ok "login shell: ${SHELL:-unknown}; this script runs bash ${BASH_VERSION}"
nx_ok "terminal: ${TERM_PROGRAM:-unknown} (TERM=${TERM:-unset}, colours: $(tput colors 2>/dev/null || echo '?'), LANG=${LANG:-unset})"
case "${LANG:-}${LC_ALL:-}" in *UTF-8*|*utf8*|*UTF8*) ;; *) nx_warn "locale is not UTF-8; Nexus will use ASCII symbols" ;; esac
BREW=$(nx_find_brew || true)
if [ -n "$BREW" ]; then nx_ok "Homebrew $(nx_extract_version "$("$BREW" --version 2>/dev/null | head -n 1)")"; else nx_info "Homebrew not installed"; fi

nx_title "Toolchain"
if command -v node >/dev/null 2>&1; then
  v=$(nx_extract_version "$(node --version)")
  nx_version_ge "$v" 18.17 && nx_ok "Node.js $v ($(command -v node))" || problem "Node.js $v is older than 18.17" "brew upgrade node"
else problem "Node.js not found" "brew install node"; fi
if command -v python3 >/dev/null 2>&1; then
  v=$(nx_extract_version "$(python3 --version 2>&1)")
  nx_version_ge "$v" 3.9 && nx_ok "Python $v" || problem "Python $v is older than 3.9" "brew install python"
else problem "python3 not found" "xcode-select --install  or  brew install python"; fi
if command -v cargo >/dev/null 2>&1; then nx_ok "Rust $(nx_extract_version "$(rustc --version 2>/dev/null)")"; else nx_info "Rust not on PATH (only needed to rebuild the core)"; fi

nx_title "Nexus build"
[ -f "$ROOT/dist/src/cli/main.js" ] && nx_ok "TypeScript build (dist/)" || problem "TypeScript build missing" "cd $ROOT && npm install && npm run build"
CORE="$ROOT/rust/target/release/nexus-core"
if [ -x "$CORE" ]; then
  if printf '{"id":1,"method":"ping"}\n' | "$CORE" 2>/dev/null | grep -q '"ok":true'; then
    nx_ok "Rust core responds ($("$CORE" --version))"
  else problem "Rust core does not respond to ping" "cd $ROOT && cargo build --release --manifest-path rust/Cargo.toml"; fi
else problem "Rust core not built (Nexus will fall back to a slower Node runner)" "cd $ROOT && cargo build --release --manifest-path rust/Cargo.toml"; fi
PY="$ROOT/.venv/bin/python3"; [ -x "$PY" ] || PY=python3
if out=$("$PY" "$ROOT/python/service.py" --selftest 2>&1); then
  nx_ok "Python service self-test ($out)"
  case "$out" in *'"fts": false'*) nx_warn "SQLite FTS5 unavailable: history search uses slower LIKE matching" ;; esac
else problem "Python service self-test failed: $out"; fi
[ -x "$ROOT/.venv/bin/python3" ] && nx_ok "isolated Python environment (.venv)" || nx_info ".venv not created; using system python3"

nx_title "Configuration and data"
if [ -f "$ROOT/dist/src/cli/main.js" ] && command -v node >/dev/null 2>&1; then
  if msg=$(node "$ROOT/dist/src/cli/main.js" config validate 2>&1); then nx_ok "$msg"; else problem "configuration invalid: $msg" "nexus config edit"; fi
fi
[ -d "$NEXUS_HOME" ] && nx_ok "data directory $NEXUS_HOME ($(du -sh "$NEXUS_HOME" 2>/dev/null | cut -f1))" || nx_info "$NEXUS_HOME will be created on first run"
if command -v nexus >/dev/null 2>&1; then nx_ok "'nexus' on PATH: $(command -v nexus)"; else nx_warn "'nexus' is not on PATH; run ./install.sh or use $ROOT/bin/nexus"; fi
for k in ANTHROPIC_API_KEY OPENAI_API_KEY CODEX_API_KEY GEMINI_API_KEY GOOGLE_API_KEY; do
  eval "val=\${$k:-}"
  [ -n "$val" ] && nx_warn "$k is set: Nexus strips it from AI CLI processes so your subscription login is used (no pay-per-token billing)"
done

nx_title "AI providers"
if [ $QUICK = 1 ]; then
  for cli in claude codex gemini copilot ollama; do
    command -v "$cli" >/dev/null 2>&1 && nx_ok "$cli: $(command -v "$cli")" || nx_info "$cli: not installed"
  done
  nx_info "run 'nexus providers' for login and subscription status"
else
  if command -v claude >/dev/null 2>&1; then
    st=$(claude auth status 2>/dev/null)
    case "$st" in
      *'"loggedIn": true'*|*'"loggedIn":true'*) nx_ok "Claude Code $(nx_extract_version "$(claude --version 2>/dev/null)") — logged in" ;;
      *) nx_warn "Claude Code installed but not logged in — run 'claude' and use /login" ;;
    esac
  else nx_info "Claude Code: not installed"; fi
  if command -v codex >/dev/null 2>&1; then
    st=$(codex login status 2>&1)
    case "$st" in
      *"Logged in using ChatGPT"*) nx_ok "Codex CLI — logged in with ChatGPT" ;;
      *"Logged in"*) nx_warn "Codex CLI — $st (API-key logins are disabled by default)" ;;
      *) nx_warn "Codex CLI installed but not logged in — run 'codex login'" ;;
    esac
  else nx_info "Codex CLI: not installed"; fi
  if command -v gemini >/dev/null 2>&1; then
    if [ -f "$HOME/.gemini/oauth_creds.json" ]; then nx_ok "Gemini CLI — Google login cached"; else nx_warn "Gemini CLI installed; no login cached. Google retired personal-account sign-in on 18 June 2026 (Code Assist Standard/Enterprise still work)"; fi
  else nx_info "Gemini CLI: not installed"; fi
  if command -v copilot >/dev/null 2>&1; then nx_ok "GitHub Copilot CLI installed"; else nx_info "Copilot CLI: not installed"; fi
  if command -v ollama >/dev/null 2>&1; then
    if ollama list >/dev/null 2>&1; then nx_ok "Ollama running ($(ollama list 2>/dev/null | tail -n +2 | wc -l | tr -d ' ') local models)"; else nx_warn "Ollama installed but not running"; fi
  else nx_info "Ollama: not installed (optional)"; fi
fi

echo
if [ $PROBLEMS -eq 0 ]; then printf '%sNo problems found.%s\n' "$C_GREEN" "$C_RESET"; exit 0; fi
printf '%s%d problem(s) found.%s See docs/TROUBLESHOOTING.md\n' "$C_RED" "$PROBLEMS" "$C_RESET"
exit 1
