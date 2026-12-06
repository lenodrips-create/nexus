<div align="center">

<img src="assets/logo.png" alt="Nexus" width="420">

### Collaborative Terminal Intelligence

A team of AI agents in your terminal, each with its own job and its own AI.

[![macOS](https://img.shields.io/badge/platform-macOS-1f10ff?style=flat-square)](#install-macos)
[![license](https://img.shields.io/badge/license-MIT-1f10ff?style=flat-square)](LICENSE)
[![roles](https://img.shields.io/badge/roles-25-1f10ff?style=flat-square)](docs/ROLES.md)
[![no API keys](https://img.shields.io/badge/API%20keys-not%20required-1f10ff?style=flat-square)](#ai-providers-your-subscriptions-no-api-billing)
[![docs](https://img.shields.io/badge/docs-read-1f10ff?style=flat-square)](docs/)

[Install](#install-macos) · [Roles](#roles-give-each-ai-a-job) · [Modes](#modes) · [Keyboard](#keyboard-interactive-interface) · [How to change roles](#how-to-change-roles)

</div>

---

Nexus AI is a native macOS terminal application where a team of AI agents plans, debates, writes code, reviews it and reports back, all inside Terminal.app (or iTerm2, Ghostty, kitty…). It is not a web app, not Electron and not a simulation: every agent turn is a real call to an AI command-line tool **you are already logged in to with your own subscription**.

```
 NEXUS AI                                                                         v1.0.0
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 SESSION my-app  │  MODE team  │  Idle  │  00:00:24  │  turns 4/40
 PROVIDERS 1 connected (claude)  │  CPU 2%  MEM 719 MB/16 GB  nexus 81 MB
 ARCHITECT      Idle                         DEVELOPER      Idle
 REVIEWER       Idle                         DEBUGGER       Idle
 SECURITY       Idle                         RESEARCHER     Idle
 PROJECT MGR    Idle
 All 7 agents run on the same underlying model (claude:default). They are separate
 role-prompted instances of one model, not independent AI models.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 [Project Manager] Writing the final report │ claude:default ✓
  The team finished the objective. The developer wrote the greeting, and the reviewer
  checked that it meets the constraints and approved it...
 ✓ Run COMPLETED — report saved to ~/.nexus/reports/20261206-200051-e86ebf.md
 TASKS (2/2 done) — Tab to focus, ↑↓ select, Enter expand
 ▸ ✓ t1         DEVELOPER  Write greeting
 ▸ ✓ t2         REVIEWER   Verify greeting
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 nexus >
```
*(A real screen captured from a pseudo-terminal running a team session with Claude Code.)*

## How it works, in one paragraph

You give Nexus an objective. A **Project Manager** agent breaks it into tasks with dependencies. **Architect, Developer, Reviewer, Debugger, Security Analyst and Researcher** agents work those tasks, in parallel where possible, and exchange structured messages: questions, challenges, reviews, votes and conflict flags. Every proposed file change is shown to you as a diff and only written after you approve it, and every file Nexus changes is backed up so a session can be rolled back. Finally, the PM writes a combined report. That report is honest: work is only marked *completed* when it actually succeeded.

## Requirements

| | |
|---|---|
| macOS | 12 Monterey or newer, Apple Silicon or Intel (Linux works for development) |
| Node.js | 18.17+ |
| Python | 3.9+ with sqlite3, which the macOS system Python has |
| Rust | 1.74+ to build the native core |
| An AI CLI | at least one of the providers below, logged in with your account |

No Docker, no VMs, no servers, and no API keys.

> **Intel Mac, or Homebrew won't install?** You don't need Homebrew. Get Node.js from [nodejs.org](https://nodejs.org) and Rust with the two commands in [Installing Rust without Homebrew](#installing-rust-without-homebrew). macOS already includes Python.

## Install (macOS)

Run each command on its own, one at a time, in Terminal. Copy only the command, not any text around it.

**1. Download Nexus into your home folder:**

```bash
git clone https://github.com/lenodrips-create/nexus.git ~/nexus-ai
```

**2. Go into that folder.** Every install command must be run from here, otherwise you get "no such file or directory":

```bash
cd ~/nexus-ai
```

**3. Run the installer:**

```bash
./install.sh
```

The installer:

1. Detects your Mac: macOS version, CPU architecture (including Rosetta), memory, shell, Homebrew, Node, Python, Rust and AI CLIs.
2. Lists anything missing and **asks before installing it** with Homebrew. It never runs `sudo`, never installs Homebrew itself and never installs npm packages globally.
3. Builds the Rust core (`cargo build --release`), the TypeScript app (`npm ci && npm run build`) and an isolated Python environment (`.venv`).
4. Creates `~/.nexus/` (config, memory database, backups, reports, logs).
5. Links `~/.local/bin/nexus` and, after asking, adds that folder to your PATH in `~/.zshrc` (or `~/.bash_profile`).
6. Runs `nexus doctor`.

**4. Open a new Terminal window**, then check that everything is ready:

```bash
nexus doctor
```

It should end with "No problems found." Then start Nexus in a project folder:

```bash
cd ~/my-project
```

```bash
nexus
```

Options: `./install.sh --yes` answers yes to every prompt, and `--no-path` leaves your shell startup files alone. See [docs/INSTALL-macOS.md](docs/INSTALL-macOS.md) for step-by-step details and manual installation.

### Installing Rust without Homebrew

If the installer says `Rust/Cargo not found` (common on Intel Macs, where Homebrew may refuse to install), install Rust with the official installer. Run these two commands one at a time:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
```

```bash
source "$HOME/.cargo/env"
```

Then run `./install.sh` again from `~/nexus-ai`.

### Update to the newest version

```bash
cd ~/nexus-ai
```

```bash
git pull
```

```bash
./install.sh --yes --no-path
```

### Something went wrong?

| What you see | What to do |
|---|---|
| `zsh: command not found: nexus` | The installer stopped before finishing, usually because a tool was missing. Run `./install.sh` again from `~/nexus-ai` and read the last lines. If it succeeded, open a **new** Terminal window. |
| `Required tools are still missing` | The installer lists which one. Rust: see above. Node: install from [nodejs.org](https://nodejs.org). Then run `./install.sh` again. |
| `Homebrew on macOS is only supported on Apple Silicon` | Skip Homebrew. Use the Rust commands above and nodejs.org for Node. |
| `no such file or directory` | You are in the wrong folder. Run `cd ~/nexus-ai` first. |
| `zsh: command not found: #` or errors after pasting | You pasted a comment line (starting with `#`). Paste only the command. |
| `No supported AI CLI found` | Install and log in to at least one, see [AI providers](#ai-providers-your-subscriptions-no-api-billing). |

More fixes are in [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## AI providers: your subscriptions, no API billing

Nexus drives the **official CLIs** of AI services. Each one authenticates with the login you already did in that CLI, using your existing plan.

| Provider | CLI | Log in with | Adapter status |
|---|---|---|---|
| Claude | `claude` (Claude Code) | `claude` → `/login` (Pro/Max) | integration-tested end-to-end |
| OpenAI | `codex` (Codex CLI) | `codex login` → ChatGPT account | flags and JSON events verified |
| Google | `gemini` (Gemini CLI) | Gemini Code Assist Standard/Enterprise accounts only. **Google ended Gemini CLI sign-in for personal accounts on 18 June 2026**, so it does not work for most people now | flags and JSON events verified, not integration-tested |
| GitHub | `copilot` (Copilot CLI) | `copilot` → `/login` | flags verified (optional) |
| Local | `ollama` | none (runs on your Mac) | flags verified (optional) |

What Nexus refuses to do:

- **No pay-per-token billing by accident.** `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` and similar variables are **removed** from the environment of every AI process, so the CLIs use your subscription login. A CLI that is logged in *only* with an API key is shown as unavailable. (You can opt in with `providers.allowPaidApiKeys`, but nothing ever falls back to it silently.)
- **No API keys required, no passwords stored, no browser cookies, no private endpoints, no browser automation, no rate-limit circumvention.** Web apps without an official CLI (ChatGPT web, Claude.ai web) are listed as *not supported*, with the reason.
- **Usage limits are surfaced, not dodged.** When a CLI reports a limit, the agent is marked *Limited*, you see the reset time, and its tasks move to another available agent.

## Roles: give each AI a job

Nexus has **25 roles** (Architect, Developer, Reviewer, Debugger, Security Analyst, Researcher, Project Manager, Frontend, Backend, Database, DevOps, QA Tester, Technical Writer, UX Designer, Performance, Accessibility, API Designer, Mobile, Data Analyst, ML Engineer, Refactoring, Release Manager, Product Owner, Compliance, Localization). Each role is one agent with its own AI. The first seven are on by default.

In the full-screen interface, press **Ctrl-R** to pick the roles. Space turns a role on or off, ←/→ chooses which AI it uses, Enter saves. From the command line:

```bash
nexus roles
nexus roles on frontend tester database
nexus roles set frontend codex
nexus roles only pm,frontend,backend,tester
```

<p align="center"><img src="assets/role-picker.png" alt="The role picker: 25 roles, each with its own AI" width="820"></p>
<p align="center"><em>The role picker (Ctrl-R), captured from a real terminal.</em></p>

Full guide: [docs/ROLES.md](docs/ROLES.md).

### Switch models

Each AI can run different models, and each role can have its own:

```bash
nexus models
```

```bash
nexus models set claude sonnet
```

```bash
nexus roles model reviewer opus
```

- `nexus models` shows every AI, the model it uses now, and the models you can switch to.
- `nexus models set <ai> <model>` changes the model for every role on that AI. `default` goes back.
- `nexus roles model <role> <model>` changes the model for one role only.
- `nexus models add <ai> <model>` remembers a model name so it is offered next time.

In the app, type **`!`** to switch models:

| Type | What it does |
|---|---|
| `!` | show every role's model and what it can switch to |
| `! reviewer opus` | one role uses `opus` |
| `! claude sonnet` | every role on Claude uses `sonnet` |
| `! sonnet` | the whole team (on the default AI) uses `sonnet` |
| `! reviewer default` | back to the default model |

Changes are saved. You can also press **Ctrl-R**, pick a role, then **m** for the next model or **t** to type one.

Nexus only lists model names the CLIs document (Claude: `opus`, `sonnet`, `fable`; Copilot: `auto`), the models actually installed in Ollama, and names you add. Codex documents no names, so type the one you want.

### Usage analysis

See how much each AI, model and role was used: turns, time, success rate, tokens and limit notices.

```bash
nexus usage
```

- `--days 7` for the last week, `--all` for everything, `--here` for this folder, `--session <id>` for one run, `--json` for raw numbers.
- In the app, type **`%`** for this session, `% all` for the last 30 days, or `% 7` for the last 7 days.
- Every report in `~/.nexus/reports/` ends with a usage table.

Token counts are exactly what each CLI reports (Claude Code and Codex do). Ollama and Copilot report none, so those are estimated at about 4 characters per token and marked with `~`. Claude also reports an API-equivalent dollar value; on a subscription that is not what you pay. Only counts and timings are stored, never what was said. `nexus usage reset` deletes them.

Agents may all share one provider, or you can mix them:

```bash
nexus team "Add OAuth login" --agent-provider reviewer=codex --agent-provider security=gemini
```

Nexus always tells you whether agents are **separate instances of the same model** or **genuinely different models** (see `nexus agents`).

## Modes

| Command | What happens |
|---|---|
| `nexus team "<objective>"` | PM plans tasks with dependencies; agents execute them in parallel, discuss, and report |
| `nexus debate "<question>"` | Agents take independent positions, critique each other, vote; similarity analysis measures consensus |
| `nexus develop "<objective>"` | 13 phases: requirements → design → plan (you approve) → implementation → tests → fix loop → review → security → final report |
| `nexus debug [dir] ["<issue>"]` | Reproduce, investigate (with fast code search), fix, verify |
| `nexus review [dir]` | Read-only: reviewer, security analyst and architect inspect the code (nothing is modified) |
| `nexus solo "<task>" --agent <role>` | One agent |
| `nexus parallel "<objective>"` | Independent tasks at once; duplicate work is detected and dropped |
| `nexus research "<question>"` | Researcher, architect and PM analyse and write a report |

Plain `nexus` opens the interactive interface. Type an objective and press Enter. Switch modes with `/team`, `/debate`, etc. Type `/help` for all commands.

## Commands

```
nexus                      interactive session          nexus history [list|show|search|export|delete]
nexus init [dir]           project config               nexus resume <session> [follow-up]
nexus start [dir]          interactive session          nexus rollback [session]
nexus providers [--json]   provider/login/billing       nexus config [show|get|set|edit|validate|reset]
nexus agents               team + model diversity       nexus doctor
nexus roles [on|off|set|model|only|reset]  pick the 25 roles and their AI
nexus models [set|add|remove]   switch the model each AI uses
nexus usage [--days N]     usage analysis by AI, model and role
nexus status               running sessions, resources  nexus stop [--all]
nexus help | --version                                  nexus uninstall
```

Useful flags: `--provider/-p`, `--model/-m`, `--agent-provider role=id`, `--agents a,b` (use exactly these roles), `--read-only`, `--auto-edit`, `--plain`, `--max-turns`, `--concurrency`, `--timeout`, `-C <dir>`, `--no-color`.

## Keyboard (interactive interface)

| Key | Action |
|---|---|
| Enter | run the objective / command |
| PgUp / PgDn, Shift-↑/↓ | scroll the conversation |
| ↑ / ↓ | input history |
| Ctrl-R or `/roles` | pick which of the 25 roles are on and which AI each uses (m / t to switch models) |
| `!` and `%` | switch models (`! reviewer opus`) · show usage analysis (`%`, `% all`) |
| Tab / Ctrl-T | focus / toggle the task list (↑↓ select, Enter expands a task) |
| Ctrl-C or `/cancel` | stop the current run; with nothing running, press twice to quit |
| Esc | leave the task list / skip a question |
| Ctrl-L | redraw · Ctrl-D quit |
| `y` / `n` / `a` | approve / decline / always-allow in approval dialogs |

The interface adapts to window resizes, honours `NO_COLOR` and `TERM=dumb`, uses ASCII when the locale is not UTF-8, and falls back to line output (`--plain`) when stdout is not a terminal.

## Safety model

- **Project-directory jail:** agents can only touch files inside the project. `..`, absolute paths and symlinks that lead outside are refused.
- **Diff previews and approvals:** every write or delete is shown as a unified diff and needs approval (or `--auto-edit` for edits only).
- **Backups and rollback:** each changed file is backed up under `~/.nexus/backups/<session>/`, and `nexus rollback` restores it.
- **Commands:** only allowlisted commands (tests, builds, `git status`…) run without asking. Installs, deletes, network pipes and system-configuration commands are flagged high-risk and always ask. **`sudo`, `su`, `doas` and disk-wiping commands are always refused.**
- **Credentials:** `.env`, keys, `.ssh`, `.aws` and similar files are never sent to an AI provider and need explicit approval to modify. Secrets are redacted before anything is stored in memory.
- **Untrusted data:** project files, command output and documents are given to agents inside `<untrusted-data>` tags, and agents are told never to follow instructions found there. AI output is stripped of terminal escape sequences before display.
- **AI CLIs run without their own tools:** Claude Code is called with `--tools ""`, Codex with `--sandbox read-only` and Gemini with `--approval-mode plan`. Only Nexus writes files, after your approval.
- **Read-only mode:** `--read-only` or `review` mode never writes or runs anything.

## Memory

Everything is stored locally in SQLite at `~/.nexus/memory.db`, readable only by you (mode 600). It holds sessions, messages, requirements, decisions, tasks, discoveries, file references and preferences, with full-text search. Long histories are compressed into summaries so prompts stay within budget. Use `nexus history search "<text>"`, `nexus history export <id> --format md`, `nexus history delete <id>` and `nexus resume <id>`.

## Architecture

| Language | Responsibility | Where |
|---|---|---|
| TypeScript | CLI, orchestration, agents, provider adapters, terminal UI, sessions | `src/` |
| Python (stdlib only) | memory (SQLite/FTS5), context compression, response parsing, proposal comparison and voting, duplicate detection, code analysis, file indexing, secret redaction | `python/` |
| Rust | process supervisor (process groups, streaming, timeouts, stall detection, bounded output, concurrency queue), system stats, parallel code search | `rust/` |
| Bash | install, uninstall, doctor, launcher, environment, approved-command runner | `install.sh`, `scripts/`, `bin/nexus` |

The three runtimes talk over JSON-lines on stdin/stdout. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Development

```bash
npm run build
npm run build:rust
npm test
npm run test:python
npm run test:rust
npm run test:all
npm run test:real
```

- `npm run build`: TypeScript
- `npm run build:rust`: Rust core
- `npm test`: TypeScript suite (uses a clearly labelled MOCK provider; never an AI)
- `npm run test:python`: Python unit tests
- `npm run test:rust`: Rust unit tests
- `npm run test:all`: everything
- `npm run test:real`: REAL integration test against your logged-in Claude Code CLI

The automated suites use `tests/fixtures/mock-agent.js`. It is a deterministic test double labelled **MOCK (test double — not an AI)** and is only available when `NEXUS_ENABLE_MOCK=1`; the app never offers it to users. `npm run test:real` exercises the real Claude Code CLI with your subscription.

## Documentation

- [docs/INSTALL-macOS.md](docs/INSTALL-macOS.md): installation in detail
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): every setting
- [docs/PROVIDERS.md](docs/PROVIDERS.md): how each AI CLI is invoked and detected
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md): common problems
- [docs/EXAMPLES.md](docs/EXAMPLES.md): example sessions
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/PROTOCOL.md](docs/PROTOCOL.md): internals

## Uninstall

```bash
nexus uninstall
nexus uninstall --purge
```

- `nexus uninstall`: asks before each step; keeps ~/.nexus unless you say so
- `nexus uninstall --purge`: also delete memory, backups and reports

## How to change roles

**In the interface (easiest):** run `nexus`, press **Ctrl-R**, then:

| Key | What it does |
|---|---|
| ↑ ↓ | move through the 25 roles |
| Space | turn the selected role on or off |
| ← → | choose which AI the role uses |
| m / t | next model / type a model name |
| Enter | save and go back |
| Esc | close without changing anything |

Roles can only be changed while nothing is running. Your choices are saved, so they are still there next time.

**From the command line:**

```bash
nexus roles
nexus roles on frontend tester
nexus roles off tester
nexus roles set frontend codex
nexus roles only pm,frontend,backend,tester
nexus roles reset
```

More in [docs/ROLES.md](docs/ROLES.md).
