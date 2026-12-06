# Installing Nexus AI on macOS

These steps cover macOS 12 Monterey and newer on Apple Silicon (M1–M4) and Intel Macs. Everything is installed for your user account only. Nothing needs `sudo`.

## 1. Get the code

```bash
git clone https://github.com/lenodrips-create/conclave.git ~/nexus-ai
cd ~/nexus-ai
```

(If `git` is missing, macOS offers to install the Command Line Tools the first time you run it. Accept that.)

## 2. Run the installer

```bash
chmod +x install.sh
./install.sh
```

The installer is interactive and **asks before every change** to your system:

| Step | What it does | Asks first? |
|---|---|---|
| System | macOS version, Apple Silicon / Intel (and Rosetta), memory, shell, terminal | no (read-only) |
| Dependencies | checks Node ≥ 18.17, Python ≥ 3.9 (with sqlite3 and venv), Rust ≥ 1.74 | — |
| Missing tools | offers `brew install node` / `python` / `rust` | **yes**, per tool |
| AI CLIs | lists installed CLIs and how to add others | no (read-only) |
| Build | `cargo build --release`, `npm ci`, `npm run build`, creates `.venv` | no (only inside this folder) |
| Data | creates `~/.nexus/` and a default `config.json` | no |
| Command | links `~/.local/bin/nexus` | **yes** |
| PATH | adds a marked block to `~/.zshrc` (or `~/.bash_profile`) | **yes** |
| Doctor | runs diagnostics | no |

The installer **never**:
- runs `sudo`, or runs as root;
- installs Homebrew (Homebrew is optional: for Node and Rust it prints non-Homebrew steps instead);
- installs npm packages globally;
- installs AI CLIs or logs in to anything for you.

Flags:
- `--yes` accepts every prompt (useful for re-installs).
- `--no-path` leaves your shell files alone.

## 3. Open a new Terminal window

…or run `source ~/.zshrc`. Then:

```bash
nexus doctor
nexus providers
```

- `nexus doctor`: should end with "No problems found."
- `nexus providers`: shows which AI CLIs are ready

## 4. Connect at least one AI subscription

Install and log in to any of these with your own account (see [PROVIDERS.md](PROVIDERS.md)):

```bash
# Claude (Pro / Max)
npm install -g @anthropic-ai/claude-code
claude

# ChatGPT (Plus / Pro / Team) via Codex CLI
brew install codex
codex login

# Google account via Gemini CLI
brew install gemini-cli
gemini

# Optional: fully local models
brew install ollama && ollama pull llama3.2
```

- `npm install -g @anthropic-ai/claude-code`: or: brew install --cask claude-code
- `claude`: then /login
- `brew install codex`: or: npm install -g @openai/codex
- `codex login`: choose "Sign in with ChatGPT"
- `brew install gemini-cli`: or: npm install -g @google/gemini-cli
- `gemini`: choose "Login with Google"

Run `nexus providers` again: ready providers show a green ●.

## 5. Start

```bash
cd ~/code/my-project
nexus
```

## Manual installation (without the installer)

```bash
cargo build --release --manifest-path rust/Cargo.toml
npm ci && npm run build
python3 -m venv .venv
python3 python/service.py --selftest
mkdir -p ~/.local/bin && ln -sf "$PWD/bin/nexus" ~/.local/bin/nexus
nexus config reset --yes
```

## Updating

```bash
cd ~/nexus-ai && git pull && ./install.sh --yes --no-path
```

Your `~/.nexus` data and configuration are kept.

## Uninstalling

```bash
nexus uninstall
nexus uninstall --purge
```

- `nexus uninstall`: asks before each step
- `nexus uninstall --purge`: also deletes ~/.nexus (memory, backups, reports)

