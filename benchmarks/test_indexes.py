"""Offline tests for ANN corpus construction, admissibility and scoring."""
import json
from unittest import TestCase
from unittest.mock import Mock, patch

from benchmarks import indexes as ix


class IndexTests(TestCase):
    def test_originals_are_retained_and_eligibility_is_a_permutation(self):
        full = list(ix._layout(7, 107, 9))
        self.assertEqual(full, list(ix._layout(7, 107, 9)))
        self.assertNotEqual(full, list(ix._layout(7, 107, 8)))
        self.assertEqual(sorted(row[-1] for row in full), list(range(107)))
        for i, base, other, pct, _ in full:
            self.assertEqual(base, i % 7)
            self.assertIn(other, range(7))
            self.assertNotEqual(base, other)
            if i < 7:
                self.assertEqual(pct, 0)
            else:
                self.assertTrue(10 <= pct <= 50)

    def test_complete_shuffle_after_warmup(self):
        runs = list(ix._schedule([0, 9], 3, 11))
        self.assertEqual(runs, list(ix._schedule([0, 9], 3, 11)))
        width = 2 * len(ix.STRATEGIES) * len(ix.SELECTIVITY)
        self.assertEqual([r[0] for r in runs], [rep for rep in range(-1, 3) for _ in range(width)])
        self.assertEqual(len(set(runs)), len(runs))
        self.assertEqual({r[1:] for r in runs[:width]}, {r[1:] for r in runs[width:]})

    def test_boundary_ties_do_not_get_credit_for_missing_strict_neighbors(self):
        gold = [(1, .10), (2, .15), (3, .25), (4, .25)]
        replacement = gold[:2] + [(5, .25), (6, .25)]
        self.assertEqual(ix._score(replacement, gold)["overlap"], 1.)
        excess_ties = replacement[1:] + [(7, .25)]
        self.assertEqual(ix._score(excess_ties, gold)["overlap"], .75)
        self.assertEqual(ix._score(gold[:1], gold),
                         dict(overlap=.25, shortfall=3, incomplete=True))
        self.assertEqual(ix._score([], gold)["overlap"], 0.)

    def test_invalid_scan_or_setting_cannot_be_reported(self):
        layout, plans, trials = self._sample()
        ix._validate(plans, trials, layout, [6], 1)
        scan = next(p for p in plans if p["method"] == "diskann")
        with patch.dict(scan["forced"], indexes=["ann_hnsw"]), self.assertRaises(RuntimeError):
            ix._validate(plans, trials, layout, [6], 1)
        with patch.dict(scan["forced"], loops=[0]), self.assertRaises(RuntimeError):
            ix._validate(plans, trials, layout, [6], 1)
        with patch.dict(scan, budget=100), self.assertRaises(RuntimeError):
            ix._validate(plans, trials, layout, [6], 1)
        with self.assertRaises(RuntimeError):
            ix._validate(plans, trials + trials[:1], layout, [6], 1)

    def test_eligibility_and_exact_reference_cardinality(self):
        layout, plans, trials = self._sample()
        one = next(t for t in trials if t["pct"] == 1 and t["method"] == "exact")
        for hits in ([], [[1, .05]], [[0, .1], [0, .1]]):
            with patch.dict(one, hits=hits), self.assertRaises(RuntimeError):
                ix._validate(plans, trials, layout, [6], 1)

    def _sample(self):
        layout = [(i, i, i, 0, i) for i in range(100)]
        plans, trials = [], []
        for repeat, q, pct, method, budget in ix._schedule([6], 1, 5):
            base = dict(query=q, pct=pct, method=method, budget=budget, repeat=repeat)
            if repeat < 0:
                exact = method == "exact"
                plans.append(dict(**base, forced=dict(nodes=["Seq Scan" if exact else "Index Scan"],
                                                     indexes=[] if exact else ["ann_" + method], loops=[1])))
            else:
                trials.append(dict(**base, hits=[[i, i/10] for i in range(min(pct, 10))]))
        return layout, plans, trials

    def test_large_build_gets_session_local_memory_for_both_indexes(self):
        jobs = [(0, 1, 100, "exact", 0)]
        small = ix._script(list(ix._layout(2, 32, 9)), jobs)
        large = ix._script(list(ix._layout(2, 16384, 9)), jobs)
        knob = "SET LOCAL maintenance_work_mem = '256MB'"
        self.assertNotIn(knob, small)
        for index in ("ann_hnsw", "ann_diskann"):
            self.assertLess(large.index(knob), large.index("CREATE INDEX " + index))

    def test_text_stays_out_of_results_and_sql(self):
        ctx = Mock(scale="smoke", repeats=1, seed=9)
        docs = [dict(content=f"document-secret-{i}") for i in range(3)]
        queries = [dict(text=f"probe-secret-{i}") for i in range(13)]
        with patch.object(ix, "_benchmark", return_value=([], {})):
            report = ix.run(ctx, (docs, queries))
        probes = report["details"]["probes"]
        self.assertEqual(len(probes), 8)
        self.assertNotIn("secret", json.dumps(report))
        stored = ctx.store_many.call_args.args[0]
        self.assertEqual(len(stored), 11)
        for row in stored:
            kind, i = row["metadata"]["ann_kind"], row["metadata"]["ordinal"]
            self.assertEqual(row["content"], f"{kind}-secret-{i}")
        ctx.drain.assert_called_once()
        ctx.check_embeddings.assert_called_once()
        sql = ix._script(list(ix._layout(3, 32, 9)), ix._schedule(probes, 1, 9))
        self.assertNotIn("secret", sql)
        self.assertTrue(sql.strip().endswith("ROLLBACK;"))
