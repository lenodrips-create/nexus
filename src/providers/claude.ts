import type { NexusConfig } from '../core/config';
import { capture, ProcessRunner } from '../core/runner';
import { childEnv, detectLimit, locate, versionFrom } from './base';
import type { Invocation, LineParser, Provider, ProviderRequest, ProviderStatus, StreamEvent } from './types';

/**
 * Claude Code CLI (`claude`), using the user's Claude Pro/Max subscription login.
 *
 * Verified against Claude Code 2.1.x and integration-tested:
 *   claude auth status            -> JSON {loggedIn, authMethod, apiProvider}
 *   claude -p --output-format stream-json --verbose --include-partial-messages
 *          --tools "" --strict-mcp-config --no-session-persistence --system-prompt <role>
 *   prompt on stdin; events: system/init, stream_event(content_block_delta.text_delta),
 *   assistant, rate_limit_event, result.
 * `--tools ""` disables Claude Code's built-in tools: Nexus' own permission system
 * decides which file changes and commands happen.
 */
export class ClaudeProvider implements Provider {
  readonly id = 'claude' as const;
  readonly name = 'Claude Code';
  readonly binaryName = 'claude';

  async detect(runner: ProcessRunner, config: NexusConfig): Promise<ProviderStatus> {
    const base: ProviderStatus = {
      id: this.id, name: this.name, installed: false, binary: null, version: null, auth: 'unknown',
      billing: 'subscription', usable: false, reason: '', verification: 'integration-tested', model: config.providers.claude.model,
    };
    const bin = locate(this.binaryName);
    if (!bin) return { ...base, reason: 'not installed — see https://docs.anthropic.com/en/docs/claude-code (npm install -g @anthropic-ai/claude-code or the native installer)' };
    base.installed = true;
    base.binary = bin;
    const env = childEnv(config);
    const v = await capture(runner, bin, ['--version'], { env, timeoutMs: 20000 });
    base.version = versionFrom(v.stdout);
    const s = await capture(runner, bin, ['auth', 'status'], { env, timeoutMs: 30000 });
    let info: any = null;
    try {
      info = JSON.parse(s.stdout.slice(s.stdout.indexOf('{')));
    } catch {
      /* older versions print text */
    }
    if (!info) {
      return { ...base, reason: 'installed, but `claude auth status` did not return JSON; update Claude Code (claude update)' };
    }
    if (!info.loggedIn) {
      return { ...base, auth: 'not-logged-in', reason: 'not logged in — run `claude` once and sign in with your Claude subscription (/login)' };
    }
    const method = String(info.authMethod ?? '');
    const provider = String(info.apiProvider ?? 'firstParty');
    if (provider !== 'firstParty') {
      const usable = config.providers.allowPaidApiKeys;
      return { ...base, auth: 'cloud-credentials', billing: 'paid-api', usable,
        reason: usable ? `using ${provider} cloud credentials (pay-per-use, allowed by config)` : `configured for ${provider} (pay-per-use cloud billing); disabled because providers.allowPaidApiKeys is false` };
    }
    if (/api.?key/i.test(method)) {
      const usable = config.providers.allowPaidApiKeys;
      return { ...base, auth: 'api-key', billing: 'paid-api', usable,
        reason: usable ? 'logged in with an API key (pay-per-token, allowed by config)' : 'logged in with an API key (pay-per-token billing); run `claude auth login` with your subscription account, or set providers.allowPaidApiKeys' };
    }
    return { ...base, auth: 'subscription', usable: config.providers.claude.enabled,
      reason: config.providers.claude.enabled ? `logged in (${method || 'subscription'})` : 'disabled in config (providers.claude.enabled)' };
  }

  invocation(req: ProviderRequest, binary: string, config: NexusConfig): Invocation {
    const model = req.model ?? config.providers.claude.model;
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands',
      '--system-prompt', req.systemPrompt,
    ];
    if (model) args.push('--model', model);
    args.push(...config.providers.claude.extraArgs);
    return { cmd: binary, args, stdin: req.prompt, env: childEnv(config) };
  }

  parser(): LineParser {
    let sawDelta = false;
    return (line, stream): StreamEvent[] => {
      if (stream === 'stderr') {
        const lim = detectLimit(line);
        return lim ? [lim] : [];
      }
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return line.trim() ? [{ type: 'text', text: line + '\n' }] : [];
      }
      switch (ev.type) {
        case 'system':
          return ev.subtype === 'init' && ev.model ? [{ type: 'model', model: ev.model }] : [];
        case 'stream_event': {
          const e = ev.event;
          if (e?.type === 'message_start' && e.message?.model) return [{ type: 'model', model: e.message.model }];
          if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
            sawDelta = true;
            return [{ type: 'text', text: e.delta.text }];
          }
          return [];
        }
        case 'assistant': {
          if (sawDelta) return [];
          const text = (ev.message?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
          return text ? [{ type: 'text', text }] : [];
        }
        case 'rate_limit_event': {
          const r = ev.rate_limit_info ?? {};
          const status = r.status === 'rejected' ? 'limited' : r.status === 'allowed_warning' ? 'warning' : 'ok';
          const pct = typeof r.utilization === 'number' ? Math.round(r.utilization * 100) : undefined;
          const window = String(r.rateLimitType ?? 'usage').replace(/_/g, '-');
          const msg = status === 'limited'
            ? `Claude ${window} usage limit reached`
            : status === 'warning' ? `Claude ${window} usage at ${pct ?? '?'}%` : `Claude usage OK`;
          return [{ type: 'usage', status, message: msg, resetsAt: r.resetsAt, utilization: r.utilization }];
        }
        case 'result': {
          const isError = !!ev.is_error || (typeof ev.subtype === 'string' && ev.subtype.startsWith('error'));
          const out: StreamEvent[] = [];
          if (isError) {
            const msg = typeof ev.result === 'string' ? ev.result : ev.subtype;
            const lim = detectLimit(msg ?? '');
            if (lim) out.push(lim);
            out.push({ type: 'error', message: msg || 'Claude returned an error' });
          }
          const u = ev.usage;
          if (u && typeof u === 'object') {
            const n = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : 0);
            out.push({
              type: 'tokens',
              input: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens),
              cached: n(u.cache_read_input_tokens),
              output: n(u.output_tokens),
              costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
            });
          }
          out.push({ type: 'final', text: typeof ev.result === 'string' ? ev.result : undefined, isError });
          return out;
        }
        default:
          return [];
      }
    };
  }
}
