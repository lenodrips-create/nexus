export interface ParsedArgs {
  command: string | null;
  positionals: string[];
  flags: Record<string, string | boolean>;
  multi: Record<string, string[]>;
  errors: string[];
}

interface FlagSpec {
  name: string;
  alias?: string;
  takesValue: boolean;
  multiple?: boolean;
}

export const FLAG_SPECS: FlagSpec[] = [
  { name: 'provider', alias: 'p', takesValue: true },
  { name: 'model', alias: 'm', takesValue: true },
  { name: 'agent-provider', takesValue: true, multiple: true },
  { name: 'agents', takesValue: true },
  { name: 'agent', takesValue: true },
  { name: 'dir', alias: 'C', takesValue: true },
  { name: 'mode', takesValue: true },
  { name: 'name', takesValue: true },
  { name: 'max-turns', takesValue: true },
  { name: 'concurrency', takesValue: true },
  { name: 'timeout', takesValue: true },
  { name: 'limit', takesValue: true },
  { name: 'days', takesValue: true },
  { name: 'session', takesValue: true },
  { name: 'here', takesValue: false },
  { name: 'format', takesValue: true },
  { name: 'out', alias: 'o', takesValue: true },
  { name: 'plain', takesValue: false },
  { name: 'read-only', takesValue: false },
  { name: 'auto-edit', takesValue: false },
  { name: 'json', takesValue: false },
  { name: 'yes', alias: 'y', takesValue: false },
  { name: 'exit', takesValue: false },
  { name: 'project', takesValue: false },
  { name: 'all', takesValue: false },
  { name: 'no-color', takesValue: false },
  { name: 'help', alias: 'h', takesValue: false },
  { name: 'version', alias: 'v', takesValue: false },
];

export function parseArgs(argv: string[]): ParsedArgs {
  const res: ParsedArgs = { command: null, positionals: [], flags: {}, multi: {}, errors: [] };
  const byName = new Map(FLAG_SPECS.map((f) => [f.name, f]));
  const byAlias = new Map(FLAG_SPECS.filter((f) => f.alias).map((f) => [f.alias!, f]));
  let onlyPositionals = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (onlyPositionals || a === '-' || !a.startsWith('-')) {
      if (res.command === null && !onlyPositionals) res.command = a;
      else res.positionals.push(a);
      continue;
    }
    if (a === '--') { onlyPositionals = true; continue; }
    let name: string;
    let value: string | undefined;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      value = eq > 0 ? a.slice(eq + 1) : undefined;
    } else {
      const spec = byAlias.get(a.slice(1));
      if (!spec) { res.errors.push(`unknown option ${a}`); continue; }
      name = spec.name;
    }
    const spec = byName.get(name);
    if (!spec) { res.errors.push(`unknown option --${name}`); continue; }
    if (spec.takesValue) {
      if (value === undefined) {
        value = argv[i + 1];
        if (value === undefined || (value.startsWith('-') && value.length > 1)) { res.errors.push(`--${name} needs a value`); continue; }
        i++;
      }
      if (spec.multiple) (res.multi[name] ??= []).push(value);
      else res.flags[name] = value;
    } else {
      if (value !== undefined) { res.errors.push(`--${name} does not take a value`); continue; }
      res.flags[name] = true;
    }
  }
  return res;
}
