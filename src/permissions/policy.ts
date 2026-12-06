import * as fs from 'node:fs';
import * as path from 'node:path';
import type { NexusConfig, PermissionMode } from '../core/config';

export type Risk = 'low' | 'medium' | 'high';

export interface PathCheck {
  ok: boolean;
  abs: string;
  rel: string;
  reason?: string;
  sensitive?: boolean;
}

export interface CommandCheck {
  decision: 'allow' | 'ask' | 'deny';
  risk: Risk;
  reasons: string[];
  /** Dangerous commands can never be added to the session allowlist. */
  allowAlways: boolean;
}

/** Convert a simple glob (*, **, ?) to a RegExp over a relative path. */
export function globToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

const DENY: [RegExp, string][] = [
  [/(^|[;&|`(]\s*|\$\(\s*)(sudo|su|doas|pkexec)(\s|$)/, 'administrative privileges (sudo/su) are never used by Nexus'],
  [/\brm\s+(-[a-zA-Z]*\s+)*(\/|~|\$HOME|\/\*|~\/\*)(\s|$)/, 'recursive deletion of the root or home directory'],
  [/\bmkfs\b|\bdiskutil\s+(erase|partition|zero|reformat|secureErase)/i, 'disk formatting'],
  [/\bdd\b[^|;]*\bof=\/dev\//, 'raw disk write'],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, 'fork bomb'],
  [/\b(shutdown|reboot|halt)\b/, 'system shutdown/reboot'],
  [/\bcsrutil\b|\bnvram\b|\bspctl\s+--master-disable/, 'disabling macOS system protections'],
  [/>\s*\/dev\/(disk|sd|rdisk)/, 'raw disk write'],
];

const DANGEROUS: [RegExp, string][] = [
  [/(^|[\s;&|])(rm|rmdir|unlink|shred|srm)\s/, 'deletes files'],
  [/(^|[\s;&|])mv\s/, 'moves/renames files'],
  [/\bgit\s+(push|reset\s+--hard|clean|checkout\s+--|restore|rebase|filter-branch|branch\s+-D)/, 'rewrites or publishes git state'],
  [/\b(npm|pnpm|yarn|bun)\s+(i|install|add|remove|uninstall|update|upgrade|publish|link)\b/, 'installs/removes packages or publishes'],
  [/\b(pip3?|pipx|uv)\s+(install|uninstall)\b|\bpython3?\s+-m\s+pip\s+(install|uninstall)/, 'installs/removes Python packages'],
  [/\b(brew|port|apt|apt-get|yum|dnf)\s+(install|uninstall|remove|upgrade|reinstall|tap)\b/, 'installs/removes system software'],
  [/\b(cargo|go|gem)\s+install\b/, 'installs software'],
  [/\b(curl|wget)\b/, 'network download'],
  [/\b(ssh|scp|rsync|sftp|ftp|nc|ncat|telnet)\b/, 'remote network access'],
  [/\bchmod\b|\bchown\b|\bchgrp\b|\bxattr\b/, 'changes file permissions'],
  [/\b(kill|killall|pkill)\b/, 'terminates processes'],
  [/\b(launchctl|defaults\s+write|crontab|systemsetup|networksetup|scutil|pmset)\b/, 'modifies system configuration'],
  [/\bsecurity\s+(find|dump|export|delete)-/, 'accesses the macOS keychain (credentials)'],
  [/(^|[\s;&|])(env|printenv|export|set)(\s|$)/, 'may print or modify environment secrets'],
  [/\.(env|pem|key|p12)\b|id_rsa|id_ed25519|\.ssh\/|\.aws\/|\.netrc|credentials/i, 'touches credential files'],
  [/\b(docker|podman|kubectl|terraform|vagrant)\b/, 'infrastructure/container control'],
  [/\b(eval|exec|source)\s/, 'evaluates dynamic shell code'],
  [/(^|[^>&0-9])>(?!>|&)\s*[^\s&]/, 'overwrites a file via redirection'],
  [/\|\s*(ba|z|da|k)?sh\b/, 'pipes data into a shell'],
  [/\bfind\b[^|;]*-(delete|exec)/, 'find with -delete/-exec'],
  [/\bopen\s+(-a\s+)?\S/, 'launches applications'],
];

const META = /[;&|`<>]|\$\(/;

export class PermissionPolicy {
  readonly root: string;
  private realRoot: string;
  private protectedRes: RegExp[];
  private sessionAllow = new Set<string>();

  constructor(projectDir: string, private cfg: NexusConfig['permissions'], readonly mode: PermissionMode) {
    this.root = path.resolve(projectDir);
    this.realRoot = fs.existsSync(this.root) ? fs.realpathSync(this.root) : this.root;
    this.protectedRes = cfg.protectedPaths.map(globToRegex);
  }

  get readOnly(): boolean {
    return this.mode === 'read-only';
  }

  isProtected(rel: string): boolean {
    const norm = rel.split(path.sep).join('/');
    const base = path.posix.basename(norm);
    return this.protectedRes.some((re) => re.test(norm) || re.test(base));
  }

  /** Resolve an agent-supplied path and enforce the project-directory restriction. */
  checkPath(p: string): PathCheck {
    const raw = (p ?? '').trim();
    if (!raw || raw.includes('\0')) return { ok: false, abs: '', rel: raw, reason: 'empty or invalid path' };
    if (path.isAbsolute(raw) && !this.cfg.allowOutsideProject) {
      const absTry = path.resolve(raw);
      if (!this.inside(absTry)) return { ok: false, abs: absTry, rel: raw, reason: 'absolute path outside the project directory' };
    }
    const abs = path.resolve(this.root, raw);
    const rel = path.relative(this.root, abs);
    if (!this.cfg.allowOutsideProject && (rel.startsWith('..') || path.isAbsolute(rel))) {
      return { ok: false, abs, rel: raw, reason: 'path escapes the project directory' };
    }
    // Resolve symlinks on the deepest existing ancestor so links can't point outside.
    let probe = abs;
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
    try {
      const lst = fs.lstatSync(abs, { throwIfNoEntry: false } as any);
      if (lst && lst.isSymbolicLink()) return { ok: false, abs, rel, reason: 'refusing to write through a symbolic link' };
      const real = fs.realpathSync(probe);
      if (!this.cfg.allowOutsideProject && !this.inside(real)) return { ok: false, abs, rel, reason: 'resolves (via symlink) outside the project directory' };
    } catch {
      /* nothing exists yet; the lexical check above applies */
    }
    return { ok: true, abs, rel, sensitive: this.isProtected(rel) };
  }

  private inside(p: string): boolean {
    const r = this.realRoot;
    return p === r || p.startsWith(r + path.sep) || p === this.root || p.startsWith(this.root + path.sep);
  }

  classifyCommand(command: string): CommandCheck {
    const cmd = command.trim();
    const reasons: string[] = [];
    if (!cmd) return { decision: 'deny', risk: 'high', reasons: ['empty command'], allowAlways: false };
    if (cmd.length > 2000) return { decision: 'deny', risk: 'high', reasons: ['command too long'], allowAlways: false };
    for (const [re, why] of DENY) if (re.test(cmd)) return { decision: 'deny', risk: 'high', reasons: [why], allowAlways: false };
    if (this.readOnly) return { decision: 'deny', risk: 'medium', reasons: ['read-only mode: commands are not executed'], allowAlways: false };
    for (const [re, why] of DANGEROUS) if (re.test(cmd)) reasons.push(why);
    if (reasons.length) return { decision: 'ask', risk: 'high', reasons, allowAlways: false };
    if (this.sessionAllow.has(cmd)) return { decision: 'allow', risk: 'low', reasons: ['approved earlier in this session'], allowAlways: true };
    if (!META.test(cmd)) {
      const hit = this.cfg.commandAllowlist.find((a) => cmd === a || cmd.startsWith(a + ' '));
      if (hit) return { decision: 'allow', risk: 'low', reasons: [`matches allowlist entry "${hit}"`], allowAlways: true };
    } else {
      reasons.push('contains shell operators (;, &&, |, redirection or substitution)');
    }
    return { decision: 'ask', risk: 'medium', reasons: reasons.length ? reasons : ['not on the command allowlist'], allowAlways: !META.test(cmd) };
  }

  allowForSession(command: string): void {
    const c = this.classifyCommand(command);
    if (c.allowAlways && c.decision !== 'deny') this.sessionAllow.add(command.trim());
  }
}
