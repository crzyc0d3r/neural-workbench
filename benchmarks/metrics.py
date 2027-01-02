"""Quality and paired uncertainty. All metric inputs are ranked document IDs."""
import hashlib
import math
import random
from collections import defaultdict
from statistics import mean


def percentile(values, pct):
    """Nearest rank, milliseconds for the latency columns."""
    if not values:
        return None
    return sorted(values)[max(0, math.ceil(pct / 100 * len(values)) - 1)]


def quality(ids, gold, k=10):
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate IDs in a ranking")
    if not gold or any(v <= 0 for v in gold.values()):
        raise ValueError("Need positive relevance judgments")
    def dcg(grades):
        return sum((2**v - 1) / math.log2(i + 2) for i, v in enumerate(grades))
    grades = [gold.get(d, 0) for d in ids[:k]]
    hits = [i for i, g in enumerate(grades, 1) if g]
    return dict(ndcg=dcg(grades) / dcg(sorted(gold.values(), reverse=True)[:k]),
                mrr=1 / hits[0] if hits else 0, recall=len(hits) / len(gold),
                precision=len(hits) / k, hit1=int(1 in hits))


def paired(diffs, seed, draws=2000):
    """Resample clusters as units, never treat timing repeats as independent queries."""
    grouped = defaultdict(list)
    for group, delta in diffs:
        grouped[group].append(delta)
    if not grouped:
        raise ValueError('Empty comparison')
    units = [(sum(values), len(values)) for values in grouped.values()]
    rng = random.Random(seed)

    def estimate(rows):
        return sum(x for x, _ in rows) / sum(n for _, n in rows)

    boot = [estimate(rng.choices(units, k=len(units))) for _ in range(draws)] if len(units) >= 2 else []
    return dict(delta=estimate(units), lo=percentile(boot, 2.5), hi=percentile(boot, 97.5),
                clusters=len(units), wins=sum(x > 1e-10 for _, x in diffs),
                ties=sum(abs(x) <= 1e-10 for _, x in diffs), losses=sum(x < -1e-10 for _, x in diffs))


def rrf(rankings, k=60):
    totals = defaultdict(float)
    for ranking in rankings:
        for rank, doc in enumerate(ranking, 1):
            totals[doc] += 1 / (k + rank)
    return sorted(totals, key=lambda doc: (-totals[doc], hashlib.sha256(doc.encode()).digest()))


def summarize(recordings, names):
    return {n: mean(r[n] for r in recordings) for n in names}
