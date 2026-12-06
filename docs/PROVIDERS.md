# AI providers

Nexus only talks to AI services through their **official command-line tools**, authenticated with **your own login** to that tool. It never asks for, stores or reads passwords, API keys or browser cookies, and it never calls private endpoints.

`nexus providers` shows, for each CLI: whether it is installed, its version, the login type, the billing type, and whether Nexus can use it. `nexus providers --json` gives the same data as JSON.

## Billing protection

Before starting any AI CLI, Nexus removes these variables from the child environment:

```
ANTHROPIC_API_KEY  ANTHROPIC_AUTH_TOKEN  CLAUDE_CODE_USE_BEDROCK  CLAUDE_CODE_USE_VERTEX
OPENAI_API_KEY  CODEX_API_KEY  AZURE_OPENAI_API_KEY
GEMINI_API_KEY  GOOGLE_API_KEY  GOOGLE_GENAI_USE_VERTEXAI  GOOGLE_CLOUD_PROJECT_API_KEY
GOOGLE_APPLICATION_CREDENTIALS
```

So a CLI that supports both a subscription login and an API key uses the subscription. If a CLI is logged in **only** with an API key (pay-per-token), it is reported as unavailable, with instructions to switch to a subscription login. Set `providers.allowPaidApiKeys: true` to opt in deliberately. There is never a silent fallback.

## Usage limits

When a CLI reports a usage or rate limit:
- the agent is marked **Limited** and the reset time is shown when the CLI provides one;
- its remaining tasks are reassigned to another available agent (with a notice);
- if no agent is left, the run stops with an honest *partial*/*failed* outcome.

Nexus never retries in a loop to get around a limit. Claude Code also reports approaching limits (e.g. "seven-day usage at 83%"); Nexus shows these in the status bar.

## Claude Code (`claude`), integration-tested

- **Plans:** Claude Pro, Max, Team, Enterprise (log in with `claude`, then `/login`).
- **Detection:** `claude --version`, `claude auth status` (JSON: `loggedIn`, `authMethod`). `authMethod` of `api_key` is treated as pay-per-token.
- **Invocation** (prompt on stdin):
  ```
  claude -p --output-format stream-json --verbose --include-partial-messages
         --tools "" --strict-mcp-config --no-session-persistence --disable-slash-commands
         --system-prompt <role prompt> [--model <model>]
  ```
  `--tools ""` means Claude cannot edit files or run commands by itself. It proposes changes in Nexus's protocol, and Nexus applies them after your approval.
- **Events used:** `system/init` (model), `stream_event` text deltas, `assistant`, `rate_limit_event` (`allowed`, `allowed_warning`, `rejected`), `result`.
- **Tested:** `npm run test:real` runs a real request through this adapter.

## OpenAI Codex CLI (`codex`), flags verified

- **Plans:** ChatGPT Plus, Pro, Team, Edu, Enterprise (`codex login` → "Sign in with ChatGPT").
- **Detection:** `codex --version`, `codex login status` ("Logged in using ChatGPT" = subscription; "…using an API key" = pay-per-token).
- **Invocation** (prompt on stdin):
  ```
  codex exec --json --sandbox read-only --skip-git-repo-check --ephemeral --color never -C <project> [-m <model>] -
  ```
- **Events used:** `item.updated`/`item.completed` with `agent_message` text, `turn.completed`, `turn.failed`, `error`.

## Gemini CLI (`gemini`), flags verified

- **Status:** Google stopped serving Gemini CLI for personal accounts, Google AI Pro and Ultra on **18 June 2026** and points those users to its Antigravity CLI ([deprecation notice](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)). Gemini Code Assist Standard/Enterprise accounts are unaffected. Nexus has not verified the Antigravity CLI, so it is not integrated.
- **Plans that still work:** Gemini Code Assist Standard/Enterprise (run `gemini` and sign in with that account).
- **Detection:** `gemini --version` and the auth type selected in `~/.gemini/settings.json` (`oauth-personal` = account login; `gemini-api-key`/`vertex-ai` = paid key).
- **Invocation** (request on stdin):
  ```
  gemini -o stream-json --approval-mode plan [-m <model>] -p "Carry out the request above."
  ```
  `--approval-mode plan` keeps Gemini read-only.
- **Events used:** `init`, assistant `message` deltas, `result`, `error`.

## GitHub Copilot CLI (`copilot`), flags verified, optional

- **Plans:** GitHub Copilot Pro/Business/Enterprise (run `copilot`, then `/login`). Each request uses Copilot premium requests.
- **Detection:** `copilot --version` and the presence of its login (`~/.copilot/config.json`, or `GH_TOKEN`/`GITHUB_TOKEN`). There is no non-interactive status command, so the login is confirmed on the first request.
- **Invocation:** `copilot -p <prompt> -s --no-color --no-ask-user --no-auto-update [--model <model>]`. No tool permissions are granted.

## Ollama (`ollama`), flags verified, optional

- **Cost:** free; models run locally on your Mac.
- **Detection:** `ollama --version` and `ollama list` (at least one model must be pulled).
- **Invocation:** `ollama run <model> --nowordwrap` (prompt on stdin).

## Not supported

| Service | Why |
|---|---|
| ChatGPT, Claude.ai and Gemini **web apps** | no official CLI. Using them would require browser automation or session cookies, which Nexus does not do |
| Aider and other API-key tools | require pay-per-token API keys |
| Cursor Agent CLI | not verified for this release, so it is not integrated |

## Same model vs. different models

Agents that run on the same provider and model are **separate role-prompted instances of one model**. They do not provide independent judgement. Nexus says so in `nexus agents`, in the interface header and in every report. Mix providers (`--agent-provider reviewer=codex`) when you want genuinely different models to check each other.

## The MOCK provider

`tests/fixtures/mock-agent.js` is a deterministic test double labelled **MOCK (test double — not an AI)**. It exists only for the automated test suite and is only registered when `NEXUS_ENABLE_MOCK=1`. It is never offered to users or used as a fallback.
