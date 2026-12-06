"""Compare agent recommendations, tally votes and detect duplicated work.

Pure-Python TF-IDF cosine similarity: no model calls, deterministic, cheap.
"""
from __future__ import annotations

import math
import re
from collections import Counter
from typing import Any

_STOP = set("""a an and are as at be been but by can could do does for from has have i if in into is it its
of on or our should so than that the their them then there these they this to was we were what when which
will with would you your not no yes also use using used just more most very may might must such each other
any all one two about over only both same new like make get""".split())

_WORD = re.compile(r"[a-zA-Z][a-zA-Z0-9_+#.-]{1,}")


def tokens(text: str) -> list[str]:
    return [w.lower().strip(".-") for w in _WORD.findall(text or "") if w.lower() not in _STOP and len(w) > 2]


def _tfidf(docs: list[list[str]]) -> list[dict[str, float]]:
    n = len(docs)
    df: Counter[str] = Counter()
    for d in docs:
        df.update(set(d))
    vecs = []
    for d in docs:
        tf = Counter(d)
        total = sum(tf.values()) or 1
        vecs.append({t: (c / total) * (math.log((1 + n) / (1 + df[t])) + 1) for t, c in tf.items()})
    return vecs


def cosine(a: dict[str, float], b: dict[str, float]) -> float:
    if not a or not b:
        return 0.0
    dot = sum(v * b.get(k, 0.0) for k, v in a.items())
    na = math.sqrt(sum(v * v for v in a.values()))
    nb = math.sqrt(sum(v * v for v in b.values()))
    return dot / (na * nb) if na and nb else 0.0


def similarity_matrix(texts: list[str]) -> list[list[float]]:
    vecs = _tfidf([tokens(t) for t in texts])
    return [[round(cosine(a, b), 4) for b in vecs] for a in vecs]


def compare_proposals(proposals: list[dict[str, str]]) -> dict[str, Any]:
    """proposals: [{agent, text}] -> agreement analysis."""
    agents = [p.get("agent", f"agent{i}") for i, p in enumerate(proposals)]
    texts = [p.get("text", "") for p in proposals]
    if len(texts) < 2:
        return {"agents": agents, "matrix": [[1.0]] * len(texts), "agreement": 1.0, "consensus_terms": [],
                "outliers": [], "pairs": []}
    m = similarity_matrix(texts)
    pairs = []
    for i in range(len(texts)):
        for j in range(i + 1, len(texts)):
            pairs.append({"a": agents[i], "b": agents[j], "similarity": m[i][j]})
    agreement = sum(p["similarity"] for p in pairs) / len(pairs)
    means = {agents[i]: sum(m[i][j] for j in range(len(texts)) if j != i) / (len(texts) - 1)
             for i in range(len(texts))}
    outliers = [a for a, v in means.items() if v < agreement - 0.15]
    sets = [set(tokens(t)) for t in texts]
    common = set.intersection(*sets) if sets else set()
    freq = Counter(t for tl in (tokens(x) for x in texts) for t in tl)
    consensus = sorted(common, key=lambda t: -freq[t])[:15]
    return {"agents": agents, "matrix": m, "agreement": round(agreement, 4), "consensus_terms": consensus,
            "outliers": outliers, "pairs": pairs,
            "level": "high" if agreement >= 0.5 else "moderate" if agreement >= 0.25 else "low"}


def tally_votes(votes: list[dict[str, str]]) -> dict[str, Any]:
    """votes: [{agent, option}] -> {winner, counts, tie}. Options compared case-insensitively."""
    counts: Counter[str] = Counter()
    canonical: dict[str, str] = {}
    for v in votes:
        opt = (v.get("option") or "").strip()
        if not opt:
            continue
        key = opt.lower()
        canonical.setdefault(key, opt)
        counts[key] += 1
    if not counts:
        return {"winner": None, "counts": {}, "tie": False, "total": 0}
    ranked = counts.most_common()
    top = ranked[0][1]
    leaders = [k for k, c in ranked if c == top]
    return {"winner": canonical[leaders[0]] if len(leaders) == 1 else None,
            "counts": {canonical[k]: c for k, c in ranked}, "tie": len(leaders) > 1,
            "leaders": [canonical[k] for k in leaders], "total": sum(counts.values())}


def find_duplicates(items: list[dict[str, str]], threshold: float = 0.6) -> list[dict[str, Any]]:
    """items: [{id, text}] -> pairs whose content overlaps enough to be duplicated work."""
    if len(items) < 2:
        return []
    m = similarity_matrix([i.get("text", "") for i in items])
    out = []
    for i in range(len(items)):
        for j in range(i + 1, len(items)):
            if m[i][j] >= threshold:
                out.append({"a": items[i].get("id"), "b": items[j].get("id"), "similarity": m[i][j]})
    return sorted(out, key=lambda p: -p["similarity"])
