# Roles: give each AI a job

Nexus has **25 roles**. Each role is one agent with a job title, its own instructions, and **its own AI**. You choose which roles are on, and which AI (provider and model) each one uses.

Only the original seven roles are on by default: Architect, Developer, Reviewer, Debugger, Security Analyst, Researcher and Project Manager. Turn on any others you want.

## Pick roles in the full-screen interface

Run `nexus`, then press **Ctrl-R** (or type `/roles`). The header always shows how many roles are on, for example `Ctrl-R pick roles (7/25 on)`.

| Key | What it does |
|---|---|
| ↑ ↓ | move through the 25 roles |
| Space | turn the role on or off |
| ← → | change which AI the role uses (`default`, then each connected provider) |
| m | next model for that AI (the ones Nexus knows: see `nexus models`) |
| t | type any model name for that role (Enter to use it, Esc to cancel) |
| a / n / r | all roles on / all off / back to the default seven |
| Enter | apply the choices and go back |
| Esc | close without changing anything |

The picker is only available while nothing is running. Applying keeps agents that did not change, so their history stays. Your choices are saved to `~/.nexus/config.json`, so they are there next time.

## Pick roles from the command line

```bash
nexus roles
nexus roles on frontend tester database
nexus roles off tester
nexus roles set frontend codex
nexus roles set database ollama:llama3
nexus roles set frontend default
nexus roles model reviewer opus
nexus roles only frontend,backend,tester
nexus roles reset
```

- `nexus roles` lists all 25 with ON/off and the AI each one uses.
- `on` and `off` accept ids, titles or nicknames (`qa`, `db`, `ux`, `a11y`, `i18n` and so on).
- `set <role> <provider>[:model]` gives a role its own AI and also turns the role on. `default` goes back to the default provider.
- `only` turns on exactly the roles you list. The Project Manager is added when you list more than one, because it coordinates the others.
- `model <role> <model>` keeps the role's AI and switches only its model. `default` goes back.
- `reset` goes back to the original seven roles with the default AI.
- At least one role always stays on.
- `--project` writes to the project's `.nexus/config.json` instead of `~/.nexus/config.json`.

For one run only, without saving anything:

```bash
nexus team "Add a settings page" --agents pm,frontend,backend,tester
nexus team "Add a settings page" --agents pm,frontend --agent-provider frontend=codex:gpt-5
```

## The roles

| Id | Job | Focus |
|---|---|---|
| `architect` | Architect | design, structure, trade-offs |
| `developer` | Developer | implementation |
| `reviewer` | Reviewer | code review and correctness |
| `debugger` | Debugger | root causes of failures |
| `security` | Security Analyst | vulnerabilities and unsafe patterns |
| `researcher` | Researcher | background facts and options |
| `pm` | Project Manager | plans the work, coordinates, writes the final report |
| `frontend` | Frontend Developer | user interface code |
| `backend` | Backend Developer | services and server logic |
| `database` | Database Engineer | schemas, queries, migrations |
| `devops` | DevOps Engineer | builds, CI, deployment config |
| `tester` | QA Tester | test plans and tests |
| `writer` | Technical Writer | documentation |
| `designer` | UX Designer | flows and usability |
| `performance` | Performance Engineer | speed and resource use |
| `accessibility` | Accessibility Specialist | accessibility of the interface |
| `api` | API Designer | interfaces between components |
| `mobile` | Mobile Developer | mobile apps |
| `data` | Data Analyst | data questions and analysis |
| `ml` | ML Engineer | machine-learning work |
| `refactorer` | Refactoring Specialist | cleaning up without changing behaviour |
| `release` | Release Manager | versions, changelogs, release checks |
| `product` | Product Owner | requirements and priorities |
| `compliance` | Compliance Officer | licences, privacy and policy checks |
| `localization` | Localization Engineer | translation and locale support |

## Things to know

- **A role is a job description, not a different brain.** If every role uses the same provider, they are separate role-prompted instances of one model. Nexus says so at the start of a run. For genuinely different opinions, give roles different providers.
- **The team can see each other.** Every agent is told which teammates exist in this session and can only hand work to those. The Project Manager plans only with roles that are on.
- **Limits are respected.** If a role's AI hits its usage limit, another available agent covers for it, and Nexus tells you. It never falls back to a paid API.
- **A role whose provider is not ready** falls back to the default provider, and Nexus says so.
- With many roles on, the interface shows the busy agents first and folds the rest into "+N more agents". Ctrl-R shows the whole team.
