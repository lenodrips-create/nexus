import * as fs from 'node:fs';
import * as path from 'node:path';
import { homePaths } from '../core/paths';

export interface ChangeRecord {
  seq: number;
  rel: string;
  abs: string;
  action: 'write' | 'delete';
  existed: boolean;
  backup: string | null;
  time: number;
  agent: string;
}

interface Manifest {
  sessionId: string;
  projectDir: string;
  changes: ChangeRecord[];
  rolledBack?: number;
}

/**
 * Applies approved file changes, backing up every original first so the whole
 * session can be rolled back with `nexus rollback <session>`.
 */
export class ChangeManager {
  readonly dir: string;
  private manifestPath: string;
  private manifest: Manifest;

  constructor(readonly sessionId: string, readonly projectDir: string, private backups = true) {
    this.dir = path.join(homePaths().backups, sessionId);
    this.manifestPath = path.join(this.dir, 'manifest.json');
    this.manifest = fs.existsSync(this.manifestPath)
      ? JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'))
      : { sessionId, projectDir, changes: [] };
  }

  get changes(): ChangeRecord[] {
    return this.manifest.changes;
  }

  private save() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.manifestPath, JSON.stringify(this.manifest, null, 2));
  }

  private backup(abs: string, rel: string, seq: number): string | null {
    if (!this.backups || !fs.existsSync(abs)) return null;
    const dest = path.join(this.dir, 'files', String(seq), rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(abs, dest);
    return dest;
  }

  write(abs: string, rel: string, content: string, agent: string): ChangeRecord {
    const seq = this.manifest.changes.length + 1;
    const existed = fs.existsSync(abs);
    const rec: ChangeRecord = { seq, rel, abs, action: 'write', existed, backup: this.backup(abs, rel, seq), time: Date.now(), agent };
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.nexus-tmp-${process.pid}`;
    fs.writeFileSync(tmp, content);
    if (existed) {
      try { fs.chmodSync(tmp, fs.statSync(abs).mode); } catch { /* keep default mode */ }
    }
    fs.renameSync(tmp, abs); // atomic replace
    this.manifest.changes.push(rec);
    this.save();
    return rec;
  }

  delete(abs: string, rel: string, agent: string): ChangeRecord {
    const seq = this.manifest.changes.length + 1;
    const rec: ChangeRecord = { seq, rel, abs, action: 'delete', existed: true, backup: this.backup(abs, rel, seq), time: Date.now(), agent };
    fs.rmSync(abs, { force: true });
    this.manifest.changes.push(rec);
    this.save();
    return rec;
  }

  static sessionsWithBackups(): { sessionId: string; projectDir: string; changes: number; rolledBack: boolean }[] {
    const root = homePaths().backups;
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root).flatMap((d) => {
      const f = path.join(root, d, 'manifest.json');
      if (!fs.existsSync(f)) return [];
      const m: Manifest = JSON.parse(fs.readFileSync(f, 'utf8'));
      return [{ sessionId: m.sessionId, projectDir: m.projectDir, changes: m.changes.length, rolledBack: !!m.rolledBack }];
    });
  }

  /** Undo every change of a session, newest first. Returns a line per restored file. */
  static rollback(sessionId: string): string[] {
    const dir = path.join(homePaths().backups, sessionId);
    const mf = path.join(dir, 'manifest.json');
    if (!fs.existsSync(mf)) throw new Error(`no backups recorded for session ${sessionId}`);
    const m: Manifest = JSON.parse(fs.readFileSync(mf, 'utf8'));
    const out: string[] = [];
    for (const c of [...m.changes].reverse()) {
      if (c.existed) {
        if (!c.backup || !fs.existsSync(c.backup)) { out.push(`! ${c.rel}: backup missing, not restored`); continue; }
        fs.mkdirSync(path.dirname(c.abs), { recursive: true });
        fs.copyFileSync(c.backup, c.abs);
        out.push(`restored ${c.rel}`);
      } else if (c.action === 'write') {
        fs.rmSync(c.abs, { force: true });
        out.push(`removed new file ${c.rel}`);
      }
    }
    m.rolledBack = Date.now();
    fs.writeFileSync(mf, JSON.stringify(m, null, 2));
    return out;
  }
}
