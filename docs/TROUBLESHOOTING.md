# Troubleshooting

Start with:

```bash
nexus doctor
```

It checks your system, toolchain, the three built components, configuration, data directory, PATH, API-key environment variables and every AI CLI. Each problem is printed with a fix.

## Installation

**`nexus: command not found`**
Open a new Terminal window, or run `source ~/.zshrc`. Check that `~/.local/bin` is on your PATH: `echo $PATH | tr : '\n' | grep .local`. If you installed with `--no-path`, run `~/.local/bin/nexus` or add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc`.

**`Please run the installer as your normal user, not as root/sudo.`**
Don't use `sudo ./install.sh`. Nexus installs only into your home folder.

**Homebrew not found, or "Homebrew on macOS is only supported on Apple Silicon"**
You don't need Homebrew. Install Node.js from https://nodejs.org. Install Rust with the official installer, running these one at a time:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
```

```bash
source "$HOME/.cargo/env"
```

Then run `./install.sh` again from the Nexus folder. macOS already includes Python.

**`Required tools are still missing`**
The installer stops before linking `nexus`, which is why `nexus: command not found` follows. Install the tool it names (see above) and run `./install.sh` again from the Nexus folder.

**`no such file or directory` when running `./install.sh`**
You are in the wrong folder. Run `cd ~/nexus-ai` (or wherever you cloned it) first.

**Errors after pasting commands into Terminal**
zsh treats a pasted `#` comment as a command. Paste only the command, without any `# ...` text.

**`cargo build` fails on an old Rust**
Nexus needs Rust 1.74+. Run `rustup update` (or `brew upgrade rust`).

**Apple Silicon: binaries built under Rosetta**
If `nexus doctor` says the terminal runs under Rosetta, uncheck *Open using Rosetta* for Terminal in Finder → Get Info, then rerun `./install.sh`.

**`Python 3.x lacks sqlite3`**
Use the macOS system Python (`/usr/bin/python3`) or `brew install python`. Pyenv builds sometimes lack sqlite; rebuild them with sqlite headers.

## Providers

**`nexus providers` shows a CLI as "not installed" though it is**
Nexus searches your PATH plus `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `~/.volta/bin` and `~/.cargo/bin`. If your CLI lives elsewhere, add that folder to `PATH` in `~/.nexus/env`:

```
PATH=/path/to/folder
```

**"logged in using an API key, which is billed per use"**
Nexus won't bill API keys unless you opt in. Log in to the CLI with your subscription instead (`claude` → `/login`, `codex login` → *Sign in with ChatGPT*, `gemini` → *Login with Google*).

**`ANTHROPIC_API_KEY is set in your environment`**
This is a warning only. Nexus removes it from AI processes. Remove it from your shell profile if you never want pay-per-token billing anywhere.

**An agent shows *Limited***
Your subscription hit its usage limit. Nexus shows the reset time if the CLI reports it, and moves the work to another available agent. Wait for the reset, or add another provider so other agents can continue.

**A role I turned on does not appear, or Ctrl-R says it is busy**
Roles can only be changed while nothing is running. Wait for the run to finish (or `/cancel`), then press Ctrl-R again. `nexus roles` shows what is saved. A role whose AI is not ready uses the default AI instead, and Nexus says so.

**An agent shows *Stalled***
The CLI produced no output for `timeouts.stallSeconds`. If the silence continues, it is stopped automatically (at 3× that time, at least one extra minute later). Network trouble or a CLI waiting for interactive login are the usual causes. Run the CLI by itself once (e.g. `claude`) to check.

**Gemini says "This client is no longer supported for Gemini Code Assist for individuals"**
Google ended Gemini CLI sign-in for personal accounts on 18 June 2026 and points users to Antigravity. Nothing in Nexus can fix this. Use another provider (Claude Code, Codex, Copilot or Ollama), or a Gemini Code Assist Standard/Enterprise account. Nexus does not use Gemini API keys unless you set `providers.allowPaidApiKeys`, because they bill per use.

## Running

**The screen looks garbled**
Press Ctrl-L to redraw. Use a UTF-8 locale (`export LANG=en_US.UTF-8`) for box-drawing characters; otherwise Nexus falls back to ASCII. For a terminal without colour, `--no-color` or `NO_COLOR=1`. For logs or CI, `--plain`.

**"Approval needed but no terminal is available — declined"**
You piped Nexus' input or output. Approvals need a terminal. Run it interactively, or use `--read-only` for unattended reviews.

**A command an agent proposed was refused**
`sudo` and similar commands are always refused. Destructive commands always ask. Allowlist safe project commands with:
`nexus config set --project permissions.commandAllowlist '["npm test","make lint"]'`

**Undo changes made by a session**
`nexus rollback` (the latest session) or `nexus rollback <session-id>`. Backups are in `~/.nexus/backups/`.

**`nexus resume` says no session matches**
List sessions with `nexus history` and pass the full ID, or any unique part of it: the 6-character suffix (`d184a3` in `20261206-200851-d184a3`) is always enough. If a prefix matches several sessions, Nexus lists them and asks for more characters.

## Data

| Path | Contents |
|---|---|
| `~/.nexus/config.json` | settings |
| `~/.nexus/memory.db` | SQLite memory (mode 600) |
| `~/.nexus/backups/` | file backups per session |
| `~/.nexus/reports/` | Markdown report per run |
| `~/.nexus/logs/` | diagnostic logs |
| `~/.nexus/run/` | running-session markers (used by `nexus status` / `nexus stop`) |

To start completely fresh: `nexus uninstall --purge`, then `./install.sh`.

## Reporting a bug

Include the output of `nexus doctor` and `nexus providers --json`. Remove anything private before sharing. Nexus never prints keys, but your paths may be personal.
