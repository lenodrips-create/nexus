# Architecture

```
                     Terminal.app / iTerm2 / any terminal
                                   │
                         bin/nexus (bash launcher)
                                   │  sources scripts/env.sh, finds node/python
                                   ▼
┌─────────────────────────── TypeScript (Node.js) ───────────────────────────┐
│ cli/        argument parsing, commands, exit codes                          │
│ interface/  full-screen TUI (alt screen, raw keys, diff rendering) · plain  │
│ orchestrator/ Session · modes · MessageBus · TaskBoard (DAG scheduler)      │
│ agents/     25 roles + system prompts · Agent state machine                    │
│ providers/  claude · codex · gemini · copilot · ollama adapters + registry  │
│ permissions/ path jail · command policy · diffs · backups/rollback         │
└──────────────┬─────────────────────────────────────────────┬────────────────┘
               │ JSON-lines RPC                              │ JSON-lines RPC
               ▼                                             ▼
┌────────── Rust: nexus-core ──────────┐     ┌──────── Python: service.py ────────┐
│ process supervisor (process groups,  │     │ SQLite memory + FTS5 search        │
│  streaming, timeouts, stall detect,  │     │ context compression / summaries    │
│  output caps, concurrency queue)     │     │ response parsing + validation      │
│ system stats (CPU, memory, RSS)      │     │ proposal similarity, vote tally,   │
│ parallel project search / file walk  │     │  duplicate detection               │
└──────────────┬───────────────────────┘     │ code analysis, file index, redact  │
               │ spawn (env scrubbed)        └────────────────────────────────────┘
               ▼
   claude · codex · gemini · copilot · ollama   (official CLIs, user's own login)
```

## Why four languages

| Language | Used for | Reason |
|---|---|---|
| TypeScript | everything the user sees and the orchestration logic | rich async model, the provider CLIs are Node tools, fast iteration on UI |
| Rust | supervising AI CLI processes, stats, search | process groups and signal handling, many concurrent streams with bounded memory, fast multi-threaded search |
| Python | memory and analysis | `sqlite3` with FTS5 in the standard library, compact text analysis; stdlib only, so nothing to `pip install` |
| Bash | install, launcher, doctor, uninstall, approved-command runner | works on a fresh Mac (Bash 3.2) before anything else exists |

If the Rust core cannot start, Nexus falls back to a Node.js runner with the same interface and tells you (`nexus doctor` reports it).

## A run, step by step

1. **`bin/nexus`** resolves its real location (symlink-safe without GNU `readlink -f`), loads `scripts/env.sh` and starts `dist/src/cli/main.js`.
2. **Context** (`cli/context.ts`): loads and validates config, starts `nexus-core` and the Python service, and detects providers (in parallel, through the Rust runner).
3. **Session** (`orchestrator/session.ts`): assigns a provider and model to each role (`assignAgents`), creates or resumes the session record, and sets up the permission policy and the change manager.
4. **Mode** (`orchestrator/modes.ts`) drives the phases. For *team*:
   - The PM proposes a task graph, and `TaskBoard.normalize()` repairs cycles and unknown dependencies.
   - `runTaskGraph` runs ready tasks with at most `concurrency.maxAgents` in parallel. Tasks whose dependencies failed are *skipped*, not run.
   - `converse()` delivers pending questions and challenges for up to N rounds. Messages to `user` are asked in the interface.
   - A reviewer pass follows if files changed and nothing reviewed them. The PM writes the final report.
5. **Agent turn** (`Session.turn`):
   - Takes a turn from the `MessageBus` budget, which throws at `maxTurns`.
   - Builds the prompt: objective, task, mode, project overview, compressed history (`context.build`), file excerpts wrapped in `<untrusted-data>`, and the agent's inbox.
   - Runs the provider CLI through the runner, streaming text deltas to the UI.
   - Parses the reply (`analyze.response`), posts messages, then applies proposals (diff → approval → backup → atomic write) and runs commands (policy → approval → `scripts/run-approved.sh`).
6. **Finalize**: writes `~/.nexus/reports/<session>.md`, persists the outcome and prints it. The outcome is `completed` only if every task succeeded, nothing was declined, and checks passed. Otherwise it is `partial`, `failed` or `cancelled`.

## Concurrency and resource bounds

- One Rust core process handles all child processes. Its FIFO queue enforces `concurrency.maxAgents`.
- Each child has a time limit, a stall limit and an output cap (32 MB for an agent reply, 1 MB for detection probes). Only a short tail of stderr is kept.
- Plain mode buffers parallel output per agent, capped at 500 KB each.
- The TUI keeps the last 600 conversation entries, each capped in size.
- Session time limit: `timeouts.sessionMinutes`.
- Ctrl-C / cancel aborts an `AbortSignal` chain. The runner sends `SIGTERM` to the process group, then `SIGKILL`. On exit the Rust core stops every job, so no AI CLI processes are left behind.

## Persistence

`~/.nexus/memory.db` (SQLite, WAL, mode 600):

| Table | Contents |
|---|---|
| `sessions` | id, name, mode, project, objective, status, providers, summary, timestamps |
| `messages` | every bus message (sender, recipient, task, type, status, content) |
| `tasks` | task board state, including results and errors |
| `requirements`, `decisions`, `discoveries` | extracted knowledge (objective, user answers, votes, findings) |
| `file_refs` | files read or changed per session |
| `preferences` | user preferences |
| `summaries` | cached compressed history |
| `usage` | one row per agent turn: role, provider, model, ok/limited, duration, prompt/reply size, CLI-reported tokens (no content) |
| `limit_events` | usage-limit warnings reported by the CLIs |
| `file_index` | per-project file index (size, mtime, symbols) for incremental updates |
| `search_fts` | FTS5 index over messages, decisions, requirements and discoveries |

All text passes through `redact()` before storage.

## Source map

```
bin/nexus                 launcher
install.sh                → scripts/install.sh
scripts/                  lib.sh env.sh install.sh doctor.sh uninstall.sh run-approved.sh
src/cli/                  main.ts args.ts context.ts
src/core/                 paths.ts config.ts jsonl.ts runner.ts mind.ts
src/providers/            types.ts base.ts claude.ts codex.ts gemini.ts others.ts registry.ts
src/agents/               roles.ts agent.ts
src/orchestrator/         session.ts modes.ts messages.ts tasks.ts
src/permissions/          policy.ts diff.ts changes.ts
src/interface/            ansi.ts keys.ts renderer.ts tui.ts plain.ts usage.ts
rust/src/                 main.rs proto.rs procman.rs search.rs sysstat.rs
python/                   service.py memory/ analysis/ context/ tests/
tests/                    *.test.ts, fixtures/, integration/claude.real.test.ts
```
