"""Context compression.

Keeps prompts small: the most recent messages are passed verbatim, older ones
are folded into an extractive summary that preserves decisions, errors, file
references and open questions. Summaries are cached per (session, seq) by the
caller so the same history is never re-summarised.
"""
from __future__ import annotations

import re
from collections import Counter
from typing import Any

from analysis.compare import tokens

_KEY = re.compile(
    r"(?i)\b(decid|agree|approv|reject|must|requirement|error|fail|bug|fix|because|conclu|recommend|"
    r"risk|vulnerab|todo|blocked|question|vote|chose|selected|plan)\w*")
_PATH = re.compile(r"(?<![\w/])(?:[\w.-]+/)+[\w.-]+\.\w{1,6}\b|\b[\w-]+\.(?:ts|js|py|rs|go|sh|json|md|toml|yaml|yml|html|css)\b")
_SENT = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\[(])")
_FENCE = re.compile(r"(`{3,}).*?\1", re.DOTALL)


def sentences(text: str) -> list[str]:
    text = _FENCE.sub(" [code omitted] ", text or "")
    parts = []
    for para in re.split(r"\n\s*\n|\n(?=[-*\d]+[.)]?\s)", text):
        para = re.sub(r"\s+", " ", para).strip(" -*#>")
        if para:
            parts += [s.strip() for s in _SENT.split(para) if s.strip()]
    return parts


def summarize_text(text: str, max_sentences: int = 4, max_chars: int = 800) -> str:
    sents = sentences(text)
    if not sents:
        return ""
    if len(sents) <= max_sentences:
        out = " ".join(sents)
        return out if len(out) <= max_chars else out[: max_chars - 1] + "…"
    freq = Counter(tokens(text))
    scored = []
    for i, s in enumerate(sents):
        toks = tokens(s)
        if not toks:
            continue
        score = sum(freq[t] for t in toks) / (len(toks) ** 0.7)
        if _KEY.search(s):
            score *= 1.6
        if _PATH.search(s):
            score *= 1.3
        if i == 0:
            score *= 1.5
        scored.append((score, i, s))
    top = sorted(sorted(scored, reverse=True)[:max_sentences], key=lambda x: x[1])
    out = " ".join(s for _, _, s in top)
    return out if len(out) <= max_chars else out[: max_chars - 1] + "…"


def _fmt(m: dict[str, Any], limit: int) -> str:
    head = f"[{m.get('sender', '?')} → {m.get('recipient', 'all')}"
    if m.get("type"):
        head += f" | {m['type']}"
    head += "]"
    body = str(m.get("content", "")).strip()
    if len(body) > limit:
        body = body[: limit - 40] + f"\n…[{len(body) - limit + 40} chars truncated]"
    return f"{head}\n{body}"


def summarize_messages(messages: list[dict[str, Any]], max_chars: int = 4000) -> str:
    lines = []
    files: list[str] = []
    for m in messages:
        content = str(m.get("content", ""))
        s = summarize_text(content, max_sentences=2, max_chars=300)
        if s:
            lines.append(f"- {m.get('sender', '?')} ({m.get('type', 'msg')}): {s}")
        for p in _PATH.findall(content):
            if p not in files:
                files.append(p)
    out = "\n".join(lines)
    if files:
        out += "\nFiles mentioned: " + ", ".join(files[:40])
    if len(out) > max_chars:
        # keep the head and the tail: early framing and the latest state matter most
        half = max_chars // 2 - 20
        out = out[:half] + "\n…\n" + out[-half:]
    return out


def compress_messages(messages: list[dict[str, Any]], budget_chars: int = 24_000, recent: int = 10,
                      cached_summary: str | None = None) -> dict[str, Any]:
    original = sum(len(str(m.get("content", ""))) for m in messages)
    recent = max(1, recent)
    older, newer = messages[:-recent], messages[-recent:]
    summary = ""
    if older:
        summary = cached_summary if cached_summary is not None else summarize_messages(older, max_chars=budget_chars // 4)

    def render(per_msg_limit: int) -> str:
        parts = []
        if summary:
            parts.append(f"## Summary of {len(older)} earlier messages\n{summary}")
        if newer:
            parts.append("## Recent messages\n" + "\n\n".join(_fmt(m, per_msg_limit) for m in newer))
        return "\n\n".join(parts)

    limit = max(400, budget_chars // max(1, len(newer)))
    text = render(limit)
    while len(text) > budget_chars and limit > 300:
        limit = int(limit * 0.75)
        text = render(limit)
    if len(text) > budget_chars:
        text = text[-budget_chars:]
    return {"text": text, "original_chars": original, "compressed_chars": len(text),
            "ratio": round(len(text) / original, 3) if original else 1.0,
            "summarized": len(older), "verbatim": len(newer), "summary": summary,
            "summary_upto": len(older)}
