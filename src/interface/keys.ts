export type Key =
  | { name: 'char'; text: string }
  | { name: 'paste'; text: string }
  | { name: 'enter' | 'backspace' | 'delete' | 'tab' | 'shift-tab' | 'escape' | 'up' | 'down' | 'left' | 'right' | 'home' | 'end' | 'pageup' | 'pagedown' | 'shift-up' | 'shift-down' | 'word-left' | 'word-right' }
  | { name: 'ctrl'; key: string };

const SEQ: Record<string, Key> = {
  '\r': { name: 'enter' }, '\n': { name: 'enter' }, '\x7f': { name: 'backspace' }, '\b': { name: 'backspace' },
  '\t': { name: 'tab' }, '\x1b[Z': { name: 'shift-tab' }, '\x1b': { name: 'escape' },
  '\x1b[A': { name: 'up' }, '\x1b[B': { name: 'down' }, '\x1b[C': { name: 'right' }, '\x1b[D': { name: 'left' },
  '\x1bOA': { name: 'up' }, '\x1bOB': { name: 'down' }, '\x1bOC': { name: 'right' }, '\x1bOD': { name: 'left' },
  '\x1b[H': { name: 'home' }, '\x1b[F': { name: 'end' }, '\x1bOH': { name: 'home' }, '\x1bOF': { name: 'end' },
  '\x1b[1~': { name: 'home' }, '\x1b[4~': { name: 'end' }, '\x1b[7~': { name: 'home' }, '\x1b[8~': { name: 'end' },
  '\x1b[3~': { name: 'delete' }, '\x1b[5~': { name: 'pageup' }, '\x1b[6~': { name: 'pagedown' },
  '\x1b[1;2A': { name: 'shift-up' }, '\x1b[1;2B': { name: 'shift-down' },
  '\x1b[1;3D': { name: 'word-left' }, '\x1b[1;3C': { name: 'word-right' }, '\x1bb': { name: 'word-left' }, '\x1bf': { name: 'word-right' },
  '\x1b[1;5D': { name: 'word-left' }, '\x1b[1;5C': { name: 'word-right' },
};

/** Split a raw stdin chunk (raw mode) into key events. */
export function parseKeys(data: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < data.length) {
    if (data.startsWith('\x1b[200~', i)) {
      const end = data.indexOf('\x1b[201~', i + 6);
      const text = end === -1 ? data.slice(i + 6) : data.slice(i + 6, end);
      keys.push({ name: 'paste', text });
      i = end === -1 ? data.length : end + 6;
      continue;
    }
    if (data[i] === '\x1b') {
      let matched = false;
      for (const len of [6, 5, 4, 3, 2]) {
        const s = data.slice(i, i + len);
        if (SEQ[s] && s.length === len) {
          keys.push(SEQ[s]);
          i += len;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      // unknown CSI sequence: skip it entirely
      const m = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(data.slice(i));
      if (m) { i += m[0].length; continue; }
      keys.push({ name: 'escape' });
      i++;
      continue;
    }
    const ch = data[i];
    const code = ch.charCodeAt(0);
    if (SEQ[ch]) { keys.push(SEQ[ch]); i++; continue; }
    if (code < 32) { keys.push({ name: 'ctrl', key: String.fromCharCode(code + 96) }); i++; continue; }
    // gather a run of printable characters (fast typing / unbracketed paste)
    let j = i;
    while (j < data.length && data.charCodeAt(j) >= 32 && data[j] !== '\x7f' && data[j] !== '\x1b') j++;
    keys.push({ name: 'char', text: data.slice(i, j) });
    i = j;
  }
  return keys;
}

/** Single-line editor state transitions. */
export function editLine(input: string, cursor: number, key: Key): { input: string; cursor: number } | null {
  switch (key.name) {
    case 'char':
      return { input: input.slice(0, cursor) + key.text + input.slice(cursor), cursor: cursor + key.text.length };
    case 'paste': {
      const t = key.text.replace(/\r?\n/g, ' ');
      return { input: input.slice(0, cursor) + t + input.slice(cursor), cursor: cursor + t.length };
    }
    case 'backspace':
      return cursor > 0 ? { input: input.slice(0, cursor - 1) + input.slice(cursor), cursor: cursor - 1 } : { input, cursor };
    case 'delete':
      return { input: input.slice(0, cursor) + input.slice(cursor + 1), cursor };
    case 'left': return { input, cursor: Math.max(0, cursor - 1) };
    case 'right': return { input, cursor: Math.min(input.length, cursor + 1) };
    case 'home': return { input, cursor: 0 };
    case 'end': return { input, cursor: input.length };
    case 'word-left': {
      const m = input.slice(0, cursor).match(/\S+\s*$/);
      return { input, cursor: m ? cursor - m[0].length : 0 };
    }
    case 'word-right': {
      const m = input.slice(cursor).match(/^\s*\S+/);
      return { input, cursor: m ? cursor + m[0].length : input.length };
    }
    case 'ctrl':
      if (key.key === 'a') return { input, cursor: 0 };
      if (key.key === 'e') return { input, cursor: input.length };
      if (key.key === 'u') return { input: input.slice(cursor), cursor: 0 };
      if (key.key === 'k') return { input: input.slice(0, cursor), cursor };
      if (key.key === 'w') {
        const m = input.slice(0, cursor).match(/\S+\s*$/);
        const at = m ? cursor - m[0].length : 0;
        return { input: input.slice(0, at) + input.slice(cursor), cursor: at };
      }
      return null;
    default:
      return null;
  }
}
