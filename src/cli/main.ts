#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { ROLE_ORDER, ROLES, roleFromString } from '../agents/roles';
import {
  ConfigError, defaultConfig, getPath, loadConfig, MODES, Mode, NexusConfig, parseJsonc, parseValue, projectConfigPath,
  DEFAULT_ROLES, isModelName, PROVIDER_IDS, ProviderId, RoleId, saveConfig, setPath, updateConfigFile, validateConfig, deepMerge,
} from '../core/config';
import { ensureHomeDirs, expandHome, homePaths, scriptPath, VERSION } from '../core/paths';
import { detectCaps, formatBytes, Painter, padEnd } from '../interface/ansi';
import { PlainUI } from '../interface/plain';
import { TUI } from '../interface/tui';
import { ChangeManager } from '../permissions/changes';
import { assignAgents, NoProviderError, Session, SessionInit } from '../orchestrator/session';
import { presentPaidKeys } from '../providers/base';
import { knownModels, pickDefault } from '../providers/registry';
import { formatUsageReport } from '../interface/usage';
import { parseArgs, ParsedArgs } from './args';
import { AppContext, createContext, runningInstances, writePidfile } from './context';

const MODE_COMMANDS: Mode[] = ['solo', 'team', 'debate', 'develop', 'debug', 'review', 'parallel', 'research'];

const HELP = `Nexus AI ${VERSION} — collaborative AI agents in your terminal, powered by the AI CLI subscriptions you already have.

Usage: nexus [command] [options]

Interactive
  nexus                           open the interactive session in the current directory
  nexus start [--mode M]          same as above, choosing the starting mode
  nexus resume <session> [text]   reopen a saved session (optionally with a follow-up)

Run a task directly (opens the interface; add --plain for line output)
  nexus team "<objective>"        agents plan, split and complete the work together
  nexus debate "<question>"       independent positions, critique, vote and consensus
  nexus develop "<objective>"     plan → approve → implement → test → review → report
  nexus debug [dir] ["<issue>"]   reproduce, investigate and fix a bug
  nexus review [dir] ["<focus>"]  read-only review by reviewer, security and architect
  nexus solo "<task>"             one agent (--agent <role>, default developer)
  nexus parallel "<objective>"    independent tasks run simultaneously
  nexus research "<question>"     analyse information and produce a report

Management
  nexus init [dir]                create .nexus/config.json for a project
  nexus providers [--json]        detect AI CLIs, login and billing status
  nexus agents                    show the team, providers and which share a model
  nexus roles [on|off|set|model|only|reset] ...   pick the roles (25 available) and the AI model for each
  nexus models [set|add|remove] ...   see and switch the model each AI uses
  nexus usage [--days N] [--session id] [--json]   how much each AI, model and role was used
  nexus status                    running sessions, system resources, memory
  nexus history [list|show|search|export|delete] ...
  nexus rollback [session]        undo the file changes a session made
  nexus config [show|get|set|edit|validate|path|reset] ...
  nexus doctor                    diagnose the installation
  nexus stop [--all]              stop running Nexus sessions
  nexus uninstall                 remove Nexus (asks before deleting data)
  nexus help | --version

Options
  -p, --provider <id>             use one provider for every agent (${PROVIDER_IDS.filter((p) => p !== 'mock').join(', ')})
  -m, --model <name>              model for --provider (passed to the provider CLI)
  --agent-provider role=id[:model]  per-agent provider and model, repeatable (e.g. --agent-provider reviewer=codex:gpt-5)
  --agents a,b,c                  use exactly these roles (run: nexus roles, to see all ${ROLE_ORDER.length})
  --agent <role>                  agent for solo mode
  -C, --dir <path>                project directory (default: current directory)
  --read-only                     never modify files or run commands
  --auto-edit                     apply file edits without asking (commands still need approval)
  --max-turns N  --concurrency N  --timeout SECONDS   override collaboration limits
  --plain                         line-by-line output (default when not a terminal)
  --exit                          leave the interface when a direct task finishes
  --no-color                      disable colours (NO_COLOR is also respected)
`;

function fail(msg: string, code = 1): never {
  process.stderr.write(`nexus: ${msg}\n`);
  process.exit(code);
}

async function confirm(q: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const a: string = await new Promise((r) => rl.question(`${q} [y/N] `, r));
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

function painter(a: ParsedArgs, cfg?: NexusConfig) {
  const theme = cfg?.theme ?? defaultConfig().theme;
  return new Painter(detectCaps(process.env, !!process.stdout.isTTY, a.flags['no-color'] ? { ...theme, color: 'never' } : theme));
}

function overrides(a: ParsedArgs) {
  return (c: NexusConfig) => {
    const num = (k: string) => {
      const v = a.flags[k];
      if (v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) fail(`--${k} must be a positive number`);
      return n;
    };
    const mt = num('max-turns'); if (mt) c.collaboration.maxTurns = mt;
    const cc = num('concurrency'); if (cc) c.concurrency.maxAgents = Math.min(16, cc);
    const to = num('timeout'); if (to) c.timeouts.agentTurnSeconds = to;
    if (a.flags['read-only']) c.permissions.mode = 'read-only';
    else if (a.flags['auto-edit']) c.permissions.mode = 'auto-edit';
    if (a.flags['no-color']) c.theme.color = 'never';
    const errs = validateConfig(c);
    if (errs.length) fail(`invalid options:\n  ${errs.join('\n  ')}`);
  };
}

function sessionInit(a: ParsedArgs, mode: Mode, projectDir: string): SessionInit {
  const prov = a.flags.provider as string | undefined;
  if (prov && !PROVIDER_IDS.includes(prov as ProviderId)) fail(`unknown provider "${prov}" (one of ${PROVIDER_IDS.join(', ')})`);
  const agentProviders: Partial<Record<RoleId, ProviderId>> = {};
  const agentModels: Partial<Record<RoleId, string>> = {};
  for (const spec of a.multi['agent-provider'] ?? []) {
    const [r, rest = ''] = spec.split('=');
    const [p, ...m] = rest.split(':');
    const role = roleFromString(r ?? '');
    if (!role || !PROVIDER_IDS.includes(p as ProviderId)) fail(`--agent-provider expects role=provider or role=provider:model, got "${spec}"`);
    agentProviders[role] = p as ProviderId;
    if (m.length && !isModelName(m.join(':'))) fail(`"${m.join(':')}" is not a valid model name`);
    if (m.length) agentModels[role] = m.join(':');
  }
  let roles: RoleId[] | undefined;
  if (a.flags.agents) {
    roles = String(a.flags.agents).split(',').map((x) => roleFromString(x) ?? fail(`unknown role "${x}"`));
    if (!roles.includes('pm') && mode !== 'solo') roles.push('pm'); // the PM coordinates every multi-agent mode
  }
  if (a.flags.model !== undefined && !isModelName(a.flags.model)) fail(`"${a.flags.model}" is not a valid model name`);
  const soloAgent = a.flags.agent ? roleFromString(String(a.flags.agent)) ?? fail(`unknown role "${a.flags.agent}"`) : undefined;
  return {
    mode, projectDir, name: a.flags.name as string | undefined, providerOverride: prov as ProviderId | undefined,
    modelOverride: (a.flags.model as string) ?? null, agentProviders, agentModels, roles, readOnly: !!a.flags['read-only'] || mode === 'review', soloAgent,
  };
}

function resolveDir(a: ParsedArgs): string {
  const d = path.resolve(expandHome(String(a.flags.dir ?? process.cwd())));
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) fail(`project directory not found: ${d}`);
  return d;
}

// ----------------------------------------------------------------- run modes
async function runSession(a: ParsedArgs, mode: Mode, objective: string, projectDir: string, resumeId?: string): Promise<number> {
  const interactive = !!process.stdout.isTTY && !!process.stdin.isTTY && !a.flags.plain;
  if (!interactive && !objective) fail(`no objective given. Usage: nexus ${mode} "<objective>"  (the interactive interface needs a terminal)`);
  const ctx = await createContext({ projectDir, configOverrides: overrides(a), plain: !interactive });
  const removePid = writePidfile({ mode, projectDir, command: interactive ? 'interactive' : mode });
  let session: Session | null = null;
  try {
    const init: SessionInit = { ...sessionInit(a, mode, projectDir), resumeId };
    if (interactive) {
      const tui = new TUI(ctx, { mode, initial: objective || undefined, exitWhenDone: !!a.flags.exit });
      session = await Session.create({ config: ctx.config, runner: ctx.runner, mind: ctx.mind, providers: ctx.providers, approver: tui }, init);
      tui.attach(session);
      writePidfile({ mode, projectDir, sessionId: session.id, command: 'interactive' });
      return await tui.run();
    }
    const p = new Painter(ctx.caps);
    const ui = new PlainUI(p);
    session = await Session.create({ config: ctx.config, runner: ctx.runner, mind: ctx.mind, providers: ctx.providers, approver: ui }, init);
    writePidfile({ mode, projectDir, sessionId: session.id, command: mode });
    ui.attach(session);
    for (const w of ctx.warnings) process.stderr.write(p.yellow(`! ${w}\n`));
    process.stdout.write(p.bold(`NEXUS AI ${VERSION}`) + p.gray(` · session ${session.id} · mode ${mode} · ${projectDir}\n`));
    process.stdout.write(p.gray(`${[...session.agents.values()].map((x) => `${x.role.title}=${x.modelKey}`).join('  ')}\n${session.diversityNote()}\n`));
    let interrupts = 0;
    const onSig = () => {
      interrupts++;
      if (interrupts === 1) session?.cancel('interrupted (Ctrl-C)');
      else process.exit(130);
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', () => session?.cancel('stopped by `nexus stop`'));
    const out = await session.run(objective, mode);
    ui.close();
    process.stdout.write(`\n${p.bold('━━ RESULT: ' + out.status.toUpperCase() + ' ━━')}\n${out.final}\n`);
    for (const n of out.notes) process.stdout.write(p.gray(`· ${n}\n`));
    if (out.reportPath) process.stdout.write(p.gray(`Report: ${out.reportPath}\nResume: nexus resume ${session.id}\n`));
    return out.status === 'completed' ? 0 : out.status === 'partial' ? 3 : out.status === 'cancelled' ? 130 : 1;
  } catch (e: any) {
    if (e instanceof NoProviderError) {
      process.stderr.write(`nexus: ${e.message}\n`);
      return 2;
    }
    throw e;
  } finally {
    removePid();
    await ctx.close();
  }
}

// ----------------------------------------------------------------- commands
const UNSUPPORTED = [
  { name: 'ChatGPT / Claude.ai / Gemini web apps', reason: 'no official CLI; using them would need browser automation or session cookies, which Nexus does not do' },
  { name: 'Antigravity CLI (Google)', reason: 'replaces the Gemini CLI for personal accounts, but its flags and output format have not been verified, so it is not integrated' },
  { name: 'Aider and similar API-key tools', reason: 'require pay-per-token API keys rather than a subscription login' },
  { name: 'Cursor Agent CLI', reason: 'not verified in this release, so it is not integrated' },
];

async function cmdProviders(a: ParsedArgs): Promise<number> {
  const ctx = await createContext({ projectDir: process.cwd() });
  try {
    if (a.flags.json) {
      process.stdout.write(JSON.stringify({ providers: ctx.providers, unsupported: UNSUPPORTED, paidKeyEnv: presentPaidKeys(), runner: ctx.runner.kind }, null, 2) + '\n');
      return 0;
    }
    const p = new Painter(ctx.caps);
    process.stdout.write(`${p.bold('AI PROVIDERS')}  ${p.gray('(only official CLIs and their own login; no API keys required)')}\n\n`);
    process.stdout.write(p.gray(`   ${padEnd('PROVIDER', 22)}${padEnd('STATUS', 15)}${padEnd('VERSION', 11)}${padEnd('AUTH', 16)}${padEnd('BILLING', 14)}ADAPTER\n`));
    for (const s of ctx.providers) {
      const status = s.usable ? p.green('ready') : s.installed ? p.yellow('unavailable') : p.gray('not installed');
      process.stdout.write(` ${s.usable ? p.green('●') : p.gray('○')} ${padEnd(p.bold(s.name), 22)}${padEnd(status, 15)}${padEnd(s.version ?? '-', 11)}${padEnd(s.installed ? s.auth : '-', 16)}${padEnd(s.billing, 14)}${p.gray(s.verification)}\n`);
      process.stdout.write(`     ${p.gray(s.reason)}${s.models?.length ? p.gray(` [models: ${s.models.slice(0, 6).join(', ')}]`) : ''}\n`);
    }
    process.stdout.write(`\n${p.bold('Not supported')} ${p.gray('(no subscription-authenticated, programmatic CLI)')}\n`);
    for (const { name: n, reason: why } of UNSUPPORTED) process.stdout.write(`   ${p.gray('○')} ${padEnd(n, 40)} ${p.gray(why)}\n`);
    const keys = presentPaidKeys();
    if (keys.length) {
      process.stdout.write(`\n${p.yellow('!')} ${keys.join(', ')} ${keys.length > 1 ? 'are' : 'is'} set in your environment. ${ctx.config.providers.allowPaidApiKeys ? 'providers.allowPaidApiKeys is true, so CLIs may bill those keys.' : 'Nexus removes these from AI CLI processes so they use your subscription login instead of pay-per-token billing.'}\n`);
    }
    process.stdout.write(`\n${p.gray(`Adapter: "integration-tested" = run end-to-end against the real logged-in CLI; "flags-verified" = flags and output format checked against the CLI's own help/source.`)}\n`);
    if (ctx.runner.kind !== 'rust-core') process.stdout.write(p.yellow(`! ${ctx.warnings.join('; ')}\n`));
    return ctx.providers.some((s) => s.usable) ? 0 : 2;
  } finally {
    await ctx.close();
  }
}

async function cmdAgents(a: ParsedArgs): Promise<number> {
  const dir = resolveDir(a);
  const ctx = await createContext({ projectDir: dir, configOverrides: overrides(a) });
  try {
    const p = new Painter(ctx.caps);
    const { agents, notices } = assignAgents(ctx.config, ctx.providers, sessionInit(a, 'team', dir));
    process.stdout.write(`${p.bold('NEXUS TEAM')}\n\n`);
    for (const ag of agents.values()) {
      process.stdout.write(` ${p.bold(p.fg(ag.role.color, ag.role.basic, padEnd(ag.role.label, 13)))}${padEnd(ag.status.name, 22)}${padEnd(ag.modelKey, 26)}${p.gray(ag.role.brief)}\n`);
    }
    const off = ROLE_ORDER.filter((r) => !agents.has(r));
    if (off.length) process.stdout.write(p.gray(` ${off.length} more roles are off: ${off.map((r) => r).join(', ')}\n Turn them on with: nexus roles on <role>\n`));
    const groups = new Map<string, string[]>();
    for (const ag of agents.values()) groups.set(ag.modelKey, [...(groups.get(ag.modelKey) ?? []), ag.role.title]);
    process.stdout.write('\n');
    if (groups.size === 1) {
      process.stdout.write(p.yellow(`All agents use the same underlying model (${[...groups.keys()][0]}).`) + p.gray(' They are separate role-prompted instances of one model — not independent AI models. Assign different providers with --agent-provider or agents.<role>.provider for genuinely different models.\n'));
    } else {
      process.stdout.write(p.green(`${groups.size} different underlying models:\n`));
      for (const [k, v] of groups) process.stdout.write(`   ${k}: ${v.join(', ')}\n`);
    }
    for (const n of notices) process.stdout.write(p.yellow(`! ${n}\n`));
    return 0;
  } catch (e: any) {
    if (e instanceof NoProviderError) { process.stderr.write(`nexus: ${e.message}\n`); return 2; }
    throw e;
  } finally {
    await ctx.close();
  }
}

/** `nexus roles`: pick which of the 25 roles are on and which AI each one uses. */
async function cmdRoles(a: ParsedArgs): Promise<number> {
  const [sub = 'list', ...args] = a.positionals;
  const file = a.flags.project ? projectConfigPath(resolveDir(a)) : homePaths().config;
  const parseRoles = (xs: string[]): RoleId[] =>
    xs.flatMap((x) => x.split(',')).filter(Boolean).map((x) => roleFromString(x) ?? fail(`unknown role "${x}". Run \`nexus roles\` to see all ${ROLE_ORDER.length}.`));
  const save = (edit: (agents: any) => void, done: string) => {
    try {
      updateConfigFile(file, (raw) => { raw.agents = raw.agents ?? {}; edit(raw.agents); });
    } catch (e: any) { fail(e.message); }
    process.stdout.write(`${done}\nSaved in ${file}\n`);
  };
  const entry = (agents: any, r: RoleId) => (agents[r] = { ...(loadConfig(process.cwd()).config.agents[r]), ...(agents[r] ?? {}) });

  switch (sub) {
    case 'list': case 'ls': case 'show': {
      const { config } = loadConfig(process.cwd());
      const p = new Painter(detectCaps(process.env, !!process.stdout.isTTY, config.theme));
      const on = ROLE_ORDER.filter((r) => config.agents[r].enabled);
      process.stdout.write(`${p.bold('NEXUS ROLES')}  ${p.gray(`${on.length} of ${ROLE_ORDER.length} on · each role is one agent with its own AI model`)}\n\n`);
      process.stdout.write(p.gray(`  ${padEnd('#', 4)}${padEnd('ROLE', 15)}${padEnd('JOB', 26)}${padEnd('', 5)}${padEnd('AI', 16)}WHAT IT DOES\n`));
      ROLE_ORDER.forEach((r, i) => {
        const c = config.agents[r];
        const mark = c.enabled ? p.green('●') : p.gray('○');
        const ai = c.provider ? `${c.provider}${c.model ? `:${c.model}` : ''}` : c.model ? `default:${c.model}` : 'default';
        const line = ` ${mark} ${padEnd(String(i + 1), 3)}${padEnd(p.bold(p.fg(ROLES[r].color, ROLES[r].basic, r)), 15)}${padEnd(ROLES[r].title, 26)}${padEnd(c.enabled ? p.green('ON') : p.gray('off'), 5)}${padEnd(c.enabled ? ai : p.gray(ai), 16)}${p.gray(ROLES[r].brief.replace(/^You /, '').slice(0, 60))}`;
        process.stdout.write(line + '\n');
      });
      process.stdout.write(`\n${p.gray('Turn on:  nexus roles on frontend backend qa      Turn off: nexus roles off writer')}\n`);
      process.stdout.write(`${p.gray('Pick AI:  nexus roles set reviewer codex            (or codex:model-name; "default" resets)')}\n`);
      process.stdout.write(`${p.gray('Model:    nexus roles model reviewer sonnet         (keeps the AI, switches its model)')}\n`);
      process.stdout.write(`${p.gray('Exact team: nexus roles only architect,developer,reviewer      Back to defaults: nexus roles reset')}\n`);
      return 0;
    }
    case 'on': case 'enable': case 'add': {
      const roles = parseRoles(args);
      if (!roles.length) fail('usage: nexus roles on <role> [role...]');
      save((ag) => roles.forEach((r) => { entry(ag, r).enabled = true; }), `Turned on: ${roles.join(', ')}`);
      return 0;
    }
    case 'off': case 'disable': case 'remove': {
      const roles = parseRoles(args);
      if (!roles.length) fail('usage: nexus roles off <role> [role...]');
      const { config } = loadConfig(process.cwd());
      const left = ROLE_ORDER.filter((r) => config.agents[r].enabled && !roles.includes(r));
      if (!left.length) fail('at least one role must stay on');
      save((ag) => roles.forEach((r) => { entry(ag, r).enabled = false; }), `Turned off: ${roles.join(', ')}`);
      return 0;
    }
    case 'only': case 'team': {
      const roles = parseRoles(args);
      if (!roles.length) fail('usage: nexus roles only <role,role,...>   e.g. nexus roles only pm,frontend,backend,tester');
      const final = new Set<RoleId>(roles);
      if (final.size > 1 && !final.has('pm')) final.add('pm');
      save((ag) => ROLE_ORDER.forEach((r) => { entry(ag, r).enabled = final.has(r); }), `Team is now: ${[...final].join(', ')}${final.has('pm') && !roles.includes('pm') ? '  (the Project Manager was added to coordinate)' : ''}`);
      return 0;
    }
    case 'model': {
      const role = roleFromString(args[0] ?? '');
      const model = args[1];
      if (!role || !model) fail('usage: nexus roles model <role> <model|default>   e.g. nexus roles model reviewer sonnet');
      const reset = ['default', 'auto-default', 'none'].includes(model);
      if (!reset && !isModelName(model)) fail(`"${model}" is not a valid model name`);
      const { config } = loadConfig(process.cwd());
      const prov = config.agents[role].provider ?? config.defaultProvider ?? 'the default provider';
      save((ag) => { const e = entry(ag, role); e.model = reset ? null : model; e.enabled = true; },
        `${ROLES[role].title} now uses ${reset ? 'the default model' : `model ${model}`} on ${prov} and is on`);
      return 0;
    }
    case 'set': case 'ai': {
      const role = roleFromString(args[0] ?? '');
      const spec = args[1];
      if (!role || !spec) fail('usage: nexus roles set <role> <provider>[:model]   e.g. nexus roles set reviewer codex   or   nexus roles set developer ollama:llama3.2');
      const [prov, ...m] = spec.split(':');
      const reset = ['default', 'auto', 'none'].includes(prov);
      if (!reset && !PROVIDER_IDS.includes(prov as ProviderId)) fail(`unknown provider "${prov}" (one of ${PROVIDER_IDS.filter((x) => x !== 'mock').join(', ')}, or "default")`);
      if (m.length && !isModelName(m.join(':'))) fail(`"${m.join(':')}" is not a valid model name`);
      save((ag) => { const e = entry(ag, role); e.provider = reset ? null : prov; e.model = m.length ? m.join(':') : null; e.enabled = true; },
        `${ROLES[role].title} now uses ${reset ? 'the default provider' : prov}${m.length ? ` (model ${m.join(':')})` : ''} and is on`);
      if (!reset && prov !== 'mock') {
        const ctx = await createContext({ projectDir: process.cwd(), onlyProviders: [prov as ProviderId] });
        try {
          const st = ctx.providers.find((x) => x.id === prov);
          if (st && !st.usable) process.stdout.write(`! ${st.name} is not ready yet: ${st.reason}\n  Until it is, this role falls back to the default provider.\n`);
        } finally { await ctx.close(); }
      }
      return 0;
    }
    case 'reset': {
      save((ag) => ROLE_ORDER.forEach((r) => { ag[r] = { enabled: DEFAULT_ROLES.includes(r), provider: null, model: null }; }), `Roles reset: ${DEFAULT_ROLES.join(', ')} are on`);
      return 0;
    }
    default:
      fail('usage: nexus roles [list|on|off|only|set|model|reset] ...   (run `nexus roles` to see all roles)');
  }
}

async function cmdModels(a: ParsedArgs): Promise<number> {
  const [sub = 'list', provArg, model] = a.positionals;
  const file = a.flags.project ? projectConfigPath(resolveDir(a)) : homePaths().config;
  const ids = PROVIDER_IDS.filter((x) => x !== 'mock' || process.env.NEXUS_ENABLE_MOCK === '1');
  const prov = provArg as ProviderId;
  const needProv = () => { if (!ids.includes(prov)) fail(`unknown provider "${provArg ?? ''}" (one of ${ids.filter((x) => x !== 'mock').join(', ')})`); };
  const save = (edit: (p: any) => void, done: string) => {
    try {
      updateConfigFile(file, (raw) => { raw.providers = raw.providers ?? {}; raw.providers[prov] = raw.providers[prov] ?? {}; edit(raw.providers[prov]); });
    } catch (e: any) { fail(e.message); }
    process.stdout.write(`${done}\nSaved in ${file}\n`);
  };
  switch (sub) {
    case 'list': case 'ls': case 'show': {
      const ctx = await createContext({ projectDir: process.cwd() });
      try {
        const p = new Painter(ctx.caps);
        const cfg = ctx.config;
        const defaultId = pickDefault(ctx.providers, cfg)?.id;
        if (a.flags.json) {
          process.stdout.write(JSON.stringify(ctx.providers.map((s) => ({ id: s.id, usable: s.usable, model: (cfg.providers as any)[s.id]?.model ?? null, models: knownModels(s.id, cfg, s) })), null, 2) + '\n');
          return 0;
        }
        process.stdout.write(`${p.bold('NEXUS MODELS')}  ${p.gray('the model each AI uses, and the ones you can switch to')}\n\n`);
        for (const s of ctx.providers) {
          const cur = (cfg.providers as any)[s.id]?.model ?? null;
          const list = knownModels(s.id, cfg, s);
          const roles = ROLE_ORDER.filter((r) => cfg.agents[r].enabled && (cfg.agents[r].provider ?? defaultId) === s.id);
          process.stdout.write(` ${s.usable ? p.green('●') : p.gray('○')} ${padEnd(p.bold(s.name), 24)}${s.usable ? '' : p.gray(s.installed ? 'unavailable' : 'not installed')}\n`);
          if (!s.usable) continue;
          process.stdout.write(`     model now: ${p.bold(cur ?? `default${s.model ? ` (${s.model})` : ''}`)}\n`);
          process.stdout.write(`     can use:   ${list.length ? list.join(', ') : p.gray('any model name the CLI accepts — add yours with: nexus models add ' + s.id + ' <model>')}\n`);
          const per = roles.filter((r) => cfg.agents[r].model).map((r) => `${r}=${cfg.agents[r].model}`);
          if (roles.length) process.stdout.write(`     roles:     ${roles.join(', ')}${per.length ? p.gray(`  (own model: ${per.join(', ')})`) : ''}\n`);
        }
        process.stdout.write(`\n${p.gray('Switch an AI\'s model:   nexus models set claude sonnet      ("default" goes back)')}\n`);
        process.stdout.write(`${p.gray('One role only:          nexus roles model reviewer opus')}\n`);
        process.stdout.write(`${p.gray('Remember a model name:  nexus models add codex <model-name>')}\n`);
        process.stdout.write(`${p.gray('In the app: Ctrl-R, pick a role, press m to cycle models or t to type one')}\n`);
        return 0;
      } finally { await ctx.close(); }
    }
    case 'set': case 'use': {
      needProv();
      if (!model) fail('usage: nexus models set <provider> <model|default>   e.g. nexus models set claude sonnet');
      const reset = model === 'default';
      if (!reset && !isModelName(model)) fail(`"${model}" is not a valid model name`);
      save((pc) => { pc.model = reset ? null : model; }, `${prov} now uses ${reset ? 'its default model' : `model ${model}`} for every role that does not set its own`);
      return 0;
    }
    case 'add': {
      needProv();
      if (!model || !isModelName(model)) fail('usage: nexus models add <provider> <model>   e.g. nexus models add codex gpt-5');
      save((pc) => { const cur: string[] = pc.models ?? loadConfig(process.cwd()).config.providers[prov as Exclude<ProviderId, 'mock'>]?.models ?? []; pc.models = [...new Set([...cur, model])]; },
        `Added ${model} to the models offered for ${prov}`);
      return 0;
    }
    case 'remove': case 'rm': {
      needProv();
      if (!model) fail('usage: nexus models remove <provider> <model>');
      save((pc) => { const cur: string[] = pc.models ?? loadConfig(process.cwd()).config.providers[prov as Exclude<ProviderId, 'mock'>]?.models ?? []; pc.models = cur.filter((x) => x !== model); },
        `Removed ${model} from the models offered for ${prov}`);
      return 0;
    }
    default:
      fail('usage: nexus models [list|set|add|remove] ...');
  }
}

async function cmdUsage(a: ParsedArgs): Promise<number> {
  const ctx = await createContext({ projectDir: process.cwd(), detect: false });
  try {
    if (a.positionals[0] === 'reset' || a.positionals[0] === 'clear') {
      if (!a.flags.yes && !(await confirm('Delete all recorded usage? Sessions and memory are kept.'))) { process.stdout.write('Nothing deleted.\n'); return 1; }
      const r = await ctx.mind.clearUsage();
      process.stdout.write(`Deleted ${r.deleted} usage records.\n`);
      return 0;
    }
    const days = a.flags.days !== undefined ? Number(a.flags.days) : a.flags.all ? undefined : 30;
    if (days !== undefined && !(days > 0)) fail('--days must be a positive number');
    const sessionId = typeof a.flags.session === 'string' ? a.flags.session : undefined;
    const names = Object.fromEntries(ROLE_ORDER.map((r) => [r, ROLES[r].title]));
    const rep = await ctx.mind.usageReport({ days: sessionId ? undefined : days, sessionId, projectDir: a.flags.here ? process.cwd() : undefined, names });
    if (a.flags.json) { process.stdout.write(JSON.stringify(rep, null, 2) + '\n'); return 0; }
    const p = new Painter(ctx.caps);
    const W = Math.min(process.stdout.columns || 100, 140);
    const scope = sessionId ? `session ${sessionId}` : `${days ? `last ${days} days` : 'all time'}${a.flags.here ? ' · this folder' : ''}`;
    process.stdout.write(formatUsageReport(rep, W, p, { scope, roleTitle: (id) => ROLES[id as RoleId]?.title ?? id }).join('\n') + '\n');
    if (!sessionId) process.stdout.write(`\n${p.gray('Options: --days 7 · --all · --here (this folder) · --session <id> · --json · nexus usage reset')}\n`);
    return 0;
  } finally { await ctx.close(); }
}

async function cmdStatus(a: ParsedArgs): Promise<number> {
  const ctx = await createContext({ projectDir: process.cwd(), detect: false });
  try {
    const p = new Painter(ctx.caps);
    const inst = runningInstances().filter((i) => i.pid !== process.pid);
    const st = await ctx.runner.stats([...inst.map((i) => i.pid), ctx.mind.pid ?? 0]);
    const mem = await ctx.mind.stats();
    const sessions = await ctx.mind.listSessions(5);
    if (a.flags.json) {
      process.stdout.write(JSON.stringify({ running: inst, system: st, memory: mem, recent: sessions, runner: ctx.runner.kind }, null, 2) + '\n');
      return 0;
    }
    process.stdout.write(`${p.bold('NEXUS STATUS')} ${p.gray(`v${VERSION}`)}\n\n`);
    process.stdout.write(`${p.bold('Running sessions')}: ${inst.length || 'none'}\n`);
    for (const i of inst) process.stdout.write(`  pid ${i.pid}  ${i.mode ?? ''}  ${i.sessionId ?? ''}  ${i.projectDir ?? ''}  since ${new Date(i.startedAt).toLocaleTimeString()}\n`);
    if (st) {
      process.stdout.write(`\n${p.bold('System')}: ${st.os ?? ''} ${st.arch ?? ''}, ${st.cpu_count} CPUs, CPU ${Math.round(st.cpu_percent)}%, load ${st.load_avg.map((x) => x.toFixed(2)).join(' ')}\n`);
      process.stdout.write(`  memory ${formatBytes(st.mem_used)} used / ${formatBytes(st.mem_total)} (${formatBytes(st.mem_available)} available); Nexus processes ${formatBytes(st.tracked_rss)}\n`);
    }
    process.stdout.write(`\n${p.bold('Memory')}: ${mem.sessions} sessions, ${mem.messages} messages, ${mem.decisions} decisions, ${mem.indexed_files} indexed files, ${formatBytes(mem.db_bytes)} (${homePaths().memoryDb})\n`);
    process.stdout.write(`${p.bold('Runner')}: ${ctx.runner.kind}\n\n${p.bold('Recent sessions')}\n`);
    for (const s of sessions) process.stdout.write(`  ${s.id}  ${padEnd(s.mode, 9)}${padEnd(s.status, 10)}${s.name} — ${(s.objective || '').replace(/\s+/g, ' ').slice(0, 60)}\n`);
    return 0;
  } finally {
    await ctx.close();
  }
}

async function cmdHistory(a: ParsedArgs): Promise<number> {
  const [sub = 'list', ...rest] = a.positionals;
  const ctx = await createContext({ projectDir: process.cwd(), detect: false });
  const p = new Painter(ctx.caps);
  try {
    const limit = Number(a.flags.limit ?? 30);
    switch (sub) {
      case 'list': case 'ls': {
        const list = await ctx.mind.listSessions(limit, rest.join(' ') || undefined);
        if (a.flags.json) { process.stdout.write(JSON.stringify(list, null, 2) + '\n'); return 0; }
        if (!list.length) { process.stdout.write('No saved sessions.\n'); return 0; }
        for (const s of list) {
          process.stdout.write(`${p.bold(s.id)}  ${padEnd(s.mode, 9)}${padEnd(s.status, 10)}${padEnd(String(s.message_count ?? 0) + ' msgs', 9)}${new Date(s.updated_at * 1000).toLocaleString()}\n   ${s.name}: ${p.gray((s.objective || '').replace(/\s+/g, ' ').slice(0, 100))}\n`);
        }
        return 0;
      }
      case 'show': {
        if (!rest[0]) fail('usage: nexus history show <session>');
        const r = await ctx.mind.exportSession(rest[0], 'md').catch((e) => fail(e.message));
        process.stdout.write(r.text ?? '');
        return 0;
      }
      case 'search': {
        const q = rest.join(' ');
        if (!q) fail('usage: nexus history search <text>');
        const hits = await ctx.mind.search(q, limit);
        if (a.flags.json) { process.stdout.write(JSON.stringify(hits, null, 2) + '\n'); return 0; }
        if (!hits.length) process.stdout.write('No matches.\n');
        for (const h of hits) process.stdout.write(`${p.bold(h.session_id ?? '-')} ${p.gray(`(${h.kind}${h.session_name ? `, ${h.session_name}` : ''})`)}\n   ${String(h.snippet).replace(/\s+/g, ' ')}\n`);
        return 0;
      }
      case 'export': {
        if (!rest[0]) fail('usage: nexus history export <session> [--format md|json] [--out file]');
        const fmt = a.flags.format === 'json' ? 'json' : 'md';
        const out = a.flags.out ? path.resolve(String(a.flags.out)) : undefined;
        const r = await ctx.mind.exportSession(rest[0], fmt, out).catch((e) => fail(e.message));
        if (r.path) process.stdout.write(`Exported to ${r.path}\n`);
        else process.stdout.write(r.text ?? '');
        return 0;
      }
      case 'delete': case 'rm': {
        if (!rest[0]) fail('usage: nexus history delete <session> [--yes]');
        const s = await ctx.mind.getSession(rest[0], false);
        if (!s) fail(`no session matches "${rest[0]}"`);
        if (!a.flags.yes && !(await confirm(`Delete session ${s.id} (${s.name}) and its messages from memory?`))) { process.stdout.write('Not deleted.\n'); return 1; }
        await ctx.mind.deleteSession(s.id);
        process.stdout.write(`Deleted ${s.id}. (File backups, if any, remain in ${homePaths().backups}.)\n`);
        return 0;
      }
      default:
        fail('usage: nexus history [list [query]|show <id>|search <text>|export <id>|delete <id>]');
    }
  } finally {
    await ctx.close();
  }
}

async function cmdConfig(a: ParsedArgs): Promise<number> {
  const [sub = 'show', key, ...vals] = a.positionals;
  const file = a.flags.project ? projectConfigPath(resolveDir(a)) : homePaths().config;
  const readRaw = (): any => (fs.existsSync(file) ? parseJsonc(fs.readFileSync(file, 'utf8')) : {});
  switch (sub) {
    case 'path':
      process.stdout.write(`${homePaths().config}\n`);
      return 0;
    case 'show': {
      try {
        const { config, sources } = loadConfig(process.cwd());
        process.stdout.write(`// sources: ${sources.length ? sources.join(', ') : 'built-in defaults'}\n${JSON.stringify(config, null, 2)}\n`);
        return 0;
      } catch (e: any) { fail(e.message); }
    }
    case 'get': {
      if (!key) fail('usage: nexus config get <key>');
      const { config } = loadConfig(process.cwd());
      const v = getPath(config, key);
      if (v === undefined) fail(`unknown key ${key}`);
      process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
      return 0;
    }
    case 'set': {
      if (!key || !vals.length) fail('usage: nexus config set <key> <value>   e.g. nexus config set concurrency.maxAgents 2');
      if (getPath(defaultConfig(), key) === undefined && !/^agents\.|^providers\./.test(key)) fail(`unknown key ${key} (see nexus config show)`);
      const next = setPath(readRaw(), key, parseValue(vals.join(' ')));
      const errs = validateConfig(deepMerge(defaultConfig(), next));
      if (errs.length) fail(`not saved:\n  ${errs.join('\n  ')}`);
      saveConfig(file, next);
      process.stdout.write(`Saved ${key} in ${file}\n`);
      return 0;
    }
    case 'edit': {
      if (!fs.existsSync(file)) saveConfig(file, a.flags.project ? {} : defaultConfig());
      const editor = process.env.VISUAL || process.env.EDITOR || 'nano';
      spawnSync(editor, [file], { stdio: 'inherit' });
      try { loadConfig(a.flags.project ? resolveDir(a) : undefined); process.stdout.write('Configuration is valid.\n'); return 0; } catch (e: any) { process.stderr.write(`${e.message}\n`); return 1; }
    }
    case 'validate':
      try { const { sources } = loadConfig(process.cwd()); process.stdout.write(`Configuration is valid (${sources.join(', ') || 'defaults'}).\n`); return 0; } catch (e: any) { process.stderr.write(`${e.message}\n`); return 1; }
    case 'reset':
      if (!a.flags.yes && !(await confirm(`Replace ${file} with the defaults?`))) return 1;
      saveConfig(file, defaultConfig());
      process.stdout.write(`Wrote defaults to ${file}\n`);
      return 0;
    default:
      fail('usage: nexus config [show|get <key>|set <key> <value>|edit|validate|path|reset] [--project]');
  }
}

function cmdInit(a: ParsedArgs): number {
  ensureHomeDirs();
  if (!fs.existsSync(homePaths().config)) saveConfig(homePaths().config, defaultConfig());
  const dir = path.resolve(expandHome(a.positionals[0] ?? String(a.flags.dir ?? process.cwd())));
  fs.mkdirSync(dir, { recursive: true });
  const f = projectConfigPath(dir);
  if (fs.existsSync(f)) {
    process.stdout.write(`${f} already exists.\n`);
    return 0;
  }
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const content = `// Nexus project settings. Values here override ~/.nexus/config.json for this project.
// See docs/CONFIGURATION.md for every option.
{
  "defaultMode": "team",
  "permissions": {
    "mode": "propose"
  }
}
`;
  fs.writeFileSync(f, content);
  process.stdout.write(`Created ${f}\nUser configuration: ${homePaths().config}\nNext: run \`nexus providers\`, then \`nexus\` in ${dir}.\n`);
  return 0;
}

function cmdStop(a: ParsedArgs): number {
  const inst = runningInstances().filter((i) => i.pid !== process.pid);
  if (!inst.length) { process.stdout.write('No running Nexus sessions.\n'); return 0; }
  const targets = a.flags.all || a.positionals.length === 0 ? inst : inst.filter((i) => a.positionals.some((x) => String(i.pid) === x || i.sessionId?.startsWith(x)));
  for (const i of targets) {
    try { process.kill(i.pid, 'SIGTERM'); process.stdout.write(`Stopping pid ${i.pid} (${i.sessionId ?? i.mode ?? ''})\n`); } catch (e: any) { process.stdout.write(`pid ${i.pid}: ${e.message}\n`); }
  }
  return 0;
}

async function cmdRollback(a: ParsedArgs): Promise<number> {
  const id = a.positionals[0];
  if (!id) {
    const list = ChangeManager.sessionsWithBackups();
    if (!list.length) { process.stdout.write('No sessions have file backups.\n'); return 0; }
    for (const s of list) process.stdout.write(`${s.sessionId}  ${s.changes} change(s)  ${s.projectDir}${s.rolledBack ? '  (rolled back)' : ''}\n`);
    process.stdout.write('\nUndo with: nexus rollback <session>\n');
    return 0;
  }
  const match = ChangeManager.sessionsWithBackups().filter((s) => s.sessionId.startsWith(id));
  if (match.length !== 1) fail(match.length ? `"${id}" matches several sessions` : `no backups for "${id}"`);
  if (!a.flags.yes && !(await confirm(`Restore ${match[0].changes} file change(s) made by session ${match[0].sessionId} in ${match[0].projectDir}?`))) return 1;
  for (const l of ChangeManager.rollback(match[0].sessionId)) process.stdout.write(`${l}\n`);
  return 0;
}

function runScript(name: string, args: string[]): number {
  const r = spawnSync('/bin/bash', [scriptPath(name), ...args], { stdio: 'inherit' });
  return r.status ?? 1;
}

async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  if (a.errors.length) fail(`${a.errors.join('; ')}\nRun \`nexus help\` for usage.`);
  if (a.flags.version) { process.stdout.write(`nexus ${VERSION}\n`); return 0; }
  if (a.flags.help || a.command === 'help') { process.stdout.write(HELP); return 0; }
  const cmd = a.command;
  if (cmd === null || cmd === 'start') {
    if (!process.stdout.isTTY || !process.stdin.isTTY) { process.stdout.write(HELP); return 0; }
    const dir = resolveDir(a);
    let mode = (a.flags.mode as Mode | undefined) ?? loadConfig(dir).config.defaultMode;
    if (!MODES.includes(mode)) fail(`unknown mode "${mode}"`);
    return runSession(a, mode, '', dir);
  }
  if (MODE_COMMANDS.includes(cmd as Mode)) {
    const mode = cmd as Mode;
    let dir = resolveDir(a);
    let words = a.positionals;
    if ((mode === 'review' || mode === 'debug') && words[0] && fs.existsSync(expandHome(words[0])) && fs.statSync(expandHome(words[0])).isDirectory()) {
      dir = path.resolve(expandHome(words[0]));
      words = words.slice(1);
    }
    let objective = words.join(' ').trim();
    if (!objective && mode === 'review') objective = 'Review this project: code quality, correctness, security and architecture.';
    if (!objective && mode === 'debug') objective = 'Find and fix the bugs and failures in this project.';
    return runSession(a, mode, objective, dir);
  }
  switch (cmd) {
    case 'resume': {
      const id = a.positionals[0];
      if (!id) fail('usage: nexus resume <session> [follow-up]');
      const ctx = await createContext({ projectDir: process.cwd(), detect: false });
      const rec = await ctx.mind.getSession(id, false);
      await ctx.close();
      if (!rec) fail(`no saved session matches "${id}" (see nexus history)`);
      const dir = fs.existsSync(rec.project_dir) ? rec.project_dir : resolveDir(a);
      const mode = (a.flags.mode as Mode) ?? (MODES.includes(rec.mode as Mode) ? rec.mode as Mode : 'team');
      return runSession(a, mode, a.positionals.slice(1).join(' '), dir, rec.id);
    }
    case 'providers': return cmdProviders(a);
    case 'agents': return cmdAgents(a);
    case 'roles': return cmdRoles(a);
    case 'models': case 'model': return cmdModels(a);
    case 'usage': case 'stats': return cmdUsage(a);
    case 'status': return cmdStatus(a);
    case 'history': return cmdHistory(a);
    case 'config': return cmdConfig(a);
    case 'init': return cmdInit(a);
    case 'stop': return cmdStop(a);
    case 'rollback': return cmdRollback(a);
    case 'doctor': return runScript('doctor.sh', a.positionals);
    case 'uninstall': return runScript('uninstall.sh', a.positionals);
    case 'version': process.stdout.write(`nexus ${VERSION}\n`); return 0;
    default:
      fail(`unknown command "${cmd}". Run \`nexus help\`.`);
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((e) => {
    try { process.stdout.write('\x1b[?2004l\x1b[?25h\x1b[?1049l'); } catch { /* ignore */ }
    if (e instanceof ConfigError) fail(e.message);
    process.stderr.write(`nexus: ${e?.stack ?? e}\n`);
    process.exit(1);
  });
