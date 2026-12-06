"""Static source analysis: size/structure metrics and heuristic risk findings.

The results are *heuristics* that are given to the Reviewer and Security
Analyst agents as additional evidence; they are labelled as such in prompts.
"""
from __future__ import annotations

import ast
import os
import re
from typing import Any

LANGS = {
    ".py": "python", ".ts": "typescript", ".tsx": "typescript", ".js": "javascript", ".jsx": "javascript",
    ".mjs": "javascript", ".cjs": "javascript", ".rs": "rust", ".go": "go", ".java": "java", ".kt": "kotlin",
    ".swift": "swift", ".rb": "ruby", ".php": "php", ".c": "c", ".h": "c", ".cpp": "cpp", ".cc": "cpp",
    ".hpp": "cpp", ".cs": "csharp", ".sh": "shell", ".bash": "shell", ".zsh": "shell", ".html": "html",
    ".css": "css", ".scss": "css", ".sql": "sql", ".md": "markdown", ".json": "json", ".yaml": "yaml",
    ".yml": "yaml", ".toml": "toml", ".vue": "vue", ".svelte": "svelte",
}

_SYMBOL_PATTERNS: dict[str, re.Pattern[str]] = {
    "typescript": re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)|^\s*export\s+const\s+([A-Za-z_$][\w$]*)", re.M),
    "javascript": re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)|^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(", re.M),
    "rust": re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|mod|impl(?:<[^>]*>)?)\s+([A-Za-z_][\w]*)", re.M),
    "go": re.compile(r"^\s*(?:func(?:\s*\([^)]*\))?|type)\s+([A-Za-z_]\w*)", re.M),
    "shell": re.compile(r"^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{", re.M),
    "java": re.compile(r"^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:class|interface|enum|record)\s+([A-Za-z_]\w*)", re.M),
    "swift": re.compile(r"^\s*(?:public\s+|private\s+|internal\s+)?(?:func|class|struct|enum|protocol)\s+([A-Za-z_]\w*)", re.M),
    "ruby": re.compile(r"^\s*(?:def|class|module)\s+([A-Za-z_][\w.?!]*)", re.M),
}

RISK_RULES: list[tuple[str, str, re.Pattern[str], set[str] | None]] = [
    ("high", "Possible hard-coded secret", re.compile(
        r"(?i)(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*[\"'][^\"'\s]{8,}[\"']"), None),
    ("high", "Private key material", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"), None),
    ("high", "Dynamic code execution (eval)", re.compile(r"\beval\s*\("), {"python", "javascript", "typescript", "php", "ruby"}),
    ("high", "Shell command built with shell=True", re.compile(r"shell\s*=\s*True"), {"python"}),
    ("high", "os.system call", re.compile(r"\bos\.system\s*\("), {"python"}),
    ("high", "Unsafe deserialisation (pickle)", re.compile(r"\bpickle\.loads?\s*\("), {"python"}),
    ("medium", "yaml.load without SafeLoader", re.compile(r"\byaml\.load\s*\((?![^)]*SafeLoader)"), {"python"}),
    ("high", "child_process exec with string command", re.compile(r"\b(?:exec|execSync)\s*\(\s*[`\"'][^`\"']*\$\{"), {"javascript", "typescript"}),
    ("medium", "innerHTML assignment (XSS risk)", re.compile(r"\.innerHTML\s*=(?!=)"), {"javascript", "typescript", "html", "vue", "svelte"}),
    ("medium", "dangerouslySetInnerHTML", re.compile(r"dangerouslySetInnerHTML"), {"javascript", "typescript"}),
    ("medium", "TLS verification disabled", re.compile(r"(?i)verify\s*=\s*False|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED"), None),
    ("medium", "SQL built by string concatenation", re.compile(r"(?i)[\"'](?:select|insert|update|delete)\s[^\"']*[\"']\s*\+\s*\w"), None),
    ("medium", "Pipe from network to shell", re.compile(r"(?:curl|wget)[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b"), None),
    ("medium", "World-writable permissions", re.compile(r"chmod\s+(?:-R\s+)?0?777"), None),
    ("low", "Weak hash (md5/sha1)", re.compile(r"(?i)\b(?:md5|sha1)\s*\("), None),
    ("medium", "Rust unsafe block", re.compile(r"\bunsafe\s*\{"), {"rust"}),
]

_TODO = re.compile(r"\b(?:TODO|FIXME|XXX|HACK)\b")


def language_of(path: str) -> str | None:
    return LANGS.get(os.path.splitext(path)[1].lower())


def symbols_of(text: str, lang: str | None) -> list[str]:
    if lang == "python":
        try:
            tree = ast.parse(text)
        except (SyntaxError, ValueError):
            return []
        out = []
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                out.append(node.name)
                if isinstance(node, ast.ClassDef):
                    out += [f"{node.name}.{n.name}" for n in node.body
                            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
        return out[:200]
    pat = _SYMBOL_PATTERNS.get(lang or "")
    if not pat:
        return []
    names = []
    for m in pat.finditer(text):
        n = next((g for g in m.groups() if g), None)
        if n and n not in names:
            names.append(n)
    return names[:200]


def analyze_text(path: str, text: str) -> dict[str, Any]:
    lang = language_of(path)
    lines = text.splitlines()
    blank = sum(1 for l in lines if not l.strip())
    comment_prefix = "#" if lang in ("python", "shell", "ruby", "yaml", "toml") else "//"
    comments = sum(1 for l in lines if l.strip().startswith(comment_prefix))
    max_indent = 0
    for l in lines:
        if l.strip():
            expanded = l.expandtabs(4)
            max_indent = max(max_indent, (len(expanded) - len(expanded.lstrip())) // 2)
    issues = []
    syntax_error = None
    if lang == "python":
        try:
            ast.parse(text)
        except SyntaxError as e:
            syntax_error = f"line {e.lineno}: {e.msg}"
            issues.append({"severity": "high", "file": path, "line": e.lineno, "description": f"Python syntax error: {e.msg}"})
    for sev, title, pat, langs in RISK_RULES:
        if langs is not None and lang not in langs:
            continue
        for i, l in enumerate(lines, 1):
            if pat.search(l):
                issues.append({"severity": sev, "file": path, "line": i, "description": title,
                               "evidence": l.strip()[:160]})
                if sum(1 for x in issues if x["description"] == title) >= 5:
                    break
    return {
        "path": path, "lang": lang, "lines": len(lines), "blank": blank, "comments": comments,
        "symbols": symbols_of(text, lang), "todos": len(_TODO.findall(text)),
        "long_lines": sum(1 for l in lines if len(l) > 120), "max_nesting": max_indent,
        "syntax_error": syntax_error, "issues": issues,
    }


def analyze_files(root: str, paths: list[str], max_bytes: int = 512_000) -> dict[str, Any]:
    results, issues = [], []
    langs: dict[str, int] = {}
    total_lines = 0
    for rel in paths:
        full = os.path.join(root, rel)
        try:
            if os.path.getsize(full) > max_bytes:
                continue
            with open(full, "rb") as f:
                raw = f.read()
        except OSError:
            continue
        if b"\0" in raw[:8192]:
            continue
        a = analyze_text(rel, raw.decode("utf-8", "replace"))
        results.append({k: v for k, v in a.items() if k != "issues"})
        issues += a["issues"]
        total_lines += a["lines"]
        if a["lang"]:
            langs[a["lang"]] = langs.get(a["lang"], 0) + a["lines"]
    order = {"critical": 0, "high": 1, "medium": 2, "low": 3, "info": 4}
    issues.sort(key=lambda i: (order.get(i["severity"], 9), i["file"] or "", i["line"] or 0))
    hotspots = sorted(results, key=lambda r: (-(r["max_nesting"] * 10 + r["lines"] // 50)))[:8]
    return {"files": len(results), "lines": total_lines, "languages": langs, "issues": issues[:200],
            "todos": sum(r["todos"] for r in results),
            "hotspots": [{"path": h["path"], "lines": h["lines"], "max_nesting": h["max_nesting"]} for h in hotspots],
            "per_file": results[:500]}
