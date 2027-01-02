"""Offline checks for the graph generator and run scoring."""
from unittest import TestCase

from benchmarks import workflows as wf


class WorkflowTests(TestCase):
    def test_ordering_is_only_difference(self):
        for kind in ("transform", "aggregate", "wait"):
            chain, first, final = wf._fixture(kind, 8, True, 55)
            fan, second, output = wf._fixture(kind, 8, False, 55)
            self.assertEqual((first, final), (second, output))
            self.assertEqual(len(first), 8)
            self.assertEqual(fan["nodes"][-1]["depends_on"], list(second))
            for i in range(1, 8):
                deps = chain["nodes"][i+1]["depends_on"]
                self.assertEqual(deps.pop(), f"job{i-1}")
            self.assertEqual(chain, fan)

    def test_independent_arithmetic_answer(self):
        spec, expected, output = wf._fixture("wait", 2, False, 10)
        self.assertIn("generate_series(1, 1010)", spec["nodes"][1]["config"]["sql"])
        self.assertEqual(expected["job0"], sum(range(1, 1011)))
        self.assertEqual(output, f"{sum(range(1, 1011))}|{sum(range(1, 1024))}")

    def test_overlap_uses_half_open_intervals(self):
        self.assertEqual(wf._peak([]), 0)
        self.assertEqual(wf._peak([(1, 2), (2, 3), (2, 2)]), 1)
        self.assertEqual(wf._peak([(1, 4), (1, 5), (2, 3), (3, 4)]), 3)

    def test_any_bad_worker_fails_even_if_join_is_correct(self):
        spec, expected, final = wf._fixture("transform", 2, True, 15)
        def stamp(t):
            return f"2026-01-01T00:00:0{t}Z"

        nodes = [dict(node_key=k, status="completed", started_at=stamp(i), finished_at=stamp(i+1),
                      output_data=dict(output=value))
                 for i, (k, value) in enumerate(dict(begin="parcel", **expected, join=final).items())]
        sample = dict(nodes=nodes, run=dict(status="completed", output=dict(final_output=final),
                                            created_at=stamp(0), finished_at=stamp(4)))
        good = wf._validate(sample, spec, expected, final)
        self.assertTrue(good["exact"])
        self.assertFalse(good["order_errors"])
        self.assertEqual(good["server_ms"], 4000)
        nodes[2].update(started_at=stamp(1), output_data=dict(output="wrong"))
        bad = wf._validate(sample, spec, expected, final)
        self.assertFalse(bad["exact"])
        self.assertEqual(bad["order_errors"], ["job1"])
        self.assertEqual(bad["peak_scheduled"], 2)

    def test_failure_and_branch_skip_causes_cannot_be_swapped(self):
        class WrongReasons:
            def api(self, method, path, body=None):
                if method == "POST":
                    return {"id": "fixture"}
                return dict(nodes=[dict(node_key=k, status=v) for k, v in
                                   dict(gate="completed", yes="completed", no="skipped", join="completed").items()],
                            run=dict(status="completed", output=dict(final_output="merged",
                                                                    skipped={"no": "upstream_failed"})))

        observed = wf._controls(WrongReasons())
        self.assertFalse(observed["branch_yes"]["ok"])
        self.assertFalse(observed["failure"]["ok"])
