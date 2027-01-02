"""Offline checks of ingestion policy behavior and independent quality judgments."""
from contextlib import closing
from email import message_from_string, policy
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from benchmarks import connectors as c


class ConnectorTests(unittest.TestCase):
    def setUp(self):
        self.stream = c.events(31, 1)

    def exercise(self, name, scenario="batch"):
        with TemporaryDirectory() as directory, closing(c.Local(directory, name)) as store:
            return c.exercise(store, self.stream, scenario, 1)

    def test_batch_boundaries_preserve_order_and_provider(self):
        self.assertEqual(self.stream, c.events(31, 1))
        self.assertNotEqual(self.stream, c.events(47, 1))
        stream = c.events(91, 18)
        chunks = c.requests(stream, 200)
        self.assertEqual([item for batch in chunks for item in batch], stream)
        self.assertTrue(all(1 <= len(batch) <= 200 for batch in chunks))
        self.assertTrue(all(len({e.source for e in batch}) == 1 for batch in chunks))
        self.assertEqual(len({e.identity for e in self.stream}), 10)
        self.assertEqual(len(set(self.stream)), 16)

    def test_ledgers_keep_history_but_only_revision_keys_resist_duplicate_writes(self):
        ledger, _ = self.exercise("sqlite_append")
        versioned, _ = self.exercise("sqlite_history")
        self.assertEqual(ledger["history"], versioned["history"])
        self.assertEqual(ledger["replay_growth"], len(self.stream))
        self.assertFalse(ledger["replay_idempotent"])
        self.assertTrue(versioned["replay_idempotent"])
        self.assertTrue(versioned["stale_replay_idempotent"])
        for metric in ("history", "provenance", "latest_exact", "file_recall", "original_kept"):
            self.assertEqual(versioned[metric], 1, metric)

    def test_same_count_can_mask_different_missing_identities(self):
        ids, i = self.exercise("sqlite_global_id")
        text, t = self.exercise("sqlite_body_hash")
        self.assertEqual(ids["provenance"], text["provenance"])
        self.assertFalse(i["by_key"]["west/collision-0"]["provenance"])
        self.assertTrue(t["by_key"]["west/collision-0"]["provenance"])
        self.assertTrue(i["by_key"]["east/twinB-0"]["provenance"])
        self.assertFalse(t["by_key"]["east/twinB-0"]["provenance"])

    def test_stale_retry_exposes_arrival_order_upsert(self):
        arrival, detail = self.exercise("sqlite_upsert", "single")
        newest, _ = self.exercise("sqlite_max_version")
        self.assertFalse(detail["by_key"]["east/late-0"]["latest_exact"])
        self.assertTrue(arrival["replay_idempotent"])
        self.assertFalse(arrival["stale_replay_idempotent"])
        self.assertTrue(newest["stale_replay_idempotent"])
        self.assertEqual(newest["latest_exact"], 1)
        self.assertLess(newest["original_kept"], 1)

    def test_file_union_preserves_bytes_but_changes_snapshot_meaning(self):
        old, new = [e for e in self.stream if e.key == "replace-0"]
        union = c.Event(old.source, old.key, 0, old.text, old.files + new.files)
        checks, _ = c.score([old, new], [(1, union)], False)
        self.assertEqual(checks["latest_text"], 1)
        self.assertEqual(checks["file_recall"], 1)
        self.assertEqual(checks["original_kept"], 1)
        self.assertEqual(checks["latest_exact"], 0)
        self.assertEqual(checks["history"], 0)

    def test_first_write_policy_is_invariant_to_batching(self):
        for strategy in ("sqlite_first", "sqlite_history"):
            single, _ = self.exercise(strategy, "single")
            batch, _ = self.exercise(strategy, "batch")
            self.assertGreater(single["requests"], batch["requests"])
            for key in ("provenance", "history", "latest_exact", "rows_stored", "skips", "file_recall"):
                self.assertEqual(single[key], batch[key], key)

    def test_mail_probe_preserves_id_across_binary_changes(self):
        first, second = [message_from_string(c.archive(data), policy=policy.default)
                         for data in (b"\x00\xff", b"\x00\xffnext")]
        self.assertEqual(first["Message-ID"], second["Message-ID"])
        self.assertEqual(next(first.iter_attachments()).get_payload(decode=True), b"\x00\xff")
        self.assertEqual(next(second.iter_attachments()).get_payload(decode=True), b"\x00\xffnext")

    def test_partial_commit_probe_rejects_lost_or_duplicated_records(self):
        first = ("one", c.Event("east", "1", 0, "Dispatch 1", (("note.bin", b"\x00\x01"),)))
        second = ("two", c.Event("east", "2", 0, "Dispatch 2", (("note.bin", b"\x00\x02"),)))
        ctx = Mock()
        ctx.request.return_value = (400, {}, b"")
        for committed, final, valid in (
            ([], [first, second], True),
            ([first], [first, second], True),
            ([first], [first, first, second], False),
            ([first], [("new", first[1]), second], False),
            ([first], [second], False),
        ):
            with self.subTest(committed=len(committed), final=[key for key, _ in final]):
                with patch.object(c, "Custom") as custom:
                    store = custom.return_value
                    store.ids = {"east": "fixture"}
                    store.inspect.side_effect = [[], committed, final]
                    store.write.return_value = len(committed)
                    self.assertEqual(c.batch_failure(ctx)["passed"], valid)


if __name__ == "__main__":
    unittest.main()
