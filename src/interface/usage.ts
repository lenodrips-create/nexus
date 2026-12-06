import type { UsageGroup, UsageReport } from '../core/mind';
import { padEnd, Painter, truncate, wrap } from './ansi';

/** 12,345 → "12.3k"; 1,234,567 → "1.23M". */
export function compact(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return String(Math.round(n));
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Tokens the CLIs reported, plus a clearly marked estimate for turns from CLIs that report none. */
function tokensText(g: UsageGroup): string {
  if (g.tokens_known && !g.estimated_tokens) return compact(g.tokens);
  if (!g.tokens_known) return `~${compact(g.estimated_tokens)}`;
  return `${compact(g.tokens)} +~${compact(g.estimated_tokens)}`;
}

function bar(share: number, width: number, p: Painter): string {
  const n = Math.max(0, Math.min(width, Math.round((share / 100) * width)));
  const full = p.g.full;
  const empty = p.g.light;
  return p.accent(full.repeat(n)) + p.gray(empty.repeat(width - n));
}

function table(title: string, rows: UsageGroup[], W: number, p: Painter, label: (k: string) => string = (k) => k): string[] {
  if (!rows.length) return [];
  const nameW = Math.min(30, Math.max(12, ...rows.map((r) => label(r.key).length + 1)));
  const barW = W >= 110 ? 20 : W >= 90 ? 12 : 0;
  const out = [p.bold(title)];
  out.push(truncate(p.gray(`  ${padEnd('', nameW)}${padEnd('turns', 7)}${barW ? padEnd('share', barW + 8) : padEnd('share', 7)}${padEnd('ok', 6)}${padEnd('avg time', 10)}tokens`), W));
  for (const r of rows) {
    const shareCol = barW ? `${bar(r.share, barW, p)} ${padEnd(`${r.share.toFixed(0)}%`, 6)}` : padEnd(`${r.share.toFixed(0)}%`, 7);
    const okCol = r.success_rate >= 95 ? p.green(padEnd(`${r.success_rate.toFixed(0)}%`, 6)) : r.success_rate >= 75 ? p.yellow(padEnd(`${r.success_rate.toFixed(0)}%`, 6)) : p.red(padEnd(`${r.success_rate.toFixed(0)}%`, 6));
    out.push(truncate(`  ${padEnd(label(r.key), nameW)}${padEnd(String(r.turns), 7)}${shareCol}${okCol}${padEnd(`${r.avg_seconds}s`, 10)}${padEnd(tokensText(r), 14)}${r.limited ? p.red(`${r.limited} limited`) : ''}`, W));
  }
  out.push('');
  return out;
}

/** The `nexus usage` / `/usage` report as terminal lines. */
export function formatUsageReport(rep: UsageReport, W: number, p: Painter, opts: { roleTitle?: (id: string) => string; scope?: string } = {}): string[] {
  const t = rep.totals;
  const out: string[] = [];
  const scope = opts.scope ?? (rep.days ? `last ${rep.days} day${rep.days === 1 ? '' : 's'}` : 'all time');
  out.push(`${p.bold('NEXUS USAGE')}  ${p.gray(scope)}`);
  out.push('');
  if (!t.turns) {
    out.push('No AI turns recorded yet. Run something, then check again.');
    return out;
  }
  const tok = t.tokens_known ? `${compact(t.tokens)} tokens reported (${compact(t.input_tokens)} in, ${compact(t.output_tokens)} out${t.cached_tokens ? `, ${compact(t.cached_tokens)} from cache` : ''})` : 'no token counts reported';
  out.push(truncate(`  ${p.bold(String(t.turns))} turn${t.turns === 1 ? '' : 's'}   ${p.green(`${t.ok} ok`)}   ${t.failed ? p.red(`${t.failed} failed`) : p.gray('0 failed')}   ${t.limited ? p.red(`${t.limited} hit a limit`) : ''}`, W));
  out.push(truncate(`  ${p.bold(duration(t.duration_ms))} of AI time   ${tok}`, W));
  if (t.estimated_tokens) out.push(truncate(p.gray(`  ~${compact(t.estimated_tokens)} more tokens estimated (4 characters ≈ 1 token) for turns from CLIs that report none`), W));
  if (t.cost_known) out.push(truncate(p.gray(`  API-equivalent value reported by the CLIs: $${t.cost_usd.toFixed(2)}. On a subscription this is not what you pay.`), W));
  out.push('');
  out.push(...table('BY AI MODEL', rep.by_model, W, p));
  out.push(...table('BY ROLE', rep.by_role, W, p, (k) => opts.roleTitle?.(k) ?? k));
  if (rep.by_day.length > 1) {
    const max = Math.max(...rep.by_day.map((d) => d.turns));
    out.push(p.bold('BY DAY'));
    for (const d of rep.by_day.slice(-14)) out.push(truncate(`  ${padEnd(d.key, 12)}${bar((100 * d.turns) / max, 20, p)} ${padEnd(String(d.turns), 5)}${p.gray(`turns · ${tokensText(d)} tokens`)}`, W));
    out.push('');
  }
  const lim = rep.limits.filter((l) => l.status !== 'ok').slice(0, 5);
  if (lim.length) {
    out.push(p.bold('LIMIT NOTICES'));
    for (const l of lim) out.push(truncate(`  ${new Date(l.created_at * 1000).toLocaleString()}  ${l.status === 'limited' ? p.red(l.message) : p.yellow(l.message)}${l.resets_at ? p.gray(`  (resets ${new Date(l.resets_at * 1000).toLocaleString()})`) : ''}`, W));
    out.push('');
  }
  if (rep.findings.length) {
    out.push(p.bold('WHAT STANDS OUT'));
    for (const f of rep.findings) wrap(f, Math.max(20, W - 4)).forEach((l, i) => out.push(`  ${i ? ' ' : '•'} ${l}`));
  }
  return out;
}
