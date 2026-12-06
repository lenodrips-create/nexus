import type { NexusConfig } from '../core/config';
import { capture, ProcessRunner } from '../core/runner';
import { childEnv, detectLimit, locate, versionFrom } from './base';
import type { Invocation, LineParser, Provider, ProviderRequest, ProviderStatus, StreamEvent } from './types';

/**
 * OpenAI Codex CLI (`codex`), using a ChatGPT Plus/Pro/Team subscription login.
 *
 * Verified against codex-cli 0.174 (`codex exec --help`, `codex login status`, event
 * names in the binary): `codex exec --json --sandbox read-only --skip-git-repo-check
 * --ephemeral --color never -` reads the prompt from stdin and prints JSONL events
 * (thread.started, turn.started, item.started/updated/completed with item.type
 * "agent_message", turn.completed, turn.failed, error).
 * Not integration-tested here because no ChatGPT-authenticated Codex was available.
 */
export class CodexProvider implements Provider {
  readonly id = 'codex' as const;
  readonly name = 'OpenAI Codex CLI';
  readonly binaryName = 'codex';

  async detect(runner: ProcessRunner, config: NexusConfig): Promise<ProviderStatus> {
    const base: ProviderStatus = {
      id: this.id, name: this.name, installed: false, binary: null, version: null, auth: 'unknown',
      billing: 'subscription', usable: false, reason: '', verification: 'flags-verified', model: config.providers.codex.model,
    };
    const bin = locate(this.binaryName);
    if (!bin) return { ...base, reason: 'not installed — npm install -g @openai/codex (or brew install codex), then `codex login`' };
    base.installed = true;
    base.binary = bin;
    const env = childEnv(config);
    const v = await capture(runner, bin, ['--version'], { env, timeoutMs: 20000 });
    base.version = versionFrom(v.stdout + v.stderr);
    const s = await capture(runner, bin, ['login', 'status'], { env, timeoutMs: 30000 });
    const text = `${s.stdout}\n${s.stderr}`;
    if (/Logged in using ChatGPT/i.test(text)) {
      const enabled = config.providers.codex.enabled;
      return { ...base, auth: 'subscription', usable: enabled, reason: enabled ? 'logged in with ChatGPT (subscription)' : 'disabled in config (providers.codex.enabled)' };
    }
    if (/Logged in using/i.test(text)) {
      const how = (text.match(/Logged in using ([^\n.-]+)/i)?.[1] ?? 'credentials').trim();
      const usable = config.providers.allowPaidApiKeys;
      return { ...base, auth: 'api-key', billing: 'paid-api', usable,
        reason: usable ? `logged in using ${how} (pay-per-use, allowed by config)` : `logged in using ${how}, which is billed per use; run \`codex login\` and choose "Sign in with ChatGPT", or set providers.allowPaidApiKeys` };
    }
    if (/Not logged in/i.test(text)) return { ...base, auth: 'not-logged-in', reason: 'not logged in — run `codex login` and choose "Sign in with ChatGPT"' };
    return { ...base, reason: `could not determine login state: ${text.trim().slice(0, 120)}` };
  }

  invocation(req: ProviderRequest, binary: string, config: NexusConfig): Invocation {
    const model = req.model ?? config.providers.codex.model;
    const args = ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '-C', req.cwd];
    if (model) args.push('-m', model);
    args.push(...config.providers.codex.extraArgs, '-');
    // Codex exec has no separate system-prompt flag; the role brief leads the prompt.
    return { cmd: binary, args, stdin: `${req.systemPrompt}\n\n---\n\n${req.prompt}`, env: childEnv(config) };
  }

  parser(): LineParser {
    const seen = new Map<string, number>();
    return (line, stream): StreamEvent[] => {
      if (stream === 'stderr') {
        const lim = detectLimit(line);
        return lim ? [lim] : [];
      }
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return [];
      }
      const item = ev.item;
      if ((ev.type === 'item.updated' || ev.type === 'item.completed') && item?.type === 'agent_message' && typeof item.text === 'string') {
        const id = String(item.id ?? 'msg');
        const prev = seen.get(id) ?? 0;
        const delta = item.text.slice(prev);
        seen.set(id, item.text.length);
        const out: StreamEvent[] = delta ? [{ type: 'text', text: delta }] : [];
        if (ev.type === 'item.completed') out.push({ type: 'text', text: '\n' });
        return out;
      }
      if (ev.type === 'turn.failed' || ev.type === 'error') {
        const msg = String(ev.error?.message ?? ev.message ?? 'Codex reported an error');
        const lim = detectLimit(msg);
        return lim ? [lim, { type: 'error', message: msg }] : [{ type: 'error', message: msg }];
      }
      if (ev.type === 'turn.completed') {
        const u = ev.usage;
        const n = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : undefined);
        return u && typeof u === 'object'
          ? [{ type: 'tokens', input: n(u.input_tokens), cached: n(u.cached_input_tokens), output: n(u.output_tokens) }, { type: 'final' }]
          : [{ type: 'final' }];
      }
      return [];
    };
  }
}
