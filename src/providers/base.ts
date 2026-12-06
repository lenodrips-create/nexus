import type { NexusConfig } from '../core/config';
import { which } from '../core/paths';
import type { StreamEvent } from './types';

/**
 * Environment variables that would switch an official CLI from the user's
 * subscription login to pay-per-token API billing. They are removed from the
 * child environment unless the user explicitly opts in with
 * providers.allowPaidApiKeys = true. This prevents a *silent* fallback to paid APIs.
 */
export const PAID_KEY_VARS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'AZURE_OPENAI_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
];

export function childEnv(config: NexusConfig, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
  if (!config.providers.allowPaidApiKeys) for (const k of PAID_KEY_VARS) delete env[k];
  // Make sure CLIs installed in common macOS locations are found even from a minimal PATH.
  env.PATH = [env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':');
  env.NO_COLOR = '1';
  env.TERM = 'dumb';
  return { ...env, ...extra };
}

export function presentPaidKeys(): string[] {
  return PAID_KEY_VARS.filter((k) => !!process.env[k]);
}

export function locate(bin: string): string | null {
  return which(bin);
}

export function firstLine(s: string): string {
  return (s.split('\n').find((l) => l.trim()) ?? '').trim();
}

export function versionFrom(s: string): string | null {
  const m = s.match(/\d+\.\d+(?:\.\d+)?(?:[-.\w]*)?/);
  return m ? m[0] : null;
}

const LIMIT_RE = /(usage limit|rate.?limit|quota (?:exceeded|exhausted)|resource_exhausted|too many requests|\b429\b|limit reached|hit your (?:usage )?limit|out of (?:credits|premium requests))/i;

export function detectLimit(text: string): StreamEvent | null {
  if (!LIMIT_RE.test(text)) return null;
  return { type: 'usage', status: 'limited', message: text.trim().slice(0, 300) };
}

/** Plain-text CLIs: every stdout line is response text. */
export function plainTextParser(): (line: string, stream: 'stdout' | 'stderr') => StreamEvent[] {
  return (line, stream) => {
    if (stream === 'stderr') {
      const lim = detectLimit(line);
      return lim ? [lim] : [];
    }
    return [{ type: 'text', text: line + '\n' }];
  };
}
