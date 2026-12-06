/**
 * Minimal unified-diff generator (git-style headers) used for file-change
 * previews. Common prefix/suffix are trimmed, then an LCS over the remaining
 * lines; very large regions fall back to a whole-region replacement.
 */

type Op = { t: ' ' | '-' | '+'; line: string };

function splitLines(s: string): string[] {
  if (s === '') return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lcsOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    return [...a.map((line) => ({ t: '-' as const, line })), ...b.map((line) => ({ t: '+' as const, line }))];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', line: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', line: a[i] }); i++; }
    else { ops.push({ t: '+', line: b[j] }); j++; }
  }
  while (i < n) ops.push({ t: '-', line: a[i++] });
  while (j < m) ops.push({ t: '+', line: b[j++] });
  return ops;
}

export function diffOps(oldText: string, newText: string): Op[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return [
    ...a.slice(0, pre).map((line) => ({ t: ' ' as const, line })),
    ...lcsOps(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf)),
    ...a.slice(a.length - suf).map((line) => ({ t: ' ' as const, line })),
  ];
}

export interface DiffStats {
  added: number;
  removed: number;
}

export function unifiedDiff(oldText: string | null, newText: string | null, path: string, context = 3): { text: string; stats: DiffStats } {
  const ops = diffOps(oldText ?? '', newText ?? '');
  const stats = { added: ops.filter((o) => o.t === '+').length, removed: ops.filter((o) => o.t === '-').length };
  const header = [`diff --git a/${path} b/${path}`];
  if (oldText === null) header.push('new file mode 100644', '--- /dev/null', `+++ b/${path}`);
  else if (newText === null) header.push('deleted file mode 100644', `--- a/${path}`, '+++ /dev/null');
  else header.push(`--- a/${path}`, `+++ b/${path}`);
  if (stats.added === 0 && stats.removed === 0) return { text: header.concat('(no changes)').join('\n'), stats };

  const out = [...header];
  const changeIdx = ops.map((o, i) => (o.t === ' ' ? -1 : i)).filter((i) => i >= 0);
  let k = 0;
  while (k < changeIdx.length) {
    const start = Math.max(0, changeIdx[k] - context);
    let end = changeIdx[k];
    while (k + 1 < changeIdx.length && changeIdx[k + 1] - end <= context * 2) end = changeIdx[++k];
    end = Math.min(ops.length - 1, end + context);
    k++;
    let aStart = 1;
    let bStart = 1;
    for (let i = 0; i < start; i++) {
      if (ops[i].t !== '+') aStart++;
      if (ops[i].t !== '-') bStart++;
    }
    const slice = ops.slice(start, end + 1);
    const aLen = slice.filter((o) => o.t !== '+').length;
    const bLen = slice.filter((o) => o.t !== '-').length;
    out.push(`@@ -${aLen ? aStart : aStart - 1},${aLen} +${bLen ? bStart : bStart - 1},${bLen} @@`);
    for (const o of slice) out.push(o.t + o.line);
  }
  return { text: out.join('\n'), stats };
}
