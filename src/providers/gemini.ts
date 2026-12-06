import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NexusConfig } from '../core/config';
import { capture, ProcessRunner } from '../core/runner';
import { childEnv, detectLimit, locate, versionFrom } from './base';
import type { Invocation, LineParser, Provider, ProviderRequest, ProviderStatus, StreamEvent } from './types';

/**
 * Google Gemini CLI (`gemini`), using "Login with Google" (Gemini Code Assist /
 * Google AI Pro/Ultra subscriptions, or the free personal tier).
 *
 * Verified against @google/gemini-cli 0.72 (`--help` and its stream formatter):
 * `gemini -o stream-json --approval-mode plan -p <text>` with the request on stdin
 * (the -p text is appended to stdin). JSONL events: init, message
 * {role:"assistant", content, delta:true}, tool_use, tool_result, error, result.
 * The auth type is read from ~/.gemini/settings.json (only the selected type is
 * read; credential files are checked for existence, never opened).
 * Not integration-tested here because no Google-authenticated Gemini CLI was available.
 */
const NOTE_RETIRED = 'Google retired Gemini CLI sign-in for personal accounts on 18 June 2026; Gemini Code Assist Standard/Enterprise accounts still work';

export class GeminiProvider implements Provider {
  readonly id = 'gemini' as const;
  readonly name = 'Gemini CLI';
  readonly binaryName = 'gemini';

  static authType(home = os.homedir()): string | null {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8'));
      return s?.security?.auth?.selectedType ?? s?.selectedAuthType ?? null;
    } catch {
      return null;
    }
  }

  async detect(runner: ProcessRunner, config: NexusConfig): Promise<ProviderStatus> {
    const base: ProviderStatus = {
      id: this.id, name: this.name, installed: false, binary: null, version: null, auth: 'unknown',
      billing: 'subscription', usable: false, reason: '', verification: 'flags-verified', model: config.providers.gemini.model,
    };
    const bin = locate(this.binaryName);
    if (!bin) return { ...base, reason: 'not installed. Only useful with a Gemini Code Assist Standard/Enterprise account: Google retired personal-account sign-in on 18 June 2026' };
    base.installed = true;
    base.binary = bin;
    const v = await capture(runner, bin, ['--version'], { env: childEnv(config), timeoutMs: 30000 });
    base.version = versionFrom(v.stdout + v.stderr);
    const type = GeminiProvider.authType();
    const credsExist = fs.existsSync(path.join(os.homedir(), '.gemini', 'oauth_creds.json'));
    if (type === 'oauth-personal' || type === 'cloud-shell' || (!type && (credsExist || !!process.env.GOOGLE_GENAI_USE_GCA))) {
      if (!credsExist && type === 'oauth-personal' && !process.env.GOOGLE_GENAI_USE_GCA) {
        return { ...base, auth: 'not-logged-in', reason: `Login with Google selected but no cached login. ${NOTE_RETIRED}` };
      }
      const enabled = config.providers.gemini.enabled;
      return { ...base, auth: 'subscription', usable: enabled, reason: enabled ? 'Login with Google' : 'disabled in config (providers.gemini.enabled)' };
    }
    if (type === 'gemini-api-key' || type === 'vertex-ai') {
      const usable = config.providers.allowPaidApiKeys;
      return { ...base, auth: type === 'vertex-ai' ? 'cloud-credentials' : 'api-key', billing: 'paid-api', usable,
        reason: usable ? `${type} auth (allowed by config)` : `${type} auth may be billed per request; run \`gemini\`, use /auth to pick Login with Google, or set providers.allowPaidApiKeys` };
    }
    return { ...base, auth: 'not-logged-in', reason: `no Gemini login found. ${NOTE_RETIRED}` };
  }

  invocation(req: ProviderRequest, binary: string, config: NexusConfig): Invocation {
    const model = req.model ?? config.providers.gemini.model;
    const args = ['-o', 'stream-json', '--approval-mode', 'plan'];
    if (model) args.push('-m', model);
    args.push(...config.providers.gemini.extraArgs, '-p', 'Carry out the request above.');
    return { cmd: binary, args, stdin: `${req.systemPrompt}\n\n---\n\n${req.prompt}\n`, env: childEnv(config) };
  }

  parser(): LineParser {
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
      switch (ev.type) {
        case 'init':
          return ev.model ? [{ type: 'model', model: ev.model }] : [];
        case 'message':
          return ev.role === 'assistant' && typeof ev.content === 'string' ? [{ type: 'text', text: ev.content }] : [];
        case 'error': {
          const msg = String(ev.message ?? 'Gemini error');
          const lim = detectLimit(msg);
          return lim ? [lim, { type: 'error', message: msg }] : [{ type: 'error', message: msg }];
        }
        case 'result': {
          if (ev.status === 'error') {
            const msg = String(ev.error?.message ?? 'Gemini error');
            const lim = detectLimit(msg);
            return [...(lim ? [lim] : []), { type: 'error', message: msg }, { type: 'final', isError: true }];
          }
          const st = ev.stats;
          const n = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : undefined);
          return st && typeof st === 'object' && (n(st.input_tokens) !== undefined || n(st.output_tokens) !== undefined)
            ? [{ type: 'tokens', input: n(st.input_tokens), output: n(st.output_tokens), cached: n(st.cached) }, { type: 'final' }]
            : [{ type: 'final' }];
        }
        default:
          return [];
      }
    };
  }
}
