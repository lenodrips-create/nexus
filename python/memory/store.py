"""Persistent local memory backed by SQLite (stdlib only).

Stores sessions, agent messages, tasks, architectural decisions, requirements,
debugging discoveries, file references, user-approved preferences, cached
context summaries and the project file index. All free text is redacted with
memory.redact before it is written.
"""
from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from typing import Any, Iterable

from .redact import redact

SCHEMA_VERSION = 1

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, name TEXT, mode TEXT, project_dir TEXT, objective TEXT,
  status TEXT, summary TEXT, providers TEXT, created_at REAL, updated_at REAL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  sender TEXT, recipient TEXT, task_id TEXT, type TEXT, status TEXT,
  content TEXT, meta TEXT, created_at REAL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
CREATE TABLE IF NOT EXISTS tasks (
  session_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT, description TEXT,
  assignee TEXT, status TEXT, depends_on TEXT, result TEXT, error TEXT,
  created_at REAL, updated_at REAL, PRIMARY KEY (session_id, id)
);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, project_dir TEXT,
  title TEXT, decision TEXT, rationale TEXT, votes TEXT, created_at REAL
);
CREATE TABLE IF NOT EXISTS requirements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, project_dir TEXT,
  text TEXT, source TEXT, created_at REAL
);
CREATE TABLE IF NOT EXISTS discoveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, project_dir TEXT,
  kind TEXT, content TEXT, file TEXT, created_at REAL
);
CREATE TABLE IF NOT EXISTS file_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, path TEXT,
  action TEXT, note TEXT, created_at REAL
);
CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT, updated_at REAL);
CREATE TABLE IF NOT EXISTS summaries (
  session_id TEXT NOT NULL, upto_seq INTEGER NOT NULL, text TEXT,
  PRIMARY KEY (session_id, upto_seq)
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, project_dir TEXT, mode TEXT,
  role TEXT, provider TEXT, model TEXT, ok INTEGER, limited INTEGER, duration_ms INTEGER,
  prompt_chars INTEGER, reply_chars INTEGER, input_tokens INTEGER, output_tokens INTEGER,
  cached_tokens INTEGER, cost_usd REAL, created_at REAL
);
CREATE INDEX IF NOT EXISTS idx_usage_time ON usage(created_at);
CREATE TABLE IF NOT EXISTS limit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT, status TEXT, message TEXT,
  utilization REAL, resets_at REAL, created_at REAL
);
CREATE TABLE IF NOT EXISTS file_index (
  root TEXT NOT NULL, path TEXT NOT NULL, size INTEGER, mtime REAL, sha1 TEXT,
  lang TEXT, lines INTEGER, symbols TEXT, PRIMARY KEY (root, path)
);
"""

_FTS = """
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  kind UNINDEXED, ref_id UNINDEXED, session_id UNINDEXED, content
);
"""


def _now() -> float:
    return time.time()


class MemoryStore:
    def __init__(self, path: str) -> None:
        self.path = path
        if path != ":memory:":
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.conn = sqlite3.connect(path, timeout=10, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.executescript(_SCHEMA)
        try:
            self.conn.executescript(_FTS)
            self.fts = True
        except sqlite3.OperationalError:
            self.fts = False  # FTS5 not compiled in: fall back to LIKE search
        self.conn.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)", (str(SCHEMA_VERSION),)
        )
        if path != ":memory:":
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass

    def close(self) -> None:
        self.conn.close()

    # ----------------------------------------------------------------- helpers
    def _index(self, kind: str, ref_id: str, session_id: str | None, content: str) -> None:
        if self.fts and content:
            self.conn.execute(
                "INSERT INTO search_fts(kind, ref_id, session_id, content) VALUES (?,?,?,?)",
                (kind, str(ref_id), session_id, content),
            )

    @staticmethod
    def _row(r: sqlite3.Row | None) -> dict[str, Any] | None:
        if r is None:
            return None
        d = dict(r)
        for k in ("providers", "meta", "depends_on", "votes", "symbols", "value"):
            if k in d and isinstance(d[k], str):
                try:
                    d[k] = json.loads(d[k])
                except ValueError:
                    pass
        return d

    def _rows(self, rs: Iterable[sqlite3.Row]) -> list[dict[str, Any]]:
        return [self._row(r) for r in rs]  # type: ignore[misc]

    # ---------------------------------------------------------------- sessions
    def create_session(self, name: str, mode: str, project_dir: str, objective: str = "",
                       providers: list[str] | None = None, id: str | None = None) -> dict[str, Any]:
        sid = id or time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
        t = _now()
        self.conn.execute(
            "INSERT INTO sessions(id,name,mode,project_dir,objective,status,summary,providers,created_at,updated_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?)",
            (sid, name, mode, project_dir, redact(objective), "active", "", json.dumps(providers or []), t, t),
        )
        self._index("session", sid, sid, f"{name} {redact(objective)}")
        return self.get_session(sid, include_messages=False)  # type: ignore[return-value]

    def update_session(self, id: str, **fields: Any) -> dict[str, Any] | None:
        allowed = {"name", "mode", "status", "summary", "objective", "providers", "project_dir"}
        sets, vals = [], []
        for k, v in fields.items():
            if k not in allowed or v is None:
                continue
            if k == "providers":
                v = json.dumps(v)
            elif isinstance(v, str):
                v = redact(v)
            sets.append(f"{k}=?")
            vals.append(v)
        if sets:
            sets.append("updated_at=?")
            vals.append(_now())
            vals.append(id)
            self.conn.execute(f"UPDATE sessions SET {', '.join(sets)} WHERE id=?", vals)
        return self.get_session(id, include_messages=False)

    def _match_session(self, ref: str) -> dict[str, Any] | None:
        """Resolve a unique prefix (`20261206-2008`) or random suffix (`d184a3`) of a session id."""
        ref = ref.strip()
        if len(ref) < 4 or any(c in ref for c in "%_"):
            return None
        rows = self.conn.execute(
            "SELECT * FROM sessions WHERE id LIKE ? OR id LIKE ? ORDER BY updated_at DESC LIMIT 6",
            (ref + "%", "%-" + ref + "%")).fetchall()
        if not rows:
            return None
        if len(rows) > 1:
            ids = ", ".join(r["id"] for r in rows[:5])
            raise ValueError(f'"{ref}" matches more than one session ({ids}{", ..." if len(rows) > 5 else ""}); use more characters')
        return self._row(rows[0])

    def get_session(self, id: str, include_messages: bool = True) -> dict[str, Any] | None:
        s = self._row(self.conn.execute("SELECT * FROM sessions WHERE id=?", (id,)).fetchone())
        if s is None:
            s = self._match_session(id)
            if s is None:
                return None
            id = s["id"]  # type: ignore[index]
        if include_messages:
            s["messages"] = self.list_messages(id)  # type: ignore[index]
            s["tasks"] = self.list_tasks(id)  # type: ignore[index]
            s["decisions"] = self._rows(self.conn.execute(
                "SELECT * FROM decisions WHERE session_id=? ORDER BY id", (id,)))  # type: ignore[index]
            s["requirements"] = self._rows(self.conn.execute(
                "SELECT * FROM requirements WHERE session_id=? ORDER BY id", (id,)))  # type: ignore[index]
            s["discoveries"] = self._rows(self.conn.execute(
                "SELECT * FROM discoveries WHERE session_id=? ORDER BY id", (id,)))  # type: ignore[index]
            s["file_refs"] = self._rows(self.conn.execute(
                "SELECT * FROM file_refs WHERE session_id=? ORDER BY id", (id,)))  # type: ignore[index]
        return s

    def list_sessions(self, limit: int = 50, query: str | None = None) -> list[dict[str, Any]]:
        sql = ("SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id=s.id) AS message_count"
               " FROM sessions s")
        args: list[Any] = []
        if query:
            sql += " WHERE s.name LIKE ? OR s.objective LIKE ? OR s.id LIKE ?"
            q = f"%{query}%"
            args += [q, q, q]
        sql += " ORDER BY s.updated_at DESC LIMIT ?"
        args.append(limit)
        return self._rows(self.conn.execute(sql, args))

    def delete_session(self, id: str) -> bool:
        s = self.get_session(id, include_messages=False)
        if not s:
            return False
        sid = s["id"]
        with self.conn:
            for table in ("messages", "tasks", "decisions", "requirements", "discoveries", "file_refs", "summaries"):
                self.conn.execute(f"DELETE FROM {table} WHERE session_id=?", (sid,))
            if self.fts:
                self.conn.execute("DELETE FROM search_fts WHERE session_id=?", (sid,))
            self.conn.execute("DELETE FROM sessions WHERE id=?", (sid,))
        return True

    def prune_sessions(self, keep: int) -> int:
        rows = self.conn.execute("SELECT id FROM sessions ORDER BY updated_at DESC LIMIT -1 OFFSET ?",
                                 (max(keep, 0),)).fetchall()
        for r in rows:
            self.delete_session(r["id"])
        return len(rows)

    # ---------------------------------------------------------------- messages
    def add_message(self, session_id: str, msg: dict[str, Any]) -> dict[str, Any]:
        mid = msg.get("id") or uuid.uuid4().hex
        seq = self.conn.execute("SELECT COALESCE(MAX(seq),0)+1 FROM messages WHERE session_id=?",
                                (session_id,)).fetchone()[0]
        content = redact(str(msg.get("content", "")))
        meta = msg.get("meta") or {}
        ts = msg.get("timestamp")
        created = _now()
        if isinstance(ts, (int, float)):
            created = float(ts) / (1000.0 if ts > 1e11 else 1.0)
        self.conn.execute(
            "INSERT OR REPLACE INTO messages(id,session_id,seq,sender,recipient,task_id,type,status,content,meta,created_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (mid, session_id, seq, msg.get("sender"), msg.get("recipient"), msg.get("taskId"),
             msg.get("type"), msg.get("status"), content, json.dumps(meta), created),
        )
        self.conn.execute("UPDATE sessions SET updated_at=? WHERE id=?", (_now(), session_id))
        self._index("message", mid, session_id, f"{msg.get('sender', '')}: {content}")
        return {"id": mid, "seq": seq}

    def list_messages(self, session_id: str, after_seq: int = 0, limit: int = 10_000) -> list[dict[str, Any]]:
        return self._rows(self.conn.execute(
            "SELECT * FROM messages WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?",
            (session_id, after_seq, limit)))

    # ------------------------------------------------------------------- tasks
    def upsert_task(self, session_id: str, task: dict[str, Any]) -> None:
        t = _now()
        self.conn.execute(
            "INSERT INTO tasks(session_id,id,title,description,assignee,status,depends_on,result,error,created_at,updated_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?)"
            " ON CONFLICT(session_id,id) DO UPDATE SET title=excluded.title, description=excluded.description,"
            " assignee=excluded.assignee, status=excluded.status, depends_on=excluded.depends_on,"
            " result=excluded.result, error=excluded.error, updated_at=excluded.updated_at",
            (session_id, task["id"], redact(task.get("title", "")), redact(task.get("description", "")),
             task.get("assignee"), task.get("status", "pending"), json.dumps(task.get("dependsOn", [])),
             redact(task.get("result") or ""), redact(task.get("error") or ""), t, t),
        )

    def list_tasks(self, session_id: str) -> list[dict[str, Any]]:
        return self._rows(self.conn.execute("SELECT * FROM tasks WHERE session_id=? ORDER BY created_at, id",
                                            (session_id,)))

    # --------------------------------------------------------- knowledge items
    def _project_of(self, session_id: str | None) -> str | None:
        if not session_id:
            return None
        r = self.conn.execute("SELECT project_dir FROM sessions WHERE id=?", (session_id,)).fetchone()
        return r["project_dir"] if r else None

    def add_decision(self, session_id: str, title: str, decision: str, rationale: str = "",
                     votes: Any = None) -> int:
        cur = self.conn.execute(
            "INSERT INTO decisions(session_id,project_dir,title,decision,rationale,votes,created_at) VALUES (?,?,?,?,?,?,?)",
            (session_id, self._project_of(session_id), redact(title), redact(decision), redact(rationale),
             json.dumps(votes), _now()))
        self._index("decision", str(cur.lastrowid), session_id, f"{title} {decision} {rationale}")
        return int(cur.lastrowid)

    def add_requirement(self, session_id: str, text: str, source: str = "user") -> int:
        cur = self.conn.execute(
            "INSERT INTO requirements(session_id,project_dir,text,source,created_at) VALUES (?,?,?,?,?)",
            (session_id, self._project_of(session_id), redact(text), source, _now()))
        self._index("requirement", str(cur.lastrowid), session_id, text)
        return int(cur.lastrowid)

    def add_discovery(self, session_id: str, kind: str, content: str, file: str | None = None) -> int:
        cur = self.conn.execute(
            "INSERT INTO discoveries(session_id,project_dir,kind,content,file,created_at) VALUES (?,?,?,?,?,?)",
            (session_id, self._project_of(session_id), kind, redact(content), file, _now()))
        self._index("discovery", str(cur.lastrowid), session_id, f"{kind} {content} {file or ''}")
        return int(cur.lastrowid)

    def add_file_ref(self, session_id: str, path: str, action: str, note: str = "") -> int:
        cur = self.conn.execute(
            "INSERT INTO file_refs(session_id,path,action,note,created_at) VALUES (?,?,?,?,?)",
            (session_id, path, action, redact(note), _now()))
        return int(cur.lastrowid)

    def project_knowledge(self, project_dir: str, limit: int = 30) -> dict[str, Any]:
        """Structured knowledge accumulated across every session on a project."""
        q = lambda table: self._rows(self.conn.execute(  # noqa: E731
            f"SELECT * FROM {table} WHERE project_dir=? ORDER BY id DESC LIMIT ?", (project_dir, limit)))
        return {"requirements": q("requirements"), "decisions": q("decisions"), "discoveries": q("discoveries")}

    # ------------------------------------------------------------- preferences
    def set_preference(self, key: str, value: Any) -> None:
        self.conn.execute("INSERT OR REPLACE INTO preferences(key,value,updated_at) VALUES (?,?,?)",
                          (key, json.dumps(value), _now()))

    def get_preferences(self) -> dict[str, Any]:
        return {r["key"]: json.loads(r["value"]) for r in self.conn.execute("SELECT * FROM preferences")}

    def delete_preference(self, key: str) -> bool:
        return self.conn.execute("DELETE FROM preferences WHERE key=?", (key,)).rowcount > 0

    # --------------------------------------------------------------- summaries
    def get_summary(self, session_id: str, upto_seq: int) -> str | None:
        r = self.conn.execute("SELECT text FROM summaries WHERE session_id=? AND upto_seq=?",
                              (session_id, upto_seq)).fetchone()
        return r["text"] if r else None

    def put_summary(self, session_id: str, upto_seq: int, text: str) -> None:
        self.conn.execute("INSERT OR REPLACE INTO summaries(session_id,upto_seq,text) VALUES (?,?,?)",
                          (session_id, upto_seq, text))

    # ------------------------------------------------------------------ search
    def search(self, query: str, limit: int = 20) -> list[dict[str, Any]]:
        query = query.strip()
        if not query:
            return []
        results: list[dict[str, Any]] = []
        if self.fts:
            terms = " ".join('"' + t.replace('"', '') + '"' for t in query.split() if t.replace('"', ''))
            try:
                rows = self.conn.execute(
                    "SELECT kind, ref_id, session_id, snippet(search_fts, 3, '[', ']', '…', 12) AS snippet"
                    " FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT ?", (terms, limit)).fetchall()
                results = [dict(r) for r in rows]
            except sqlite3.OperationalError:
                results = []
        if not results:
            like = f"%{query}%"
            rows = self.conn.execute(
                "SELECT 'message' AS kind, id AS ref_id, session_id, substr(content,1,200) AS snippet"
                " FROM messages WHERE content LIKE ? ORDER BY created_at DESC LIMIT ?", (like, limit)).fetchall()
            results = [dict(r) for r in rows]
        names = {}
        for r in results:
            sid = r.get("session_id")
            if sid and sid not in names:
                row = self.conn.execute("SELECT name FROM sessions WHERE id=?", (sid,)).fetchone()
                names[sid] = row["name"] if row else None
            r["session_name"] = names.get(sid)
        return results

    # ------------------------------------------------------------------ export
    def export_session(self, id: str, fmt: str = "md") -> str:
        s = self.get_session(id)
        if not s:
            raise KeyError(f"no such session: {id}")
        if fmt == "json":
            return json.dumps(s, indent=2, default=str)
        lines = [f"# Nexus session: {s['name']}", "",
                 f"- **ID:** {s['id']}", f"- **Mode:** {s['mode']}", f"- **Status:** {s['status']}",
                 f"- **Project:** {s['project_dir']}",
                 f"- **Started:** {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(s['created_at']))}", "",
                 "## Objective", "", s.get("objective") or "(none)", ""]
        if s.get("summary"):
            lines += ["## Summary", "", s["summary"], ""]
        if s["requirements"]:
            lines += ["## Requirements", ""] + [f"- {r['text']}" for r in s["requirements"]] + [""]
        if s["decisions"]:
            lines += ["## Decisions", ""]
            for d in s["decisions"]:
                lines.append(f"- **{d['title']}**: {d['decision']}" + (f" — {d['rationale']}" if d['rationale'] else ""))
            lines.append("")
        if s["tasks"]:
            lines += ["## Tasks", "", "| ID | Title | Assignee | Status |", "|---|---|---|---|"]
            for t in s["tasks"]:
                lines.append(f"| {t['id']} | {t['title']} | {t['assignee'] or ''} | {t['status']} |")
            lines.append("")
        lines += ["## Conversation", ""]
        for m in s["messages"]:
            ts = time.strftime("%H:%M:%S", time.localtime(m["created_at"]))
            lines += [f"### [{ts}] {m['sender']} → {m['recipient']} ({m['type']}, {m['status']})", "", m["content"], ""]
        return "\n".join(lines)

    # -------------------------------------------------------------- file index
    def index_rows(self, root: str) -> dict[str, dict[str, Any]]:
        return {r["path"]: self._row(r) for r in self.conn.execute("SELECT * FROM file_index WHERE root=?", (root,))}  # type: ignore[misc]

    def index_put(self, root: str, row: dict[str, Any]) -> None:
        self.conn.execute(
            "INSERT OR REPLACE INTO file_index(root,path,size,mtime,sha1,lang,lines,symbols) VALUES (?,?,?,?,?,?,?,?)",
            (root, row["path"], row["size"], row["mtime"], row["sha1"], row["lang"], row["lines"],
             json.dumps(row.get("symbols", []))))

    def index_delete(self, root: str, paths: Iterable[str]) -> None:
        self.conn.executemany("DELETE FROM file_index WHERE root=? AND path=?", [(root, p) for p in paths])

    # ------------------------------------------------------------------- usage
    _USAGE_FIELDS = ("session_id", "project_dir", "mode", "role", "provider", "model", "ok", "limited",
                     "duration_ms", "prompt_chars", "reply_chars", "input_tokens", "output_tokens",
                     "cached_tokens", "cost_usd")

    def record_usage(self, row: dict[str, Any]) -> int:
        """One agent turn: who ran, on which provider/model, how long, how big. No content is stored."""
        vals = []
        for f in self._USAGE_FIELDS:
            v = row.get(f)
            if f in ("ok", "limited"):
                v = 1 if v else 0
            elif f in ("duration_ms", "prompt_chars", "reply_chars", "input_tokens", "output_tokens", "cached_tokens"):
                v = int(v) if isinstance(v, (int, float)) and v >= 0 else None
            elif f == "cost_usd":
                v = float(v) if isinstance(v, (int, float)) and v >= 0 else None
            elif v is not None:
                v = str(v)[:200]
            vals.append(v)
        if not row.get("project_dir") and row.get("session_id"):
            vals[1] = self._project_of(row["session_id"])
        cur = self.conn.execute(
            f"INSERT INTO usage({', '.join(self._USAGE_FIELDS)}, created_at) VALUES ({', '.join('?' * len(vals))}, ?)",
            (*vals, row.get("created_at") or _now()))
        return int(cur.lastrowid)

    def record_limit(self, provider: str, status: str, message: str, utilization: float | None = None,
                     resets_at: float | None = None) -> None:
        last = self.conn.execute("SELECT status, message, created_at FROM limit_events WHERE provider=? "
                                 "ORDER BY id DESC LIMIT 1", (provider,)).fetchone()
        # the CLIs repeat the same notice on every turn; keep one row per change (or per 10 minutes)
        if last and last["status"] == status and last["message"] == message and _now() - last["created_at"] < 600:
            return
        self.conn.execute("INSERT INTO limit_events(provider, status, message, utilization, resets_at, created_at) "
                          "VALUES (?, ?, ?, ?, ?, ?)", (provider, status, str(message)[:300], utilization, resets_at, _now()))

    def usage_rows(self, since: float = 0, session_id: str | None = None,
                   project_dir: str | None = None) -> list[dict[str, Any]]:
        q, args = "SELECT * FROM usage WHERE created_at >= ?", [since]
        if session_id:
            s = self._match_session(session_id)
            q += " AND session_id = ?"
            args.append(s["id"] if s else session_id)
        if project_dir:
            q += " AND project_dir = ?"
            args.append(project_dir)
        return self._rows(self.conn.execute(q + " ORDER BY created_at", args))

    def limit_rows(self, since: float = 0) -> list[dict[str, Any]]:
        return self._rows(self.conn.execute(
            "SELECT * FROM limit_events WHERE created_at >= ? ORDER BY id DESC LIMIT 50", (since,)))

    def clear_usage(self) -> int:
        n = self.conn.execute("SELECT COUNT(*) FROM usage").fetchone()[0]
        with self.conn:
            self.conn.execute("DELETE FROM usage")
            self.conn.execute("DELETE FROM limit_events")
        return int(n)

    def stats(self) -> dict[str, Any]:
        c = lambda t: self.conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]  # noqa: E731
        size = os.path.getsize(self.path) if self.path != ":memory:" and os.path.exists(self.path) else 0
        return {"sessions": c("sessions"), "messages": c("messages"), "decisions": c("decisions"),
                "indexed_files": c("file_index"), "db_bytes": size, "fts": self.fts}
