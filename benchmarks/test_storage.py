"""Offline tests of storage workload generation, oracle and durable baselines."""
import json
from pathlib import Path
import tempfile
import unittest

from benchmarks import storage


class StorageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="storage-test-")
        self.root = Path(directory.name)
        self.addCleanup(directory.cleanup)

    def stores(self):
        yield storage.LinkedFiles(self.root)
        for name in ["sqlite_full", "sqlite_cas", "sqlite_zlib", "sqlite_chunk"]:
            store = storage.SQLite(self.root, name)
            self.addCleanup(store.close)
            yield store

    def test_workloads_reproducible_and_distinct(self):
        for scenario in storage.WORKLOADS:
            samples = storage.history(scenario, "smoke", 23)
            self.assertEqual(samples, storage.history(scenario, "smoke", 23))
            self.assertNotEqual(samples, storage.history(scenario, "smoke", 127))
            self.assertNotIn(storage.TARGET, samples[1])
            self.assertNotEqual(samples[0][storage.TARGET], samples[2][storage.TARGET])
            self.assertEqual(samples[0][storage.TARGET], samples[3][storage.TARGET])
        version, patch, *_ = storage.history("patch", "smoke", 23)
        for name in patch:
            if name.startswith("assets/"):
                self.assertEqual(sum(a != b for a, b in zip(version[name], patch[name])), 1)

    def test_wire_is_lossless_and_drops_only_unchanged_paths(self):
        initial, removed, *_ = storage.history("sparse", "smoke", 123)
        full = json.loads(storage.wire(initial, removed, False))
        delta = json.loads(storage.wire(initial, removed, True))
        contents = {f["path"]: storage.decode(f) for f in full["files"]}
        self.assertEqual(contents, removed)
        self.assertEqual(len(delta["files"]), 1)
        self.assertEqual(delta["deleted_paths"], [storage.TARGET])
        self.assertEqual(storage.wire({}, initial, True), storage.wire({}, dict(reversed(initial.items())), True))

    def test_every_local_store_recovers_every_historical_byte_and_range(self):
        snapshots = storage.history("duplicates", "smoke", 24)
        checks = storage.probes(snapshots, 14, 3)
        self.assertEqual(checks, storage.probes(snapshots, 14, 3))
        self.assertIn((0, storage.TARGET, (4091, 4118)), checks)
        self.assertIn((1, storage.TARGET, None), checks)
        for store in self.stores():
            with self.subTest(strategy=store.name):
                prev = {}
                for snapshot in snapshots:
                    store.write(storage.wire(prev, snapshot, store.incremental))
                    prev = snapshot
                for rev, path, span in checks:
                    data = snapshots[rev].get(path)
                    expected = data[slice(*span)] if span else data
                    self.assertEqual(store.read(rev, path, span), expected)

    def test_accounting_separates_deduplication_and_explicit_compression(self):
        one = b"\0" * storage.BLOCK + b"b" * storage.BLOCK
        two = b"\0" * storage.BLOCK + b"c" * storage.BLOCK
        initial = {"first": one, "duplicate": one}
        revision = {"first": one, "duplicate": two}
        expected = {"sqlite_full": 8, "sqlite_cas": 4, "sqlite_chunk": 3,
                    "sqlite_zlib": 4, "linked_files": 6}
        for store in self.stores():
            with self.subTest(strategy=store.name):
                store.write(storage.wire({}, initial, store.incremental))
                store.write(storage.wire(initial, revision, store.incremental))
                raw, payload, allocated, scope = store.accounting(0)
                self.assertEqual(raw, expected[store.name] * storage.BLOCK)
                if store.name == "sqlite_zlib":
                    self.assertLess(payload, raw)
                else:
                    self.assertEqual(payload, raw)
                self.assertGreater(allocated, 0)
                self.assertTrue(scope)

    def test_failed_sqlite_transaction_does_not_publish_a_partial_revision(self):
        store = storage.SQLite(self.root, "sqlite_cas")
        self.addCleanup(store.close)
        store.write(storage.wire({}, {"a": b"first"}, True))
        invalid = json.loads(storage.wire({}, {"a": b"second", "b": b"\0"}, True))
        invalid["files"][1]["content"] = "!"
        with self.assertRaises(ValueError):
            store.write(json.dumps(invalid))
        self.assertEqual(store.revision, 0)
        self.assertEqual(store.accounting(0)[0], len(b"first"))

    def test_linked_store_rejects_parent_traversal(self):
        store = storage.LinkedFiles(self.root)
        with self.assertRaises(ValueError):
            store.write(storage.wire({}, {"../../escape": b"test"}, True))
        self.assertFalse((self.root / "escape").exists())


if __name__ == "__main__":
    unittest.main()
