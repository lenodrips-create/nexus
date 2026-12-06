import * as fs from 'node:fs';
import * as path from 'node:path';
import { homePaths } from './paths';

/** The 25 jobs an agent can be given. Each enabled role is one agent with its own AI model. */
export const ROLE_IDS = [
  'architect', 'developer', 'reviewer', 'debugger', 'security', 'researcher', 'pm',
  'frontend', 'backend', 'database', 'devops', 'tester', 'writer', 'designer', 'performance', 'accessibility',
  'api', 'mobile', 'data', 'ml', 'refactorer', 'release', 'product', 'compliance', 'localization',
] as const;
/** Roles that are switched on out of the box; the others are opt-in. */
export const DEFAULT_ROLES: readonly RoleId[] = ['architect', 'developer', 'reviewer', 'debugger', 'security', 'researcher', 'pm'];
export type RoleId = (typeof ROLE_IDS)[number];

export const PROVIDER_IDS = ['claude', 'codex', 'gemini', 'copilot', 'ollama', 'mock'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const MODES = ['solo', 'team', 'debate', 'develop', 'debug', 'review', 'parallel', 'research'] as const;
export type Mode = (typeof MODES)[number];

export type PermissionMode = 'read-only' | 'propose' | 'auto-edit';

export interface AgentConfig {
  enabled: boolean;
  provider: ProviderId | null;
  model: string | null;
}

export interface ProviderConfig {
  enabled: boolean;
  model: string | null;
  /** Extra model names you use with this provider, offered when switching models. */
  models: string[];
  extraArgs: string[];
}

/** Model names are passed to the CLIs as one argument; they may not look like flags or contain spaces. */
export const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]{0,99}$/;
export const isModelName = (m: unknown): m is string => typeof m === 'string' && MODEL_NAME_RE.test(m);

export interface NexusConfig {
  version: number;
  defaultProvider: ProviderId | null;
  defaultMode: Mode;
  projectDir: string | null;
  agents: Record<RoleId, AgentConfig>;
  providers: Record<Exclude<ProviderId, 'mock'>, ProviderConfig> & { allowPaidApiKeys: boolean };
  concurrency: { maxAgents: number };
  collaboration: {
    maxTurns: number;
    maxFollowupRounds: number;
    maxFixIterations: number;
    debateParticipants: RoleId[];
    debateRounds: number;
  };
  timeouts: { agentTurnSeconds: number; stallSeconds: number; commandSeconds: number; sessionMinutes: number };
  theme: { name: 'default' | 'mono' | 'high-contrast'; color: 'auto' | 'always' | 'never'; unicode: 'auto' | 'always' | 'never' };
  memory: { enabled: boolean; contextBudgetChars: number; recentMessages: number; retainSessions: number; includeFileContents: boolean; maxFileContextChars: number };
  permissions: {
    mode: PermissionMode;
    commandAllowlist: string[];
    allowOutsideProject: boolean;
    backups: boolean;
    protectedPaths: string[];
  };
}

const agent = (enabled = true, provider: ProviderId | null = null): AgentConfig => ({ enabled, provider, model: null });
const defaultAgents = (): Record<RoleId, AgentConfig> =>
  Object.fromEntries(ROLE_IDS.map((r) => [r, agent(DEFAULT_ROLES.includes(r))])) as Record<RoleId, AgentConfig>;
const prov = (enabled = true, model: string | null = null): ProviderConfig => ({ enabled, model, models: [], extraArgs: [] });

export function defaultConfig(): NexusConfig {
  return {
    version: 1,
    defaultProvider: null,
    defaultMode: 'team',
    projectDir: null,
    agents: defaultAgents(),
    providers: {
      claude: prov(), codex: prov(), gemini: prov(), copilot: prov(), ollama: prov(true, null),
      allowPaidApiKeys: false,
    },
    concurrency: { maxAgents: 3 },
    collaboration: {
      maxTurns: 40,
      maxFollowupRounds: 2,
      maxFixIterations: 2,
      debateParticipants: ['architect', 'developer', 'reviewer'],
      debateRounds: 1,
    },
    timeouts: { agentTurnSeconds: 600, stallSeconds: 120, commandSeconds: 300, sessionMinutes: 120 },
    theme: { name: 'default', color: 'auto', unicode: 'auto' },
    memory: { enabled: true, contextBudgetChars: 24000, recentMessages: 10, retainSessions: 200, includeFileContents: true, maxFileContextChars: 30000 },
    permissions: {
      mode: 'propose',
      commandAllowlist: [
        'npm test', 'npm run test', 'npm run build', 'npm run lint', 'npx tsc --noEmit', 'yarn test', 'pnpm test',
        'cargo build', 'cargo test', 'cargo check', 'cargo clippy', 'pytest', 'python3 -m pytest', 'python3 -m unittest',
        'go build', 'go test', 'go vet', 'make test', 'swift build', 'swift test',
        'git status', 'git diff', 'git log', 'ls', 'pwd',
      ],
      allowOutsideProject: false,
      backups: true,
      protectedPaths: ['.env', '.env.*', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*', '.ssh/**', '.aws/**', '.git/**', '.npmrc', '.netrc', '*credentials*', '*.p12', '*.keychain*'],
    },
  };
}

function isObj(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge where arrays and scalars from `over` replace those in `base`. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObj(over)) return base;
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...(base as any) };
  for (const [k, v] of Object.entries(over)) {
    if (isObj(v) && isObj(out[k])) out[k] = deepMerge(out[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

/** JSON with // and /* *\/ comments allowed, so the config file can be annotated. */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += n ?? ''; i++; } else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function validateConfig(c: any): string[] {
  const errs: string[] = [];
  const num = (v: any, name: string, min: number, max: number) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) errs.push(`${name} must be a number between ${min} and ${max}`);
  };
  if (!isObj(c)) return ['config must be a JSON object'];
  if (c.defaultProvider !== null && !PROVIDER_IDS.includes(c.defaultProvider)) errs.push(`defaultProvider must be one of ${PROVIDER_IDS.join(', ')} or null`);
  if (!MODES.includes(c.defaultMode)) errs.push(`defaultMode must be one of ${MODES.join(', ')}`);
  if (c.projectDir !== null && typeof c.projectDir !== 'string') errs.push('projectDir must be a string or null');
  if (!isObj(c.agents)) errs.push('agents must be an object');
  else {
    for (const [k, a] of Object.entries<any>(c.agents)) {
      if (!ROLE_IDS.includes(k as RoleId)) { errs.push(`agents.${k} is not a known role (${ROLE_IDS.join(', ')})`); continue; }
      if (!isObj(a)) { errs.push(`agents.${k} must be an object`); continue; }
      if (typeof a.enabled !== 'boolean') errs.push(`agents.${k}.enabled must be true or false`);
      if (a.provider !== null && !PROVIDER_IDS.includes(a.provider)) errs.push(`agents.${k}.provider must be a provider id or null`);
      if (a.model !== null && !isModelName(a.model)) errs.push(`agents.${k}.model must be a model name (letters, digits, . _ : / @ + -) or null`);
    }
  }
  if (!isObj(c.providers)) errs.push('providers must be an object');
  else {
    if (typeof c.providers.allowPaidApiKeys !== 'boolean') errs.push('providers.allowPaidApiKeys must be true or false');
    for (const id of ['claude', 'codex', 'gemini', 'copilot', 'ollama']) {
      const p = c.providers[id];
      if (!isObj(p)) { errs.push(`providers.${id} must be an object`); continue; }
      if (typeof p.enabled !== 'boolean') errs.push(`providers.${id}.enabled must be true or false`);
      if (p.model !== null && !isModelName(p.model)) errs.push(`providers.${id}.model must be a model name (letters, digits, . _ : / @ + -) or null`);
      if (!Array.isArray(p.models) || p.models.some((m: unknown) => !isModelName(m))) errs.push(`providers.${id}.models must be an array of model names`);
      if (!Array.isArray(p.extraArgs) || p.extraArgs.some((a: unknown) => typeof a !== 'string')) errs.push(`providers.${id}.extraArgs must be an array of strings`);
      else {
        const banned = p.extraArgs.filter((a: string) => /dangerously|skip-permissions|bypass|yolo|allow-all|full-access/i.test(a));
        if (banned.length) errs.push(`providers.${id}.extraArgs may not disable provider safety controls: ${banned.join(' ')}`);
      }
    }
  }
  if (!isObj(c.concurrency)) errs.push('concurrency must be an object');
  else num(c.concurrency.maxAgents, 'concurrency.maxAgents', 1, 16);
  if (!isObj(c.collaboration)) errs.push('collaboration must be an object');
  else {
    num(c.collaboration.maxTurns, 'collaboration.maxTurns', 1, 500);
    num(c.collaboration.maxFollowupRounds, 'collaboration.maxFollowupRounds', 0, 10);
    num(c.collaboration.maxFixIterations, 'collaboration.maxFixIterations', 0, 10);
    num(c.collaboration.debateRounds, 'collaboration.debateRounds', 1, 5);
    const dp = c.collaboration.debateParticipants;
    if (!Array.isArray(dp) || dp.length < 2 || dp.some((r: any) => !ROLE_IDS.includes(r))) errs.push('collaboration.debateParticipants must list at least two role ids');
  }
  if (!isObj(c.timeouts)) errs.push('timeouts must be an object');
  else {
    num(c.timeouts.agentTurnSeconds, 'timeouts.agentTurnSeconds', 10, 7200);
    num(c.timeouts.stallSeconds, 'timeouts.stallSeconds', 5, 3600);
    num(c.timeouts.commandSeconds, 'timeouts.commandSeconds', 5, 7200);
    num(c.timeouts.sessionMinutes, 'timeouts.sessionMinutes', 1, 1440);
  }
  if (!isObj(c.theme)) errs.push('theme must be an object');
  else {
    if (!['default', 'mono', 'high-contrast'].includes(c.theme.name)) errs.push('theme.name must be default, mono or high-contrast');
    if (!['auto', 'always', 'never'].includes(c.theme.color)) errs.push('theme.color must be auto, always or never');
    if (!['auto', 'always', 'never'].includes(c.theme.unicode)) errs.push('theme.unicode must be auto, always or never');
  }
  if (!isObj(c.memory)) errs.push('memory must be an object');
  else {
    if (typeof c.memory.enabled !== 'boolean') errs.push('memory.enabled must be true or false');
    num(c.memory.contextBudgetChars, 'memory.contextBudgetChars', 2000, 400000);
    num(c.memory.recentMessages, 'memory.recentMessages', 1, 200);
    num(c.memory.retainSessions, 'memory.retainSessions', 1, 100000);
    num(c.memory.maxFileContextChars, 'memory.maxFileContextChars', 0, 400000);
    if (typeof c.memory.includeFileContents !== 'boolean') errs.push('memory.includeFileContents must be true or false');
  }
  if (!isObj(c.permissions)) errs.push('permissions must be an object');
  else {
    if (!['read-only', 'propose', 'auto-edit'].includes(c.permissions.mode)) errs.push('permissions.mode must be read-only, propose or auto-edit');
    if (!Array.isArray(c.permissions.commandAllowlist) || c.permissions.commandAllowlist.some((s: any) => typeof s !== 'string')) errs.push('permissions.commandAllowlist must be an array of strings');
    else if (c.permissions.commandAllowlist.some((s: string) => /^\s*(sudo|su|doas)\b/.test(s))) errs.push('permissions.commandAllowlist may not contain sudo/su/doas');
    if (typeof c.permissions.allowOutsideProject !== 'boolean') errs.push('permissions.allowOutsideProject must be true or false');
    if (typeof c.permissions.backups !== 'boolean') errs.push('permissions.backups must be true or false');
    if (!Array.isArray(c.permissions.protectedPaths)) errs.push('permissions.protectedPaths must be an array');
  }
  return errs;
}

export class ConfigError extends Error {
  constructor(readonly file: string, readonly problems: string[]) {
    super(`Invalid configuration in ${file}:\n  - ${problems.join('\n  - ')}`);
  }
}

function readJsonFile(file: string): unknown {
  if (!fs.existsSync(file)) return undefined;
  try {
    return parseJsonc(fs.readFileSync(file, 'utf8'));
  } catch (e: any) {
    throw new ConfigError(file, [`cannot parse: ${e.message}`]);
  }
}

export function projectConfigPath(dir: string): string {
  return path.join(dir, '.nexus', 'config.json');
}

/** User config (~/.nexus/config.json) overlaid with the project's .nexus/config.json. */
export function loadConfig(projectDir?: string): { config: NexusConfig; sources: string[] } {
  let cfg = defaultConfig();
  const sources: string[] = [];
  const userFile = homePaths().config;
  const user = readJsonFile(userFile);
  if (user !== undefined) {
    cfg = deepMerge(cfg, user);
    sources.push(userFile);
  }
  if (projectDir) {
    const pf = projectConfigPath(projectDir);
    const proj = readJsonFile(pf);
    if (proj !== undefined) {
      cfg = deepMerge(cfg, proj);
      sources.push(pf);
    }
  }
  const errs = validateConfig(cfg);
  if (errs.length) throw new ConfigError(sources.join(' + ') || 'defaults', errs);
  return { config: cfg, sources };
}

/** Read a config file (or {}), let `edit` change it, validate the result against the defaults, then save. */
export function updateConfigFile(file: string, edit: (raw: any) => void): void {
  const raw = fs.existsSync(file) ? parseJsonc(fs.readFileSync(file, 'utf8')) : {};
  edit(raw);
  const errs = validateConfig(deepMerge(defaultConfig(), raw));
  if (errs.length) throw new ConfigError(file, errs);
  saveConfig(file, raw);
}

export function saveConfig(file: string, cfg: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

export function getPath(obj: any, key: string): unknown {
  return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** Parse a CLI value: JSON when it parses (numbers, booleans, arrays, null), else a string. */
export function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function setPath(obj: any, key: string, value: unknown): any {
  const parts = key.split('.');
  const root = JSON.parse(JSON.stringify(obj ?? {}));
  let cur = root;
  for (const p of parts.slice(0, -1)) {
    if (!isObj(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
  return root;
}
