# Configuration

Nexus reads, in order (later wins):

1. built-in defaults
2. `~/.nexus/config.json`: your settings (`nexus config path`)
3. `<project>/.nexus/config.json`: per-project overrides (`nexus init`)
4. command-line flags (`--provider`, `--max-turns`, `--read-only`, …)

Files are JSON. Comments (`//`, `/* */`) and trailing commas are allowed. Every file is validated on load. Invalid values are reported with their path and Nexus refuses to start rather than guessing.

```bash
nexus config show
nexus config get collaboration.maxTurns
nexus config set collaboration.maxTurns 60
nexus config set --project permissions.mode read-only
nexus config edit
nexus config validate
nexus config reset
```

- `nexus config show`: effective configuration and its sources
- `nexus config edit`: opens $EDITOR, validates on save
- `nexus config reset`: back to defaults (asks first)

## Settings

### General

| Key | Default | Meaning |
|---|---|---|
| `defaultProvider` | `null` | provider for all agents: `claude`, `codex`, `gemini`, `copilot`, `ollama`; `null` picks the first ready one in that order |
| `defaultMode` | `"team"` | mode used for plain objectives in the interface |

### Agents: `agents.<role>`

25 roles (see [ROLES.md](ROLES.md)): `architect`, `developer`, `reviewer`, `debugger`, `security`, `researcher`, `pm`, `frontend`, `backend`, `database`, `devops`, `tester`, `writer`, `designer`, `performance`, `accessibility`, `api`, `mobile`, `data`, `ml`, `refactorer`, `release`, `product`, `compliance`, `localization`. Only the first seven are enabled by default. `nexus roles` or Ctrl-R in the interface edits these settings for you.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` for the first seven roles, `false` for the rest | include this agent |
| `provider` | `null` | provider for this agent (`null` = default provider) |
| `model` | `null` | model passed to that provider's CLI (`null` = the provider's model, then the CLI's default) |

Example (Claude for most work, ChatGPT reviewing, Gemini on security):

```json
{
  "agents": {
    "reviewer": { "provider": "codex" },
    "security": { "provider": "gemini", "model": "gemini-2.5-pro" }
  }
}
```

### Providers: `providers.<id>`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | detect and use this CLI |
| `model` | `null` | default model for this provider |
| `models` | `[]` | extra model names offered when switching models (`nexus models add`) |
| `extraArgs` | `[]` | extra CLI arguments. Flags that would disable safety controls (e.g. `--dangerously-skip-permissions`, `--yolo`, `--full-auto`) are rejected |
| `providers.allowPaidApiKeys` | `false` | when `false`, API-key environment variables are removed from AI CLI processes and CLIs logged in only with an API key are shown as unavailable. Set `true` only if you deliberately want pay-per-token billing |

### Concurrency and collaboration

| Key | Default | Meaning |
|---|---|---|
| `concurrency.maxAgents` | `3` | agents running at the same time (1–16) |
| `collaboration.maxTurns` | `40` | hard limit on agent turns per session; prevents endless conversations |
| `collaboration.maxFollowupRounds` | `2` | rounds of agent-to-agent replies after each phase |
| `collaboration.maxFixIterations` | `2` | test → fix loops in develop/debug mode |
| `collaboration.debateParticipants` | `["architect","developer","reviewer"]` | debaters |
| `collaboration.debateRounds` | `1` | critique rounds |

### Timeouts

| Key | Default | Meaning |
|---|---|---|
| `timeouts.agentTurnSeconds` | `600` | maximum time for one agent reply |
| `timeouts.stallSeconds` | `120` | no output for this long marks an agent *Stalled*; if the silence continues (3× this, at least one extra minute) the process is stopped |
| `timeouts.commandSeconds` | `300` | maximum time for an approved shell command |
| `timeouts.sessionMinutes` | `120` | whole-run limit |

### Interface: `theme`

| Key | Default | Values |
|---|---|---|
| `theme.name` | `"default"` | `default`, `mono`, `high-contrast` |
| `theme.color` | `"auto"` | `auto` (honours `NO_COLOR`, `TERM=dumb`), `always`, `never` |
| `theme.unicode` | `"auto"` | `auto` (UTF-8 locale), `always`, `never` (ASCII symbols) |

### Memory

| Key | Default | Meaning |
|---|---|---|
| `memory.enabled` | `true` | store sessions in `~/.nexus/memory.db` |
| `memory.contextBudgetChars` | `24000` | size of history given to an agent; older messages are compressed into summaries |
| `memory.recentMessages` | `10` | most recent messages always included verbatim |
| `memory.retainSessions` | `200` | older sessions are pruned |
| `memory.includeFileContents` | `true` | give agents excerpts of relevant project files |
| `memory.maxFileContextChars` | `30000` | limit for those excerpts |

### Permissions

| Key | Default | Meaning |
|---|---|---|
| `permissions.mode` | `"propose"` | `read-only` (never write or run), `propose` (ask for every change), `auto-edit` (apply edits without asking; commands still ask) |
| `permissions.commandAllowlist` | tests, builds, `git status/diff/log`, `ls`, `pwd` | commands that run without asking. `*` is a wildcard. Commands chained with `;`, `&&`, pipes or redirects always ask |
| `permissions.allowOutsideProject` | `false` | must stay `false` for writes; reads outside the project are also refused |
| `permissions.backups` | `true` | back up every file before changing it (needed for `nexus rollback`) |
| `permissions.protectedPaths` | `.env*`, keys, `.ssh/**`, `.aws/**`, `.git/**`, `*credentials*`, … | never sent to AI providers; changing them needs an explicit high-risk approval |

Never configurable: `sudo`, `su`, `doas`, `pkexec` and disk-wiping commands are always refused, and destructive commands can never be added to the allowlist.

## Environment variables

| Variable | Meaning |
|---|---|
| `NEXUS_HOME` | data directory (default `~/.nexus`) |
| `NO_COLOR` | disable colours |
| `EDITOR` | used by `nexus config edit` |
| `NEXUS_CORE_BIN`, `NEXUS_PYTHON`, `NEXUS_NODE` | override the Rust core binary, Python or Node used |
| `NEXUS_ALLOW_ROOT=1` | let the installer run as root (disposable containers/CI only) |

You can also put `NEXUS_HOME`, `NEXUS_NODE`, `NEXUS_PYTHON`, `NEXUS_CORE_BIN`, `NO_COLOR`, `EDITOR` or `PATH` in `~/.nexus/env` (one `KEY=value` per line). `PATH` is *prepended* to your existing PATH. Only those keys are read, and the file is never executed as a script.

### Model names

A model name is passed to the CLI as a single argument, so it must start with a letter or digit and contain only letters, digits and `. _ : / @ + -` (at most 100 characters). Anything else, such as a name that looks like a flag, is rejected when the config is loaded.
