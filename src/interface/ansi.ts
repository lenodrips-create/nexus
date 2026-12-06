/** ANSI rendering primitives with graceful degradation for limited terminals. */

export interface Caps {
  /** 0 = no colour, 1 = 16 colours, 2 = 256 colours */
  color: 0 | 1 | 2;
  unicode: boolean;
  theme: 'default' | 'mono' | 'high-contrast';
  /** Text attributes (inverse) are safe: a real terminal that is not TERM=dumb. NO_COLOR only removes colour. */
  attrs?: boolean;
}

export function detectCaps(env: NodeJS.ProcessEnv, isTTY: boolean, theme: { name: Caps['theme']; color: 'auto' | 'always' | 'never'; unicode: 'auto' | 'always' | 'never' }): Caps {
  let color: Caps['color'];
  if (theme.color === 'never' || 'NO_COLOR' in env) color = 0;
  else if (theme.color === 'always') color = 2;
  else if (!isTTY || env.TERM === 'dumb') color = 0;
  else if (/256|truecolor|24bit/i.test(`${env.TERM ?? ''} ${env.COLORTERM ?? ''}`) || env.TERM_PROGRAM === 'Apple_Terminal' || env.TERM_PROGRAM === 'iTerm.app') color = 2;
  else color = 1;
  if (env.FORCE_COLOR === '0') color = 0;
  let unicode: boolean;
  if (theme.unicode === 'always') unicode = true;
  else if (theme.unicode === 'never') unicode = false;
  else unicode = env.TERM !== 'dumb' && /utf-?8/i.test(`${env.LC_ALL ?? ''} ${env.LC_CTYPE ?? ''} ${env.LANG ?? ''}`) || env.TERM_PROGRAM === 'Apple_Terminal';
  const attrs = theme.color === 'always' || (isTTY && env.TERM !== 'dumb');
  return { color, unicode, theme: theme.name, attrs };
}

const ESC = '\x1b[';

export class Painter {
  constructor(readonly caps: Caps) {}

  private sgr(codes: string, s: string): string {
    if (this.caps.color === 0 && !(codes === '7' && this.caps.attrs)) return s;
    return `${ESC}${codes}m${s}${ESC}0m`;
  }

  fg(c256: number, basic: number, s: string): string {
    if (this.caps.color === 0 || this.caps.theme === 'mono') return s;
    if (this.caps.color === 1) return this.sgr(String(this.caps.theme === 'high-contrast' ? basic + 60 : basic), s);
    return this.sgr(`38;5;${c256}`, s);
  }

  bold(s: string) { return this.caps.color === 0 ? s : this.sgr('1', s); }
  dim(s: string) { return this.caps.color === 0 || this.caps.theme === 'high-contrast' ? s : this.sgr('2', s); }
  inverse(s: string) { return this.sgr('7', s); }
  accent(s: string) { return this.fg(45, 36, s); }
  green(s: string) { return this.fg(114, 32, s); }
  red(s: string) { return this.fg(203, 31, s); }
  yellow(s: string) { return this.fg(221, 33, s); }
  cyan(s: string) { return this.fg(80, 36, s); }
  gray(s: string) { return this.caps.color === 2 && this.caps.theme !== 'mono' ? this.sgr('38;5;245', s) : this.dim(s); }

  get g() {
    const u = this.caps.unicode;
    return {
      rule: u ? '━' : '-', thin: u ? '─' : '-', bullet: u ? '●' : '*', hollow: u ? '○' : 'o', ok: u ? '✓' : '+',
      fail: u ? '✗' : 'x', arrow: u ? '→' : '->', more: u ? '▸' : '>', less: u ? '▾' : 'v', ell: u ? '…' : '...',
      warn: u ? '!' : '!', spinner: u ? ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] : ['|', '/', '-', '\\'],
      vbar: u ? '│' : '|', full: u ? '█' : '#', light: u ? '░' : '.',
    };
  }
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

/**
 * Remove terminal control sequences and control characters from untrusted
 * text (AI output, command output) so it cannot move the cursor, change the
 * window title or otherwise manipulate the terminal.
 */
export function sanitize(s: string): string {
  return stripAnsi(s).replace(/\r\n/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/g, '');
}

export function charWidth(cp: number): number {
  if (cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp >= 0x300 && cp <= 0x36f) return 0; // combining marks
  if (cp === 0x200b || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

export function visibleWidth(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) w += charWidth(ch.codePointAt(0)!);
  return w;
}

/** ANSI-aware truncation to a visible width. */
export function truncate(s: string, width: number, ell = '…'): string {
  if (width <= 0) return '';
  if (visibleWidth(s) <= width) return s;
  const target = width - visibleWidth(ell);
  let out = '';
  let w = 0;
  let i = 0;
  let hadStyle = false;
  while (i < s.length) {
    ANSI_RE.lastIndex = i;
    const m = s[i] === '\x1b' ? ANSI_RE.exec(s) : null;
    if (m && m.index === i) {
      out += m[0];
      hadStyle = true;
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    const cw = charWidth(ch.codePointAt(0)!);
    if (w + cw > target) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return out + (hadStyle ? '\x1b[0m' : '') + ell;
}

export function padEnd(s: string, width: number): string {
  const w = visibleWidth(s);
  return w >= width ? truncate(s, width) : s + ' '.repeat(width - w);
}

/** Word-wrap plain (unstyled) text to a width; long words are hard-broken. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  const w = Math.max(4, width);
  for (const para of text.split('\n')) {
    if (visibleWidth(para) <= w) {
      out.push(para);
      continue;
    }
    const indent = para.match(/^\s*/)![0].slice(0, Math.floor(w / 3));
    let line = '';
    let lw = 0;
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      const ww = visibleWidth(word);
      if (lw + ww <= w) {
        line += word;
        lw += ww;
        continue;
      }
      if (/^\s+$/.test(word)) {
        out.push(line);
        line = indent;
        lw = visibleWidth(indent);
        continue;
      }
      if (lw > visibleWidth(indent)) {
        out.push(line);
        line = indent;
        lw = visibleWidth(indent);
      }
      let rest = word;
      while (visibleWidth(rest) > w - lw) {
        let cut = '';
        let cw = 0;
        for (const ch of rest) {
          const c = charWidth(ch.codePointAt(0)!);
          if (cw + c > w - lw) break;
          cut += ch;
          cw += c;
        }
        if (!cut) break;
        out.push(line + cut);
        rest = rest.slice(cut.length);
        line = indent;
        lw = visibleWidth(indent);
      }
      line += rest;
      lw += visibleWidth(rest);
    }
    out.push(line);
  }
  return out;
}

export const term = {
  altOn: '\x1b[?1049h', altOff: '\x1b[?1049l', hide: '\x1b[?25l', show: '\x1b[?25h', clear: '\x1b[2J',
  home: '\x1b[H', clearLine: '\x1b[2K', pasteOn: '\x1b[?2004h', pasteOff: '\x1b[?2004l',
  move: (row: number, col: number) => `\x1b[${row + 1};${col + 1}H`,
};

export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 10 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
