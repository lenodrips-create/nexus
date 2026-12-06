"""Incremental local file index and project overview.

Files are re-read only when size or mtime changed; symbols are extracted per
language and stored in SQLite so relevant files can be found for a task
without sending the whole project to an AI provider.
"""
from __future__ import annotations

import hashlib
import os
import re
from collections import Counter
from typing import Any

from analysis.code import language_of, symbols_of
from analysis.compare import tokens

IGNORED_DIRS = {
    ".git", "node_modules", "target", "dist", "build", ".venv", "venv", "__pycache__", ".next", ".cache",
    ".idea", ".vscode", "coverage", ".tox", ".mypy_cache", ".pytest_cache", "Pods", "DerivedData", ".build",
    ".gradle", "vendor", ".nexus",
}
MAX_FILE = 1_000_000
KEY_FILES = ("package.json", "Cargo.toml", "pyproject.toml", "requirements.txt", "go.mod", "Makefile",
             "README.md", "tsconfig.json", "setup.py", "Gemfile", "pom.xml", "build.gradle", "Package.swift",
             "docker-compose.yml", "Dockerfile")


def walk(root: str, max_files: int = 20_000) -> list[str]:
    out: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS and not d.startswith("."))
        for fn in sorted(filenames):
            if fn.startswith(".") and fn not in (".gitignore", ".env.example"):
                continue
            full = os.path.join(dirpath, fn)
            if os.path.islink(full):
                continue
            out.append(os.path.relpath(full, root))
            if len(out) >= max_files:
                return out
    return out


def update_index(store: Any, root: str, max_files: int = 20_000) -> dict[str, Any]:
    root = os.path.realpath(root)
    existing = store.index_rows(root)
    seen = set()
    changed = 0
    for rel in walk(root, max_files):
        full = os.path.join(root, rel)
        try:
            st = os.stat(full)
        except OSError:
            continue
        seen.add(rel)
        old = existing.get(rel)
        if old and old["size"] == st.st_size and abs(float(old["mtime"]) - st.st_mtime) < 1e-6:
            continue
        lang = language_of(rel)
        sha1, lines, syms = None, 0, []
        if st.st_size <= MAX_FILE:
            try:
                with open(full, "rb") as f:
                    raw = f.read()
                sha1 = hashlib.sha1(raw).hexdigest()
                if b"\0" not in raw[:8192]:
                    text = raw.decode("utf-8", "replace")
                    lines = text.count("\n") + (1 if text and not text.endswith("\n") else 0)
                    syms = symbols_of(text, lang)
            except OSError:
                continue
        store.index_put(root, {"path": rel, "size": st.st_size, "mtime": st.st_mtime, "sha1": sha1,
                               "lang": lang, "lines": lines, "symbols": syms})
        changed += 1
    removed = [p for p in existing if p not in seen]
    store.index_delete(root, removed)
    return {"root": root, "files": len(seen), "changed": changed, "removed": len(removed)}


def query_index(store: Any, root: str, query: str, limit: int = 12) -> list[dict[str, Any]]:
    root = os.path.realpath(root)
    q = set(tokens(query))
    # also match raw path-ish fragments like "src/main.ts"
    frags = set(re.findall(r"[\w./-]+\.\w+", query))
    rows = store.index_rows(root)
    scored = []
    for path, r in rows.items():
        ptoks = set(tokens(path.replace("/", " ").replace("_", " ").replace("-", " ")))
        stoks = set(t for s in (r.get("symbols") or []) for t in tokens(re.sub(r"([a-z])([A-Z])", r"\1 \2", s)))
        score = 3 * len(q & ptoks) + 2 * len(q & stoks)
        if any(path.endswith(f) or f in path for f in frags):
            score += 10
        if os.path.basename(path) in KEY_FILES:
            score += 1
        if score > 0:
            scored.append((score, path, r))
    scored.sort(key=lambda x: (-x[0], x[1]))
    return [{"path": p, "score": s, "lang": r.get("lang"), "lines": r.get("lines"),
             "symbols": (r.get("symbols") or [])[:15]} for s, p, r in scored[:limit]]


def project_overview(store: Any, root: str, max_tree: int = 120) -> dict[str, Any]:
    root = os.path.realpath(root)
    rows = store.index_rows(root)
    if not rows:
        update_index(store, root)
        rows = store.index_rows(root)
    langs: Counter[str] = Counter()
    dirs: Counter[str] = Counter()
    for p, r in rows.items():
        if r.get("lang"):
            langs[r["lang"]] += r.get("lines") or 0
        top = p.split(os.sep)[0] if os.sep in p else "."
        dirs[top] += 1
    key = [p for p in sorted(rows) if os.path.basename(p) in KEY_FILES and p.count(os.sep) <= 1]
    tree = sorted(rows)[:max_tree]
    text = [f"Project root: {root}", f"Files indexed: {len(rows)}"]
    if langs:
        text.append("Languages (lines): " + ", ".join(f"{l} {n}" for l, n in langs.most_common(8)))
    if key:
        text.append("Key files: " + ", ".join(key))
    text.append("Top-level layout: " + ", ".join(f"{d}/ ({n})" if d != "." else f"root ({n})"
                                                  for d, n in dirs.most_common(15)))
    text.append("File list" + (f" (first {max_tree})" if len(rows) > max_tree else "") + ":")
    text += [f"  {p}" for p in tree]
    return {"root": root, "files": len(rows), "languages": dict(langs), "key_files": key, "text": "\n".join(text)}
