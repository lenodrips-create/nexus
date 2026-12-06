#!/usr/bin/env python3
"""nexus-mind: the Python intelligence service of Nexus AI.

Speaks newline-delimited JSON on stdin/stdout (same envelope as nexus-core):
  -> {"id": 1, "method": "session.create", "params": {...}}
  <- {"id": 1, "ok": true, "result": {...}}

Usage: python3 service.py --db ~/.nexus/memory.db
       python3 service.py --selftest
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
from typing import Any, Callable

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from analysis import usage_report, analyze_files, compare_proposals, find_duplicates, parse_response, tally_votes  # noqa: E402
from context import compress_messages, project_overview, query_index, summarize_text, update_index  # noqa: E402
from memory import MemoryStore, redact  # noqa: E402

VERSION = "1.0.0"


class Service:
    def __init__(self, db_path: str) -> None:
        self.store = MemoryStore(db_path)
        s = self.store
        self.methods: dict[str, Callable[[dict[str, Any]], Any]] = {
            "ping": lambda p: {"version": VERSION, "pid": os.getpid(), "python": sys.version.split()[0],
                               "fts": s.fts},
            # sessions & memory
            "session.create": lambda p: s.create_session(p["name"], p.get("mode", "team"), p.get("project_dir", ""),
                                                         p.get("objective", ""), p.get("providers"), p.get("id")),
            "session.update": lambda p: s.update_session(p["id"], **{k: v for k, v in p.items() if k != "id"}),
            "session.get": lambda p: s.get_session(p["id"], p.get("include_messages", True)),
            "session.list": lambda p: s.list_sessions(p.get("limit", 50), p.get("query")),
            "session.delete": lambda p: {"deleted": s.delete_session(p["id"])},
            "session.export": self._export,
            "session.prune": lambda p: {"pruned": s.prune_sessions(int(p.get("keep", 200)))},
            "message.add": lambda p: s.add_message(p["session_id"], p["message"]),
            "message.list": lambda p: s.list_messages(p["session_id"], p.get("after_seq", 0), p.get("limit", 10000)),
            "task.upsert": lambda p: s.upsert_task(p["session_id"], p["task"]) or {"ok": True},
            "decision.add": lambda p: {"id": s.add_decision(p["session_id"], p["title"], p["decision"],
                                                            p.get("rationale", ""), p.get("votes"))},
            "requirement.add": lambda p: {"id": s.add_requirement(p["session_id"], p["text"], p.get("source", "user"))},
            "discovery.add": lambda p: {"id": s.add_discovery(p["session_id"], p.get("kind", "note"), p["content"],
                                                              p.get("file"))},
            "file_ref.add": lambda p: {"id": s.add_file_ref(p["session_id"], p["path"], p.get("action", "read"),
                                                            p.get("note", ""))},
            "knowledge.get": lambda p: s.project_knowledge(p["project_dir"], p.get("limit", 30)),
            "preference.set": lambda p: s.set_preference(p["key"], p["value"]) or {"ok": True},
            "preference.list": lambda p: s.get_preferences(),
            "preference.delete": lambda p: {"deleted": s.delete_preference(p["key"])},
            "memory.search": lambda p: s.search(p["query"], p.get("limit", 20)),
            "memory.stats": lambda p: s.stats(),
            # usage
            "usage.record": lambda p: {"id": s.record_usage(p.get("row") or {})},
            "usage.limit": lambda p: s.record_limit(p["provider"], p.get("status", "ok"), p.get("message", ""),
                                                    p.get("utilization"), p.get("resets_at")) or {"ok": True},
            "usage.report": self._usage_report,
            "usage.clear": lambda p: {"deleted": s.clear_usage()},
            # context
            "context.build": self._context_build,
            "context.compress": lambda p: compress_messages(p.get("messages", []), p.get("budget_chars", 24000),
                                                            p.get("recent", 10)),
            "summarize": lambda p: {"summary": summarize_text(p.get("text", ""), p.get("max_sentences", 4),
                                                              p.get("max_chars", 800))},
            "redact": lambda p: {"text": redact(p.get("text", ""))},
            # analysis
            "analyze.response": lambda p: parse_response(p.get("text", "")),
            "analyze.compare": lambda p: compare_proposals(p.get("proposals", [])),
            "analyze.votes": lambda p: tally_votes(p.get("votes", [])),
            "analyze.duplicates": lambda p: {"pairs": find_duplicates(p.get("items", []), p.get("threshold", 0.6))},
            "analyze.code": lambda p: analyze_files(p["root"], p.get("paths") or self._all_paths(p["root"]),
                                                    p.get("max_bytes", 512_000)),
            # file index
            "index.update": lambda p: update_index(s, p["root"], p.get("max_files", 20000)),
            "index.query": lambda p: query_index(s, p["root"], p.get("query", ""), p.get("limit", 12)),
            "index.overview": lambda p: project_overview(s, p["root"], p.get("max_tree", 120)),
        }

    def _usage_report(self, p: dict[str, Any]) -> dict[str, Any]:
        import time as _t
        days = p.get("days")
        since = _t.time() - float(days) * 86400 if days else 0
        rows = self.store.usage_rows(since, p.get("session_id"), p.get("project_dir"))
        return usage_report(rows, self.store.limit_rows(since), float(days) if days else None, names=p.get("names"))

    def _all_paths(self, root: str) -> list[str]:
        from context.indexer import walk
        return walk(root, 5000)

    def _export(self, p: dict[str, Any]) -> dict[str, Any]:
        text = self.store.export_session(p["id"], p.get("format", "md"))
        path = p.get("path")
        if path:
            path = os.path.expanduser(path)
            os.makedirs(os.path.dirname(os.path.abspath(path)) or ".", exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
            return {"path": os.path.abspath(path), "bytes": len(text.encode("utf-8"))}
        return {"text": text}

    def _context_build(self, p: dict[str, Any]) -> dict[str, Any]:
        """Compressed shared context for an agent turn, with cached summaries."""
        sid = p["session_id"]
        budget = int(p.get("budget_chars", 24000))
        recent = int(p.get("recent", 10))
        msgs = self.store.list_messages(sid)
        cutoff = max(0, len(msgs) - recent)
        cached = self.store.get_summary(sid, cutoff) if cutoff else None
        res = compress_messages(msgs, budget, recent, cached)
        if cutoff and cached is None and res["summary"]:
            self.store.put_summary(sid, cutoff, res["summary"])
        sess = self.store.get_session(sid, include_messages=False) or {}
        extra = []
        if sess.get("project_dir"):
            k = self.store.project_knowledge(sess["project_dir"], 15)
            if k["requirements"]:
                extra.append("## Known requirements\n" + "\n".join(f"- {r['text']}" for r in reversed(k["requirements"])))
            if k["decisions"]:
                extra.append("## Decisions so far\n" + "\n".join(
                    f"- {d['title']}: {d['decision']}" for d in reversed(k["decisions"])))
            if k["discoveries"]:
                extra.append("## Discoveries\n" + "\n".join(
                    f"- [{d['kind']}] {d['content'][:300]}" + (f" ({d['file']})" if d['file'] else "")
                    for d in reversed(k["discoveries"])))
        text = "\n\n".join(extra + [res["text"]]) if extra else res["text"]
        if len(text) > budget:
            text = text[:budget // 3] + "\n…\n" + text[-(budget - budget // 3 - 3):]
        res["text"] = text
        res["cached_summary"] = cached is not None
        return res

    def handle(self, line: str) -> dict[str, Any]:
        try:
            req = json.loads(line)
        except ValueError as e:
            return {"id": None, "ok": False, "error": {"message": f"invalid JSON: {e}"}}
        rid = req.get("id")
        fn = self.methods.get(req.get("method", ""))
        if fn is None:
            return {"id": rid, "ok": False, "error": {"message": f"unknown method: {req.get('method')}"}}
        try:
            return {"id": rid, "ok": True, "result": fn(req.get("params") or {})}
        except KeyError as e:
            return {"id": rid, "ok": False, "error": {"message": f"missing parameter: {e}"}}
        except Exception as e:  # report, never crash the service
            return {"id": rid, "ok": False, "error": {"message": f"{type(e).__name__}: {e}",
                                                      "trace": traceback.format_exc(limit=3)}}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=os.path.join(os.environ.get("NEXUS_HOME", os.path.expanduser("~/.nexus")), "memory.db"))
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        svc = Service(":memory:")
        s = svc.store.create_session("selftest", "solo", os.getcwd(), "check")
        svc.store.add_message(s["id"], {"sender": "user", "recipient": "all", "type": "report", "content": "hello"})
        r = parse_response('ok\n```nexus\n{"status":"done","summary":"fine"}\n```')
        assert r["valid"] and r["summary"] == "fine"
        print(json.dumps({"ok": True, "version": VERSION, "python": sys.version.split()[0], "fts": svc.store.fts}))
        return 0
    svc = Service(args.db)
    out = sys.stdout
    out.write(json.dumps({"event": "ready", "data": {"version": VERSION, "pid": os.getpid()}}) + "\n")
    out.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        resp = svc.handle(line)
        out.write(json.dumps(resp, default=str) + "\n")
        out.flush()
    svc.store.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
