import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Repository root (this file compiles to dist/src/core/paths.js). */
export const NEXUS_ROOT = path.resolve(__dirname, '..', '..', '..');

export const VERSION: string = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(NEXUS_ROOT, 'package.json'), 'utf8')).version as string;
  } catch {
    return '0.0.0';
  }
})();

export function nexusHome(): string {
  return process.env.NEXUS_HOME ? path.resolve(process.env.NEXUS_HOME) : path.join(os.homedir(), '.nexus');
}

export const homePaths = () => {
  const home = nexusHome();
  return {
    home,
    config: path.join(home, 'config.json'),
    memoryDb: path.join(home, 'memory.db'),
    backups: path.join(home, 'backups'),
    reports: path.join(home, 'reports'),
    logs: path.join(home, 'logs'),
    run: path.join(home, 'run'),
  };
};

export function ensureHomeDirs(): void {
  const p = homePaths();
  for (const d of [p.home, p.backups, p.reports, p.logs, p.run]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}

export function coreBinary(): string {
  return process.env.NEXUS_CORE_BIN || path.join(NEXUS_ROOT, 'rust', 'target', 'release', 'nexus-core');
}

export function pythonBinary(): string {
  if (process.env.NEXUS_PYTHON) return process.env.NEXUS_PYTHON;
  const venv = path.join(NEXUS_ROOT, '.venv', 'bin', 'python3');
  return fs.existsSync(venv) ? venv : 'python3';
}

export function pythonService(): string {
  return path.join(NEXUS_ROOT, 'python', 'service.py');
}

export function scriptPath(name: string): string {
  return path.join(NEXUS_ROOT, 'scripts', name);
}

/** Extra places macOS users commonly have CLIs installed that a GUI-launched PATH may lack. */
export function searchPath(): string[] {
  const home = os.homedir();
  const fromEnv = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extra = [
    '/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'), path.join(home, '.volta', 'bin'), path.join(home, '.cargo', 'bin'),
    path.join(home, '.claude', 'local'),
  ];
  return [...new Set([...fromEnv, ...extra])];
}

export function which(bin: string): string | null {
  if (bin.includes('/')) return isExecutable(bin) ? bin : null;
  for (const dir of searchPath()) {
    const candidate = path.join(dir, bin);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function isExecutable(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
