"""Local crash trials. No Docker service or shared state needed."""
import base64
import tempfile
import unittest

from benchmarks import durability


class DurabilityTests(unittest.TestCase):
    def setUp(self):
        self.items = durability.batch(19, 0, 3)

    def store(self, persist):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        store = durability.LocalService(directory.name, persist)
        self.addCleanup(store.close)
        return store

    def test_distinct_reproducible_trials(self):
        self.assertEqual(self.items, durability.batch(19, 0, 3))
        other = durability.batch(19, 1, 3)
        self.assertNotEqual(self.items[0]["thread_id"], other[0]["thread_id"])
        self.assertEqual(len({i["external_id"] for i in self.items + other}), 6)
        for item in self.items:
            raw = base64.b64decode(item["attachments"][0]["content_base64"], validate=True)
            self.assertEqual(len(raw), 2048)

    def test_wal_survives_kill_and_rejects_stale_retry(self):
        store = self.store(True)
        original = store.process
        row, detail = durability.exercise(store, self.items, 0)
        self.assertIsNotNone(original.poll())
        self.assertIsNot(original, store.process)
        self.assertEqual(row["retained"], 3)
        self.assertEqual(row["files_retained"], 3)
        self.assertEqual(row["replay_skips"], 4)
        for flag in ("ordered", "keyword_ok", "handoff_ok", "exact", "replay_idempotent"):
            self.assertTrue(row[flag], flag)
        self.assertTrue(detail["after_replay"]["exact"])
        self.assertIsNone(row["ready_after_drain"])

    def test_volatile_loses_identity_even_when_replay_restores_count(self):
        row, detail = durability.exercise(self.store(False), self.items, 0)
        self.assertEqual(row["retained"], 0)
        self.assertEqual(row["files_retained"], 0)
        self.assertEqual(row["replay_skips"], 1)
        self.assertEqual(row["after_replay_count"], 3)
        self.assertTrue(detail["after_replay"]["handoff_ok"])
        self.assertFalse(detail["after_replay"]["exact"])
        for flag in ("ordered", "keyword_ok", "handoff_ok", "exact", "replay_idempotent"):
            self.assertFalse(row[flag], flag)

    def test_oracle_distinguishes_corruption_order_provenance_and_keyword_errors(self):
        store = self.store(True)
        ids = [store.write(item)[0] for item in self.items]
        state = store.inspect(self.items)
        state["messages"].reverse()
        state["messages"][0][-1] = "incorrect"
        state["handoff"] = self.items[0]["handoff"]
        state["matches"] = [ids[0]]
        result = durability.verify(state, self.items, ids)
        self.assertEqual(result["retained"], 3)
        self.assertEqual(result["files_retained"], 2)
        for flag in ("ordered", "keyword_ok", "handoff_ok", "exact"):
            self.assertFalse(result[flag], flag)
        state["messages"][0][2] = "other_agent"
        self.assertEqual(durability.verify(state, self.items, ids)["retained"], 2)


if __name__ == "__main__":
    unittest.main()
