"""Usage analysis: turn the per-turn usage log into totals, breakdowns and plain-English findings.

Token counts are only what the provider CLIs themselves report (Claude Code and
Codex do; Ollama and Copilot do not). Where a CLI reports nothing, an estimate
of about 4 characters per token is given separately and always labelled as an
estimate. `cost_usd` is the API-equivalent figure some CLIs print; on a
subscription it is not what you are billed.
"""
from __future__ import annotations

import time
from typing import Any, Iterable

_SUMS = ("duration_ms", "prompt_chars", "reply_chars", "input_tokens", "output_tokens", "cached_tokens")


def _blank() -> dict[str, Any]:
    d: dict[str, Any] = {k: 0 for k in _SUMS}
    d.update(turns=0, ok=0, failed=0, limited=0, cost_usd=0.0, cost_known=0, tokens_known=0, estimated_tokens=0)
    return d


def _add(acc: dict[str, Any], r: dict[str, Any]) -> None:
    acc["turns"] += 1
    if r.get("ok"):
        acc["ok"] += 1
    else:
        acc["failed"] += 1
    if r.get("limited"):
        acc["limited"] += 1
    for k in _SUMS:
        v = r.get(k)
        if isinstance(v, (int, float)):
            acc[k] += int(v)
    if r.get("input_tokens") is not None or r.get("output_tokens") is not None:
        acc["tokens_known"] += 1
    else:
        acc["estimated_tokens"] += ((r.get("prompt_chars") or 0) + (r.get("reply_chars") or 0)) // 4
    if isinstance(r.get("cost_usd"), (int, float)):
        acc["cost_usd"] += float(r["cost_usd"])
        acc["cost_known"] += 1


def _finish(acc: dict[str, Any], total_turns: int) -> dict[str, Any]:
    t = acc["turns"] or 1
    acc["share"] = round(100.0 * acc["turns"] / total_turns, 1) if total_turns else 0.0
    acc["success_rate"] = round(100.0 * acc["ok"] / t, 1)
    acc["avg_seconds"] = round(acc["duration_ms"] / t / 1000.0, 1)
    acc["tokens"] = acc["input_tokens"] + acc["output_tokens"]
    acc["cost_usd"] = round(acc["cost_usd"], 4)
    return acc


def _group(rows: Iterable[dict[str, Any]], key, total: int) -> list[dict[str, Any]]:
    groups: dict[str, dict[str, Any]] = {}
    for r in rows:
        k = key(r)
        _add(groups.setdefault(k, _blank()), r)
    out = [dict(_finish(v, total), key=k) for k, v in groups.items()]
    out.sort(key=lambda x: (-x["turns"], x["key"]))
    return out


def _model_key(r: dict[str, Any]) -> str:
    return f"{r.get('provider') or '?'}:{r.get('model') or 'default'}"


def usage_report(rows: list[dict[str, Any]], limits: list[dict[str, Any]] | None = None,
                 days: float | None = None, now: float | None = None,
                 names: dict[str, str] | None = None) -> dict[str, Any]:
    now = now or time.time()
    total = len(rows)
    totals = _blank()
    for r in rows:
        _add(totals, r)
    _finish(totals, total)
    by_model = _group(rows, _model_key, total)
    by_provider = _group(rows, lambda r: r.get("provider") or "?", total)
    by_role = _group(rows, lambda r: r.get("role") or "?", total)
    by_day = _group(rows, lambda r: time.strftime("%Y-%m-%d", time.localtime(r.get("created_at") or 0)), total)
    by_day.sort(key=lambda x: x["key"])
    by_session = _group(rows, lambda r: r.get("session_id") or "?", total)[:10]
    return {
        "days": days,
        "since": (now - days * 86400) if days else (rows[0]["created_at"] if rows else None),
        "totals": totals,
        "by_model": by_model,
        "by_provider": by_provider,
        "by_role": by_role,
        "by_day": by_day,
        "by_session": by_session,
        "limits": limits or [],
        "findings": findings(totals, by_model, by_provider, by_role, limits or [], names or {}),
    }


def findings(totals: dict[str, Any], by_model: list[dict[str, Any]], by_provider: list[dict[str, Any]],
             by_role: list[dict[str, Any]], limits: list[dict[str, Any]],
             names: dict[str, str] | None = None) -> list[str]:
    """Short, factual observations. Nothing here is a guess about quality."""
    names = names or {}
    nm = lambda k: names.get(k, k)  # noqa: E731
    out: list[str] = []
    if not totals["turns"]:
        return ["No AI turns recorded yet. Run something, then check again."]
    top = by_provider[0]
    lead = "The only turn" if totals["turns"] == 1 else f"All {totals['turns']} turns"
    if len(by_provider) == 1:
        out.append(f"{lead} used {top['key']}. Give some roles a different AI "
                   f"(Ctrl-R, or nexus roles set <role> <provider>) to spread the load and get independent opinions.")
    elif top["share"] >= 75:
        out.append(f"{top['key']} did {top['share']:.0f}% of the work.")
    else:
        out.append("Work was spread across " + ", ".join(f"{p['key']} {p['share']:.0f}%" for p in by_provider) + ".")
    busiest = by_role[0]
    if len(by_role) > 1 and busiest["turns"] > by_role[1]["turns"]:
        out.append(f"Busiest role: {nm(busiest['key'])} ({busiest['turns']} turn{'s' if busiest['turns'] != 1 else ''}, {busiest['share']:.0f}%).")
    timed = [r for r in by_role if r["turns"] >= 2]
    if len(timed) > 1:
        slow = max(timed, key=lambda r: r["avg_seconds"])
        out.append(f"Slowest role on average: {nm(slow['key'])} ({slow['avg_seconds']}s per turn).")
    for m in by_model:
        if m["turns"] >= 3 and m["success_rate"] < 80:
            out.append(f"{m['key']} failed {m['failed']} of {m['turns']} turns ({m['success_rate']:.0f}% succeeded).")
    if totals["limited"]:
        out.append(f"A usage limit stopped {totals['limited']} turn{'s' if totals['limited'] != 1 else ''}.")
    warn = [lim for lim in limits if lim.get("status") in ("warning", "limited")]
    if warn:
        last = warn[0]
        out.append(f"Latest limit notice: {last.get('message')} "
                   f"({time.strftime('%d %b %H:%M', time.localtime(last.get('created_at') or 0))}).")
    if totals["tokens_known"] < totals["turns"]:
        out.append(f"{totals['turns'] - totals['tokens_known']} turn(s) came from CLIs that do not report tokens; "
                   f"those are estimated at about 4 characters per token.")
    return out
