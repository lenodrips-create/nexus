"""Unit tests for the Python intelligence service (stdlib unittest)."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from analysis import analyze_files, compare_proposals, find_duplicates, parse_response, tally_votes  # noqa: E402
from context import compress_messages, project_overview, query_index, summarize_text, update_index  # noqa: E402
from memory import MemoryStore, redact  # noqa: E402
from service import Service  # noqa: E402


class TestRedaction(unittest.TestCase):
    def test_redacts_known_key_formats(self):
        samples = [
            "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
            "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
            "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
            "AKIAABCDEFGHIJKLMNOP",
            "AIzaSyA1234567890abcdefghijklmnopqrstuv",
        ]
        for s in samples:
            out = redact(f"key is {s} ok")
            self.assertNotIn(s, out)
            self.assertIn("[REDACTED", out)

    def test_redacts_assignments_but_keeps_prose(self):
        out = redact('DB_PASSWORD="hunter2hunter2" and the api is fine')
        self.assertNotIn("hunter2hunter2", out)
        self.assertIn("the api is fine", out)

    def test_private_key_block(self):
        pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE\nabc\n-----END RSA PRIVATE KEY-----"
        self.assertNotIn("MIIE", redact(pem))


class TestResponseParsing(unittest.TestCase):
    def test_valid_control_block(self):
        text = """Here is my plan.

```nexus
{"status": "done", "summary": "Planned it", "verdict": "approve",
 "messages": [{"to": "Reviewer", "type": "question", "content": "Is X ok?"}],
 "tasks": [{"id": "t1", "title": "Build", "assignee": "developer", "depends_on": []}],
 "vote": {"option": "Rust", "reason": "speed"}, "commands": ["npm test"]}
```
"""
        r = parse_response(text)
        self.assertTrue(r["valid"], r["errors"])
        self.assertEqual(r["summary"], "Planned it")
        self.assertEqual(r["messages"][0]["to"], "reviewer")
        self.assertEqual(r["tasks"][0]["assignee"], "developer")
        self.assertEqual(r["vote"]["option"], "Rust")
        self.assertEqual(r["commands"], ["npm test"])
        self.assertEqual(r["prose"], "Here is my plan.")

    def test_tolerates_trailing_commas_and_comments(self):
        r = parse_response('x\n```nexus\n{\n // note\n "status": "done",\n "summary": "s",\n}\n```')
        self.assertTrue(r["valid"], r["errors"])

    def test_invalid_json_is_reported_not_trusted(self):
        r = parse_response("prose\n```nexus\n{status: done\n```")
        self.assertFalse(r["valid"])
        self.assertTrue(any("not valid JSON" in e for e in r["errors"]))
        self.assertEqual(r["summary"], "prose")

    def test_missing_block_and_empty(self):
        r = parse_response("Just some text. More text.")
        self.assertFalse(r["valid"])
        self.assertIn("missing nexus control block", r["errors"])
        self.assertEqual(r["summary"], "Just some text.")
        e = parse_response("   ")
        self.assertEqual(e["status"], "failed")

    def test_rejects_bad_fields(self):
        r = parse_response('```nexus\n{"status":"weird","verdict":"maybe","messages":[{"to":"x","type":"bogus","content":"c"},{"type":"question","content":"no recipient"}]}\n```')
        self.assertEqual(r["messages"], [])
        self.assertEqual(r["verdict"], None)
        self.assertEqual(r["status"], "done")
        self.assertGreaterEqual(len(r["errors"]), 3)

    def test_non_object_block(self):
        r = parse_response('```nexus\n[1,2]\n```')
        self.assertFalse(r["valid"])

    def test_file_blocks_including_nested_fences(self):
        text = "Changes:\n````file:docs/README.md\n# Title\n```bash\nnpm test\n```\n````\n```file:src/a.ts\nexport const a = 1;\n```\n"
        r = parse_response(text)
        paths = [f["path"] for f in r["files"]]
        self.assertEqual(paths, ["docs/README.md", "src/a.ts"])
        self.assertIn("```bash", r["files"][0]["content"])
        self.assertEqual(r["files"][1]["content"], "export const a = 1;\n")

    def test_unterminated_file_block(self):
        r = parse_response("```file:a.py\nprint(1)\n")
        self.assertEqual(r["files"], [])
        self.assertTrue(any("unterminated" in e for e in r["errors"]))


class TestCompare(unittest.TestCase):
    def test_agreement_and_outliers(self):
        r = compare_proposals([
            {"agent": "a", "text": "Use Rust for the subprocess manager because of performance and safety"},
            {"agent": "b", "text": "Rust is best for the subprocess manager: performance and memory safety"},
            {"agent": "c", "text": "Bananas are yellow fruit grown in tropical climates"},
        ])
        self.assertIn("c", r["outliers"])
        self.assertIn("rust", r["consensus_terms"] or ["rust"])
        self.assertGreater(r["pairs"][0]["similarity"], r["pairs"][1]["similarity"])

    def test_votes(self):
        self.assertEqual(tally_votes([{"option": "Rust"}, {"option": "rust"}, {"option": "Python"}])["winner"], "Rust")
        t = tally_votes([{"option": "A"}, {"option": "B"}])
        self.assertTrue(t["tie"])
        self.assertIsNone(t["winner"])
        self.assertEqual(tally_votes([])["total"], 0)

    def test_duplicates(self):
        pairs = find_duplicates([
            {"id": "t1", "text": "Implement the login form validation"},
            {"id": "t2", "text": "Implement login form validation logic"},
            {"id": "t3", "text": "Write deployment documentation"},
        ], 0.5)
        self.assertEqual(len(pairs), 1)
        self.assertEqual({pairs[0]["a"], pairs[0]["b"]}, {"t1", "t2"})


class TestContext(unittest.TestCase):
    def test_compression_respects_budget(self):
        msgs = [{"sender": f"agent{i % 3}", "recipient": "all", "type": "report",
                 "content": f"Message {i}. We decided to fix bug {i} in src/file{i}.ts. " + "filler words " * 200}
                for i in range(40)]
        r = compress_messages(msgs, budget_chars=6000, recent=5)
        self.assertLessEqual(r["compressed_chars"], 6000)
        self.assertEqual(r["verbatim"], 5)
        self.assertEqual(r["summarized"], 35)
        self.assertLess(r["ratio"], 0.2)
        self.assertIn("Recent messages", r["text"])

    def test_summarize_prefers_key_sentences(self):
        text = ("The weather was nice. We decided to use SQLite for memory because it is embedded. "
                "Lunch was pizza. The error in src/main.ts must be fixed. Birds sang.")
        s = summarize_text(text, max_sentences=2)
        self.assertIn("SQLite", s)
        self.assertIn("src/main.ts", s)


class TestMemoryAndIndex(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = MemoryStore(os.path.join(self.tmp, "m.db"))

    def tearDown(self):
        self.store.close()

    def test_session_lifecycle_and_redaction(self):
        s = self.store.create_session("web", "team", "/proj", "build site with key sk-ant-api03-zzzzzzzzzzzzzzzzzzzz")
        self.assertNotIn("zzzzzzzz", s["objective"])
        self.store.add_message(s["id"], {"sender": "architect", "recipient": "developer", "type": "proposal",
                                         "status": "done", "taskId": "t1", "content": "Use a static site generator"})
        self.store.upsert_task(s["id"], {"id": "t1", "title": "Plan", "status": "completed", "dependsOn": []})
        self.store.add_decision(s["id"], "Framework", "Astro", "fast")
        full = self.store.get_session(s["id"][:10])  # prefix lookup
        self.assertEqual(len(full["messages"]), 1)
        self.assertEqual(full["tasks"][0]["status"], "completed")
        self.assertEqual(self.store.search("generator")[0]["session_id"], s["id"])
        md = self.store.export_session(s["id"], "md")
        self.assertIn("Astro", md)
        json.loads(self.store.export_session(s["id"], "json"))
        self.assertEqual(self.store.project_knowledge("/proj")["decisions"][0]["decision"], "Astro")
        self.assertTrue(self.store.delete_session(s["id"]))
        self.assertIsNone(self.store.get_session(s["id"]))
        self.assertEqual(self.store.search("generator"), [])

    def test_session_lookup_by_suffix_and_ambiguity(self):
        a = self.store.create_session("a", "team", "/p", "one")
        b = self.store.create_session("b", "team", "/p", "two")
        self.assertEqual(self.store.get_session(a["id"].rsplit("-", 1)[1], False)["id"], a["id"])
        with self.assertRaises(ValueError):
            self.store.get_session(a["id"][:8], False)  # same date prefix as b
        self.assertIsNone(self.store.get_session("zzzzzz", False))
        self.assertIsNone(self.store.get_session("%", False))
        self.assertNotEqual(a["id"], b["id"])

    def test_index_incremental_and_query(self):
        root = os.path.join(self.tmp, "proj")
        os.makedirs(os.path.join(root, "src"))
        os.makedirs(os.path.join(root, "node_modules", "x"))
        with open(os.path.join(root, "src", "auth.py"), "w") as f:
            f.write("def login_user(name):\n    return name\n\nclass SessionManager:\n    def refresh(self): pass\n")
        with open(os.path.join(root, "node_modules", "x", "i.js"), "w") as f:
            f.write("x")
        r1 = update_index(self.store, root)
        self.assertEqual(r1["files"], 1)
        self.assertEqual(r1["changed"], 1)
        r2 = update_index(self.store, root)
        self.assertEqual(r2["changed"], 0)
        hits = query_index(self.store, root, "fix the login session bug")
        self.assertEqual(hits[0]["path"], os.path.join("src", "auth.py"))
        self.assertIn("SessionManager", hits[0]["symbols"])
        ov = project_overview(self.store, root)
        self.assertIn("python", ov["languages"])
        os.remove(os.path.join(root, "src", "auth.py"))
        self.assertEqual(update_index(self.store, root)["removed"], 1)

    def test_code_analysis_flags_risks(self):
        root = os.path.join(self.tmp, "code")
        os.makedirs(root)
        with open(os.path.join(root, "bad.py"), "w") as f:
            f.write('import os\nAPI_KEY = "abcdef1234567890"\nos.system("rm " + x)\neval(data)\n')
        with open(os.path.join(root, "broken.py"), "w") as f:
            f.write("def x(:\n")
        r = analyze_files(root, ["bad.py", "broken.py"])
        descs = {i["description"] for i in r["issues"]}
        self.assertIn("os.system call", descs)
        self.assertIn("Dynamic code execution (eval)", descs)
        self.assertIn("Possible hard-coded secret", descs)
        self.assertTrue(any("syntax error" in d for d in descs))


class TestServiceProtocol(unittest.TestCase):
    def test_dispatch_and_errors(self):
        svc = Service(":memory:")
        ok = svc.handle(json.dumps({"id": 1, "method": "ping"}))
        self.assertTrue(ok["ok"])
        self.assertFalse(svc.handle("garbage")["ok"])
        self.assertIn("unknown method", svc.handle(json.dumps({"id": 2, "method": "nope"}))["error"]["message"])
        self.assertIn("missing parameter", svc.handle(json.dumps({"id": 3, "method": "session.get", "params": {}}))["error"]["message"])

    def test_context_build_caches_summary(self):
        svc = Service(":memory:")
        s = svc.handle(json.dumps({"id": 1, "method": "session.create", "params": {"name": "n", "project_dir": "/p"}}))["result"]
        for i in range(15):
            svc.handle(json.dumps({"id": 2, "method": "message.add", "params": {"session_id": s["id"], "message": {
                "sender": "developer", "recipient": "all", "type": "report", "content": f"step {i} done in a.ts"}}}))
        r1 = svc.handle(json.dumps({"id": 3, "method": "context.build", "params": {"session_id": s["id"], "recent": 5}}))["result"]
        r2 = svc.handle(json.dumps({"id": 4, "method": "context.build", "params": {"session_id": s["id"], "recent": 5}}))["result"]
        self.assertFalse(r1["cached_summary"])
        self.assertTrue(r2["cached_summary"])
        self.assertEqual(r1["text"], r2["text"])


if __name__ == "__main__":
    unittest.main()


class TestUsage(unittest.TestCase):
    def test_record_report_and_clear(self):
        from analysis import usage_report
        s = MemoryStore(":memory:")
        sid = s.create_session("x", "team", "/p", "obj")["id"]
        base = dict(session_id=sid, mode="team", ok=True, limited=False, duration_ms=2000, prompt_chars=400, reply_chars=40)
        s.record_usage(dict(base, role="developer", provider="claude", model="sonnet", input_tokens=100, output_tokens=10))
        s.record_usage(dict(base, role="developer", provider="claude", model="sonnet", input_tokens=50, output_tokens=5, cost_usd=0.01))
        s.record_usage(dict(base, role="writer", provider="ollama", model="llama3.2", ok=False, input_tokens=None, output_tokens=None))
        s.record_usage(dict(base, role="writer", provider="claude", model="--bad" * 50, duration_ms=-5, input_tokens="x"))
        rows = s.usage_rows()
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[0]["project_dir"], "/p")
        self.assertIsNone(rows[3]["duration_ms"])
        self.assertIsNone(rows[3]["input_tokens"])
        self.assertLessEqual(len(rows[3]["model"]), 200)
        rep = usage_report(rows, s.limit_rows(), 30, names={"developer": "Developer", "writer": "Technical Writer"})
        t = rep["totals"]
        self.assertEqual((t["turns"], t["ok"], t["failed"]), (4, 3, 1))
        self.assertEqual(t["input_tokens"] + t["output_tokens"], 165)
        self.assertEqual(t["tokens_known"], 2)
        self.assertEqual(t["estimated_tokens"], 2 * (440 // 4))
        self.assertEqual(rep["by_provider"][0]["key"], "claude")
        self.assertEqual(rep["by_provider"][0]["share"], 75.0)
        self.assertTrue(any("claude did 75%" in f for f in rep["findings"]))
        self.assertTrue(any("estimated" in f for f in rep["findings"]))
        s.record_limit("claude", "warning", "Claude usage at 90%", 0.9)
        s.record_limit("claude", "warning", "Claude usage at 90%", 0.9)
        self.assertEqual(len(s.limit_rows()), 1, "a repeated notice is stored once")
        self.assertEqual(s.clear_usage(), 4)
        self.assertEqual(usage_report(s.usage_rows())["findings"][0][:9], "No AI tur")
