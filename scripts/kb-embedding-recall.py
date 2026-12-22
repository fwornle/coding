# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["sentence-transformers>=3.0", "torch>=2.3", "numpy"]
# ///
"""
kb-embedding-recall — does a different embedding model find KB knowledge better?

Read-only. Answer key = the KB's own lineage: a digest lists the observations it
was built from (`observationIds`), an insight the digests it synthesises
(`digestIds`). For a sample of digests/insights, the query is the digest's theme
or insight's topic (short, like a prompt) or its full summary; the targets are
its sources. Each model embeds the same corpus (the obs-api export, the text the
live index embeds); we rank the target tier and report

  hit@k     share of queries with at least one source in the top k
  recall@k  share of all sources found in the top k
  MRR       1 / rank of the first source

k=80 matches the live retriever's semantic candidate pool. A miss there can
never be delivered, whatever the later stages do; a hit there is necessary,
not sufficient.

  uv run scripts/kb-embedding-recall.py [--models a,b] [--n 500] [--seed 7]

Embeddings are cached under .data/kb-eval/embedding-recall/cache/<model>/.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import sys
import time
from pathlib import Path

import numpy as np

EXPORT = Path.home() / ".coding/data/coding/kb/observation-export"
OUT = Path(__file__).resolve().parent.parent / ".data/kb-eval/embedding-recall"
KS = (1, 5, 10, 20, 80)
MODELS = {
    # what the live index uses (fastembed's ONNX build of the same weights)
    "minilm": ("sentence-transformers/all-MiniLM-L6-v2", 512, {}),
    "bge-m3": ("BAAI/bge-m3", 1024, {}),
}


def load(name):
    r = json.loads((EXPORT / f"{name}.json").read_text())
    return r if isinstance(r, list) else r[name]


def embed(key, texts, ids, device):
    repo, max_len, _ = MODELS[key]
    cache = OUT / "cache" / key
    cache.mkdir(parents=True, exist_ok=True)
    tag = hashlib.sha1("\0".join(ids).encode() + str(max_len).encode()).hexdigest()[:12]
    f = cache / f"{tag}.npy"
    if f.exists():
        return np.load(f)
    from sentence_transformers import SentenceTransformer
    m = SentenceTransformer(repo, device=device)
    m.max_seq_length = max_len
    t0 = time.time()
    # longest first keeps padding waste low
    order = sorted(range(len(texts)), key=lambda i: -len(texts[i]))
    v = m.encode([texts[i] for i in order], batch_size=16, normalize_embeddings=True,
                 show_progress_bar=True, convert_to_numpy=True)
    out = np.empty_like(v)
    out[order] = v
    print(f"  {key}: {len(texts)} texts in {time.time()-t0:.0f}s", file=sys.stderr)
    np.save(f, out.astype(np.float32))
    return out


def score(qv, cv, targets):
    sims = qv @ cv.T
    res = {f"hit@{k}": 0.0 for k in KS} | {f"recall@{k}": 0.0 for k in KS} | {"mrr": 0.0}
    ranks_first = []
    for i, tg in enumerate(targets):
        order = np.argsort(-sims[i])
        pos = {int(j): r for r, j in enumerate(order[:2000])}
        rk = sorted(pos.get(t, 10**9) for t in tg)
        ranks_first.append(rk[0])
        res["mrr"] += 1 / (rk[0] + 1) if rk[0] < 10**9 else 0
        for k in KS:
            n = sum(1 for r in rk if r < k)
            res[f"hit@{k}"] += n > 0
            res[f"recall@{k}"] += n / len(tg)
    return {k: v / len(targets) for k, v in res.items()}, ranks_first


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", default="minilm,bge-m3")
    ap.add_argument("--n", type=int, default=500)
    ap.add_argument("--seed", type=int, default=7)
    a = ap.parse_args()
    import torch
    device = "mps" if torch.backends.mps.is_available() else ("cuda" if torch.cuda.is_available() else "cpu")

    obs = [x for x in load("observations") if x.get("summary")]
    dig = [x for x in load("digests") if x.get("summary")]
    ins = [x for x in load("insights") if x.get("summary")]
    oi = {x["id"]: i for i, x in enumerate(obs)}
    di = {x["id"]: i for i, x in enumerate(dig)}
    rnd = random.Random(a.seed)
    dq = [x for x in dig if any(k in oi for k in x.get("observationIds") or [])]
    iq = [x for x in ins if any(k in di for k in x.get("digestIds") or [])]
    dq = rnd.sample(dq, min(a.n, len(dq)))
    iq = rnd.sample(iq, min(a.n, len(iq)))
    tasks = {
        "digest-theme -> observations": ([x["theme"] or "" for x in dq], "obs",
                                          [[oi[k] for k in x["observationIds"] if k in oi] for x in dq]),
        "digest-summary -> observations": ([x["summary"] for x in dq], "obs",
                                            [[oi[k] for k in x["observationIds"] if k in oi] for x in dq]),
        "insight-topic -> digests": ([x["topic"] or "" for x in iq], "dig",
                                     [[di[k] for k in x["digestIds"] if k in di] for x in iq]),
        "insight-summary -> digests": ([x["summary"] for x in iq], "dig",
                                       [[di[k] for k in x["digestIds"] if k in di] for x in iq]),
    }
    print(f"corpus: {len(obs)} observations, {len(dig)} digests; queries: {len(dq)} digests, {len(iq)} insights; device {device}",
          file=sys.stderr)

    report = {"at": time.strftime("%Y-%m-%dT%H:%M:%S"), "n": a.n, "seed": a.seed,
              "corpus": {"observations": len(obs), "digests": len(dig)}, "results": {}}
    for key in a.models.split(","):
        cv = {"obs": embed(key, [x["summary"] for x in obs], [x["id"] for x in obs], device),
              "dig": embed(key, [x["summary"] for x in dig], [x["id"] for x in dig], device)}
        from sentence_transformers import SentenceTransformer
        m = SentenceTransformer(MODELS[key][0], device=device)
        m.max_seq_length = MODELS[key][1]
        for task, (qs, tier, tg) in tasks.items():
            qv = m.encode(qs, batch_size=16, normalize_embeddings=True, convert_to_numpy=True)
            s, ranks = score(qv, cv[tier], tg)
            report["results"].setdefault(task, {})[key] = s
            # first-source ranks for paired comparison
            report["results"][task].setdefault("_ranks", {})[key] = ranks

    OUT.mkdir(parents=True, exist_ok=True)
    f = OUT / f"run-{report['at'].replace(':', '')}.json"
    f.write_text(json.dumps(report, indent=1))
    keys = a.models.split(",")
    cols = ["hit@10", "hit@80", "recall@80", "mrr"]
    for task, r in report["results"].items():
        print(f"\n{task}  (sources/query avg {np.mean([len(t) for t in tasks[task][2]]):.1f})")
        print("  " + "model".ljust(10) + "".join(c.rjust(11) for c in cols))
        for k in keys:
            print("  " + k.ljust(10) + "".join(f"{r[k][c]:11.3f}" for c in cols))
        if len(keys) == 2:
            ra, rb = (np.array(r["_ranks"][k]) for k in keys)
            print(f"  first source in top-80: only {keys[0]} {int(((ra<80)&(rb>=80)).sum())}, "
                  f"only {keys[1]} {int(((rb<80)&(ra>=80)).sum())}, both {int(((ra<80)&(rb<80)).sum())}, "
                  f"neither {int(((ra>=80)&(rb>=80)).sum())}")
    print(f"\nwritten {f}")


if __name__ == "__main__":
    main()
