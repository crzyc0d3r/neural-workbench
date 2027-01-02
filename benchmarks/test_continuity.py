"""Offline checks for the continuity scorer and integrity oracle."""
from unittest import TestCase

from benchmarks import continuity as c


class ContinuityTests(TestCase):
    def test_corrected_decisions_survive_reordering_and_noise(self):
        for seed in range(12):
            for pattern in range(3):
                events, oracle = c._scenario(seed, 6, pattern)
                transcript = [c._set_line(*e) if e else "Dispatch note." for e in events]
                self.assertEqual(c._read(transcript), oracle)
                self.assertEqual(len(c._read(transcript[-4:])), 2 - pattern)
                score = c._score(transcript[:6], oracle, 0)
                self.assertEqual(score["decision_recall"], 4 / 6)
                self.assertEqual(score["stale_fraction"], 2 / 6)
                self.assertEqual(score["omitted"], [])
                self.assertEqual(score["exact_fraction"], 0)

    def test_utf8_byte_budget_does_not_split_lines(self):
        self.assertEqual(c._bounded(["a", "ü"], 3), (["ü"], 2))
        self.assertEqual(c._bounded(["a", "ü"], 4), (["a", "ü"], 4))
        self.assertEqual(c._bounded(["a", "ü"], 1), ([], 0))
        self.assertEqual(c._bounded(["a", "ü"], 0), (["a", "ü"], 4))

    def test_evidence_can_correct_an_old_handoff(self):
        lines = ["SET owner=sasha", "SET region=manila", "SET owner=dara"]
        h = dict(recorded=lines, decisions=lines[:2], recent=lines[-1:], brief=lines)
        contexts = c._contexts(h)
        truth = {"owner": "dara", "region": "manila"}
        self.assertEqual(c._read(contexts["event_reducer"]), truth)
        self.assertEqual(c._read(contexts["handoff_plus_recent"]), truth)
        self.assertEqual(c._score(contexts["handoff_fields"], truth, 0)["wrong"], ["owner"])
        truncated = c._score(contexts["transcript"], truth, 15)
        self.assertEqual(truncated["omitted"], ["region"])
        self.assertEqual(truncated["stale_fraction"], 0)

    def test_writer_order_is_partial_but_content_and_source_are_exact(self):
        expected = [("t", "a", "first", "aa"), ("t", "b", "first", "bb"), ("t", "c", "other", "cc")]
        stored = [dict(thread_id=t, id=mid, source_agent=agent, content=msg, turn_index=i,
                       embedding_status="ready", has_vector=True)
                  for i, (t, mid, agent, msg) in enumerate([expected[0], expected[2], expected[1]])]
        self.assertEqual(c._check_writes(expected, stored), {})
        stored[0]["turn_index"] = 3
        stored.sort(key=lambda row: row["turn_index"])
        stored[1].update(source_agent="wrong", has_vector=False)
        issues = c._check_writes(expected, stored)
        self.assertEqual(issues["writer_reordered"], 1)
        self.assertEqual(issues["missing_or_wrong_fields"], 1)
        self.assertEqual(issues["missing_embedding"], 1)
        self.assertGreater(issues["sequence_gap_or_duplicate"], 0)

    def test_throughput_uses_total_time_instead_of_mean_of_rates(self):
        base = dict(scenario="serial", strategy="async_ack", clients=1, thread_count=1, n=2,
                    ack_ms=[10., 20.], release_ms=[10., 20.], probes=0, pending_at_first_probe=1,
                    ready_count=2, issues={})
        row = c._write_row([dict(base, seconds=1, drained_s=2), dict(base, seconds=3, drained_s=6)])
        self.assertEqual(row["throughput_s"], 1)
        self.assertEqual(row["ready_s"], 0.5)
        self.assertEqual(row["drain_ms"], 2000)
        self.assertEqual(row["pending_fraction"], 0.5)
