"""Parse and validate raw AI agent responses.

Agents are asked to answer in prose and finish with one fenced control block:

    ```nexus
    {"status": "done", "summary": "...", "messages": [{"to": "reviewer", "type": "question", "content": "..."}],
     "verdict": "approve", "vote": {"option": "A", "reason": "..."}, "commands": ["npm test"],
     "tasks": [...], "issues": [...], "delete": ["old.txt"]}
    ```

Proposed file contents use a fence whose info string is ``file:<relative path>``.
A longer fence (````) may wrap content that itself contains ``` fences.

AI output is untrusted: everything here is validated and anything malformed is
reported in ``errors`` rather than silently trusted.
"""
from __future__ import annotations

import json
import re
from typing import Any

MESSAGE_TYPES = {
    "question", "answer", "challenge", "review", "proposal", "alternative", "delegate",
    "share_files", "progress", "conflict", "info_request", "vote", "final", "report",
}
STATUSES = {"done", "in_progress", "needs_input", "blocked", "failed"}
VERDICTS = {"approve", "request_changes", "reject"}
SEVERITIES = {"critical", "high", "medium", "low", "info"}

_CONTROL = re.compile(r"(`{3,})[ \t]*nexus[ \t]*\n(.*?)\n[ \t]*\1[ \t]*(?:\n|$)", re.DOTALL)
_FILE_OPEN = re.compile(r"^(`{3,})[ \t]*file:[ \t]*([^\n`]+?)[ \t]*$", re.MULTILINE)
MAX_FILE_BYTES = 1_000_000


def _loads_tolerant(raw: str) -> Any:
    try:
        return json.loads(raw)
    except ValueError:
        pass
    cleaned = re.sub(r"^\s*//.*$", "", raw, flags=re.MULTILINE)  # line comments
    cleaned = re.sub(r",(\s*[}\]])", r"\1", cleaned)  # trailing commas
    return json.loads(cleaned)


def extract_files(text: str) -> tuple[list[dict[str, str]], list[str], list[tuple[int, int]]]:
    """Return (files, errors, spans-to-remove)."""
    files: list[dict[str, str]] = []
    errors: list[str] = []
    spans: list[tuple[int, int]] = []
    pos = 0
    while True:
        m = _FILE_OPEN.search(text, pos)
        if not m:
            break
        fence, path = m.group(1), m.group(2).strip()
        close = re.compile(r"^" + re.escape(fence) + r"[ \t]*$", re.MULTILINE)
        start = m.end() + 1 if m.end() < len(text) and text[m.end()] == "\n" else m.end()
        c = close.search(text, start)
        if not c:
            errors.append(f"unterminated file block for '{path}'")
            break
        content = text[start:c.start()]
        if content.endswith("\n"):
            content = content[:-1]
        if not path:
            errors.append("file block without a path")
        elif len(content.encode("utf-8")) > MAX_FILE_BYTES:
            errors.append(f"file block for '{path}' exceeds {MAX_FILE_BYTES} bytes")
        else:
            files.append({"path": path, "content": content + "\n"})
        spans.append((m.start(), c.end()))
        pos = c.end()
    return files, errors, spans


def _first_sentence(text: str, limit: int = 200) -> str:
    t = re.sub(r"\s+", " ", re.sub(r"[#*_`>]", "", text)).strip()
    m = re.match(r"(.+?[.!?])(\s|$)", t)
    s = m.group(1) if m else t
    return s if len(s) <= limit else s[: limit - 1] + "…"


def parse_response(text: str) -> dict[str, Any]:
    result: dict[str, Any] = {
        "valid": False, "errors": [], "status": "done", "summary": "", "prose": "",
        "messages": [], "files": [], "deletes": [], "commands": [], "vote": None,
        "verdict": None, "tasks": [], "issues": [], "confidence": None, "has_control_block": False,
    }
    if not isinstance(text, str) or not text.strip():
        result["errors"].append("empty response")
        result["status"] = "failed"
        return result

    files, ferrs, spans = extract_files(text)
    result["files"] = files
    result["errors"] += ferrs

    blocks = list(_CONTROL.finditer(text))
    control: Any = None
    if blocks:
        result["has_control_block"] = True
        last = blocks[-1]
        spans.append((last.start(), last.end()))
        try:
            control = _loads_tolerant(last.group(2))
            if not isinstance(control, dict):
                result["errors"].append("nexus block must be a JSON object")
                control = None
        except ValueError as e:
            result["errors"].append(f"nexus block is not valid JSON: {e}")
    else:
        result["errors"].append("missing nexus control block")

    # Prose = response minus machine blocks.
    prose = text
    for a, b in sorted(spans, reverse=True):
        prose = prose[:a] + prose[b:]
    result["prose"] = prose.strip()

    if control is not None:
        _apply_control(control, result)

    if not result["summary"]:
        result["summary"] = _first_sentence(result["prose"] or text)
    # A response is "valid" when it carried a well-formed control block. Prose-only
    # replies are still usable as reports, but the orchestrator knows they were unstructured.
    result["valid"] = control is not None and not any(e.startswith("nexus block") for e in result["errors"])
    return result


def _str(v: Any, limit: int = 20_000) -> str:
    return v[:limit] if isinstance(v, str) else ""


def _apply_control(c: dict[str, Any], r: dict[str, Any]) -> None:
    errs = r["errors"]
    st = c.get("status", "done")
    if st in STATUSES:
        r["status"] = st
    else:
        errs.append(f"unknown status '{st}'")
    r["summary"] = _str(c.get("summary"), 400)
    conf = c.get("confidence")
    if isinstance(conf, (int, float)) and 0 <= conf <= 1:
        r["confidence"] = float(conf)

    for i, m in enumerate(c.get("messages") or []):
        if not isinstance(m, dict):
            errs.append(f"messages[{i}] is not an object")
            continue
        to, typ, content = m.get("to"), m.get("type", "progress"), m.get("content")
        if not isinstance(to, str) or not to:
            errs.append(f"messages[{i}] has no recipient")
            continue
        if typ not in MESSAGE_TYPES:
            errs.append(f"messages[{i}] has unknown type '{typ}'")
            continue
        if not isinstance(content, str) or not content.strip():
            errs.append(f"messages[{i}] has no content")
            continue
        r["messages"].append({"to": to.lower().strip(), "type": typ, "content": content[:20_000],
                              "files": [f for f in (m.get("files") or []) if isinstance(f, str)][:20]})

    v = c.get("verdict")
    if v is not None:
        if v in VERDICTS:
            r["verdict"] = v
        else:
            errs.append(f"unknown verdict '{v}'")

    vote = c.get("vote")
    if vote is not None:
        if isinstance(vote, dict) and isinstance(vote.get("option"), str):
            r["vote"] = {"option": vote["option"].strip(), "reason": _str(vote.get("reason"), 2000)}
        elif isinstance(vote, str):
            r["vote"] = {"option": vote.strip(), "reason": ""}
        else:
            errs.append("vote must be {option, reason}")

    for cmd in c.get("commands") or []:
        if isinstance(cmd, str) and cmd.strip() and len(cmd) < 2000:
            r["commands"].append(cmd.strip())
        else:
            errs.append("ignored invalid command entry")

    for p in c.get("delete") or []:
        if isinstance(p, str) and p.strip():
            r["deletes"].append(p.strip())

    for i, t in enumerate(c.get("tasks") or []):
        if not isinstance(t, dict) or not isinstance(t.get("title"), str):
            errs.append(f"tasks[{i}] is invalid")
            continue
        deps = t.get("depends_on") or t.get("dependsOn") or []
        r["tasks"].append({
            "id": str(t.get("id") or f"t{i + 1}"),
            "title": t["title"][:300],
            "description": _str(t.get("description"), 4000),
            "assignee": (t.get("assignee") or "").lower().strip() or None,
            "dependsOn": [str(d) for d in deps if isinstance(d, (str, int))],
        })

    for i, it in enumerate(c.get("issues") or []):
        if not isinstance(it, dict) or not isinstance(it.get("description"), str):
            errs.append(f"issues[{i}] is invalid")
            continue
        sev = str(it.get("severity", "medium")).lower()
        r["issues"].append({
            "severity": sev if sev in SEVERITIES else "medium",
            "file": it.get("file") if isinstance(it.get("file"), str) else None,
            "line": it.get("line") if isinstance(it.get("line"), int) else None,
            "description": it["description"][:2000],
        })
