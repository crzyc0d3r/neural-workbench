"""Replay immutable snapshots against Brain, SQLite and directory stores."""
from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import random
import sqlite3
import tempfile
import time
import uuid
import zlib
from contextlib import ExitStack
from pathlib import Path
from urllib.parse import urlencode

# (asset count, revision count, bytes per asset)
SIZES = {"smoke": (4, 4, 8192), "standard": (10, 6, 16384), "deep": (24, 12, 32768)}
WORKLOADS = ("sparse", "rewrite", "duplicates", "compressible", "patch")
BLOCK = 4096
TARGET = "fixtures/café + #1.bin"


def history(scenario, scale, seed):
    """The expected state comes directly from independent, in-memory snapshots."""
    count, revisions, size = SIZES[scale]
    rng = random.Random(f"history/{seed}/{scenario}")

    def payload():
        if scenario == "compressible":
            return (b"\0" + rng.randbytes(31)) * (size // 32)
        return b"\0" + rng.randbytes(size - 1)

    names = [TARGET] + [f"assets/record-{i}.bin" for i in range(1, count)]
    current = {"empty.bin": b"", "notes.txt": "Roadmap — 東京\r\n".encode()}
    for i, path in enumerate(names):
        current[path] = current[TARGET] if scenario == "duplicates" and i % 4 else payload()
    snapshots = [current.copy()]
    for rev in range(1, revisions):
        if scenario == "sparse":
            current[rng.choice(names[1:])] = payload()
        elif scenario == "patch":
            for path in names[1:]:
                buf = bytearray(current[path])
                buf[rng.randrange(1, size)] ^= 0x80
                current[path] = bytes(buf)
        elif scenario == "duplicates":
            new = payload()
            for path in names[1:]:
                current[path] = new
        elif scenario in ("rewrite", "compressible"):
            for path in names[1:]:
                current[path] = payload()
        else:
            raise ValueError(scenario)
        if rev == 1:
            del current[TARGET]
        elif rev == 2:
            current[TARGET] = payload()
        elif rev == 3:
            current[TARGET] = snapshots[0][TARGET]
        snapshots.append(current.copy())
    return snapshots


def wire(previous, current, incremental):
    """Exactly the request body used by each push, including JSON and encoding."""
    files = []
    for path, data in sorted(current.items()):
        if incremental and previous.get(path) == data:
            continue
        binary = b"\0" in data
        files.append({"path": path, "encoding": "base64" if binary else "utf8",
                      "content": base64.b64encode(data).decode() if binary else data.decode()})
    deleted = sorted(previous.keys() - current.keys()) if incremental else []
    return json.dumps({"files": files, "deleted_paths": deleted, "incremental": incremental},
                      separators=(",", ":"), ensure_ascii=False).encode()


def query_int(ctx, query):
    return int(ctx.sql(query)[0]["size"])


def postgres_bytes(ctx):
    # The app shares blob objects across workspaces. Account for both together.
    return query_int(ctx, """
        SELECT (pg_total_relation_size('code_blobs') +
                pg_total_relation_size('workspace_files') +
                pg_total_relation_size('workspace_snapshots')) AS size
    """)


class Brain:
    def __init__(self, ctx, project, incremental):
        self.ctx = ctx
        self.incremental = incremental
        self.name = "brain_incremental" if incremental else "brain_full"
        ws = ctx.api("POST", f"/api/projects/{project}/workspaces",
                     {"name": self.name, "machine_name": "benchmark"})
        self.workspace = str(uuid.UUID(ws.get("workspace", ws)["id"]))
        self.root = f"/api/workspaces/{self.workspace}"
        self.snapshots = []

    def write(self, body):
        status, _, result = self.ctx.request("POST", self.root + "/push", body,
                                             {"Content-Type": "application/json"})
        if status not in (200, 201):
            raise RuntimeError(f"{self.name} push returned HTTP {status}")
        self.snapshots.append(json.loads(result)["snapshot"]["id"])

    def read(self, revision, path, span=None):
        target = self.root + "/blob?" + urlencode({"path": path, "snapshot_id": self.snapshots[revision]})
        headers = {} if span is None else {"Range": f"bytes={span[0]}-{span[1]-1}"}
        status, _, data = self.ctx.request("GET", target, headers=headers)
        if status == 404:
            return None
        if status != (200 if span is None else 206):
            raise RuntimeError(f"{self.name} read returned HTTP {status}")
        return data

    def accounting(self, pg_growth):
        raw = query_int(self.ctx, f"""
            SELECT COALESCE(SUM(b.byte_size), 0) AS size FROM code_blobs b
            WHERE b.hash IN (
                SELECT f->>'blob_hash' FROM workspace_snapshots s
                CROSS JOIN LATERAL jsonb_array_elements(s.manifest) AS f
                WHERE s.workspace_id = '{self.workspace}'
                  AND f->>'is_deleted' IS DISTINCT FROM 'true'
            )
        """)
        return raw, raw, pg_growth, "shared PostgreSQL growth (both API strategies)"


def decode(item):
    return (base64.b64decode(item["content"], validate=True)
            if item["encoding"] == "base64" else item["content"].encode())


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class LinkedFiles:
    """Publish a new directory atomically, linking unchanged files to their predecessor."""
    name = "linked_files"
    incremental = True

    def __init__(self, root):
        self.root = Path(root) / "history"
        self.root.mkdir()
        self.revision = -1

    @staticmethod
    def relative(name):
        path = Path(name)
        if path.is_absolute() or ".." in path.parts:
            raise ValueError("Invalid snapshot path")
        return path

    def write(self, body):
        batch = json.loads(body)
        previous = self.root / str(self.revision)
        pending = self.root / "pending"
        pending.mkdir()
        incoming = {self.relative(item["path"]): item for item in batch["files"]}
        omit = set(incoming) | {self.relative(p) for p in batch["deleted_paths"]}
        for src in previous.rglob("*"):
            rel = src.relative_to(previous)
            if src.is_file() and rel not in omit:
                (pending / rel).parent.mkdir(parents=True, exist_ok=True)
                os.link(src, pending / rel)
        for rel, item in incoming.items():
            dst = pending / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            with dst.open("xb") as stream:
                stream.write(decode(item))
                stream.flush()
                os.fsync(stream.fileno())
        for root, _, _ in os.walk(pending, topdown=False):
            sync_dir(root)
        pending.rename(self.root / str(self.revision + 1))
        sync_dir(self.root)
        self.revision += 1

    def read(self, revision, path, span=None):
        try:
            with (self.root / str(revision) / self.relative(path)).open("rb") as stream:
                if span is None:
                    return stream.read()
                stream.seek(span[0])
                return stream.read(span[1] - span[0])
        except FileNotFoundError:
            return None

    def accounting(self, _pg_growth):
        seen = set()
        payload = 0
        allocated = self.root.stat().st_blocks * 512
        for item in self.root.rglob("*"):
            stat = item.stat()
            key = stat.st_dev, stat.st_ino
            if key not in seen:
                seen.add(key)
                allocated += stat.st_blocks * 512
                if item.is_file():
                    payload += stat.st_size
        return payload, payload, allocated, "one POSIX tree, unique allocated blocks"


class SQLite:
    """Crash-durable local baselines. Each push is one transaction on disk."""
    def __init__(self, root, name):
        self.name = name
        self.incremental = name != "sqlite_full"
        self.compress = name == "sqlite_zlib"
        self.chunk = name == "sqlite_chunk"
        self.revision = -1
        self.path = Path(root) / (name + ".db")
        self.db = sqlite3.connect(self.path)
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("PRAGMA journal_mode=DELETE")
        self.db.execute("CREATE TABLE versions(path TEXT, rev INTEGER, data BLOB, PRIMARY KEY(path,rev))")
        if self.incremental:
            self.db.execute("CREATE TABLE objects(id BLOB PRIMARY KEY, raw INTEGER, data BLOB) WITHOUT ROWID")

    def close(self):
        self.db.close()

    def _store(self, data):
        if not self.incremental:
            return data
        size = BLOCK if self.chunk else max(1, len(data))
        refs = bytearray()
        for i in range(0, len(data), size):
            block = data[i:i + size]
            key = hashlib.sha256(block).digest()
            self.db.execute("INSERT OR IGNORE INTO objects VALUES(?,?,?)",
                            (key, len(block), zlib.compress(block) if self.compress else block))
            refs.extend(key)
        return bytes(refs)

    def write(self, body):
        batch = json.loads(body)
        revision = self.revision + 1
        with self.db:
            for item in batch["files"]:
                data = decode(item)
                self.db.execute("INSERT INTO versions VALUES(?,?,?)",
                                (item["path"], revision, self._store(data)))
            for path in batch["deleted_paths"]:
                self.db.execute("INSERT INTO versions VALUES(?,?,NULL)", (path, revision))
        self.revision = revision

    def read(self, revision, path, span=None):
        if not self.incremental:
            col = "data" if span is None else "substr(data,?,?)"
            args = () if span is None else (span[0] + 1, span[1] - span[0])
            row = self.db.execute(f"SELECT {col} FROM versions WHERE path=? AND rev=?",
                                  (*args, path, revision)).fetchone()
            return None if row is None else row[0]
        row = self.db.execute("""SELECT data FROM versions WHERE path=? AND rev<=?
                                 ORDER BY rev DESC LIMIT 1""", (path, revision)).fetchone()
        if row is None or row[0] is None:
            return None
        refs = row[0]
        if span and self.chunk:
            start, end = span
            base = start // BLOCK
            refs = refs[base * 32:math.ceil(end / BLOCK) * 32]
            span = start - base * BLOCK, end - base * BLOCK
        out = []
        for i in range(0, len(refs), 32):
            key = refs[i:i + 32]
            part = self.db.execute("SELECT data FROM objects WHERE id=?", (key,)).fetchone()[0]
            out.append(zlib.decompress(part) if self.compress else part)
        result = b"".join(out)
        return result if span is None else result[slice(*span)]

    def accounting(self, _pg_growth):
        if self.incremental:
            raw, stored = self.db.execute("SELECT sum(raw),sum(length(data)) FROM objects").fetchone()
        else:
            raw = stored = self.db.execute("SELECT sum(length(data)) FROM versions").fetchone()[0]
        return raw, stored, self.path.stat().st_blocks * 512, "one SQLite file, allocated blocks"


def probes(snapshots, seed, repeats):
    """An exhaustive first pass followed by repeat probes for hot paths."""
    rng = random.Random(seed)
    paths = sorted(set().union(*snapshots))
    checks = []
    for rev, snapshot in enumerate(snapshots):
        for path in paths:
            checks.append((rev, path, None))
            data = snapshot.get(path)
            if data:
                # Exercise a chunk boundary and a short final range.
                for span in ((BLOCK - 5, BLOCK + 22), (max(len(data) - 7, 0), len(data))):
                    if span[1] <= len(data):
                        checks.append((rev, path, span))
    rng.shuffle(checks)
    corpus = checks.copy()
    for _ in range(repeats - 1):
        checks.extend(rng.sample(corpus, min(len(corpus), len(snapshots) * 4)))
    return checks


def percentile(samples, fraction):
    return round(sorted(samples)[math.ceil(len(samples) * fraction) - 1], 5)


def evaluate(ctx, scenario, root):
    snapshots = history(scenario, ctx.scale, ctx.seed)
    checks = probes(snapshots, ctx.seed, ctx.repeats)
    sizes = {hashlib.sha256(data).digest(): len(data) for s in snapshots for data in s.values()}
    logical = sum(len(data) for s in snapshots for data in s.values())
    rng = random.Random(f"order/{ctx.seed}/{scenario}")
    project = ctx.api("POST", "/api/projects", {"name": "File history " + scenario,
                                               "slug": f"blob-{scenario}-{uuid.uuid4().hex[:10]}"})
    project_id = project.get("project", project)["id"]
    with ExitStack() as stack:
        stores = [Brain(ctx, project_id, False), Brain(ctx, project_id, True), LinkedFiles(root)]
        for name in ["sqlite_full", "sqlite_cas", "sqlite_zlib", "sqlite_chunk"]:
            local = SQLite(root, name)
            stack.callback(local.close)
            stores.append(local)
        stats = {s.name: {"write": [], "read": [], "range": [], "absent": [],
                          "errors": [], "upload": 0} for s in stores}
        pg_start = postgres_bytes(ctx)
        first = rng.randrange(2)
        for rev, snapshot in enumerate(snapshots):
            previous = snapshots[rev - 1] if rev else {}
            bodies = {inc: wire(previous, snapshot, inc) for inc in [True, False]}
            # Alternate the first Brain uploader to distribute global CAS cache effects.
            order = stores[:]
            rng.shuffle(order)
            slots = [i for i, s in enumerate(order) if isinstance(s, Brain)]
            if order[slots[0]].incremental != bool((rev + first) % 2):
                order[slots[0]], order[slots[1]] = order[slots[1]], order[slots[0]]
            for store in order:
                body = bodies[store.incremental]
                start = time.perf_counter_ns()
                store.write(body)
                stats[store.name]["write"].append((time.perf_counter_ns() - start) / 1e6)
                stats[store.name]["upload"] += len(body)
        pg_growth = postgres_bytes(ctx) - pg_start
        for rev, path, span in checks:
            expected = snapshots[rev].get(path)
            kind = "absent" if expected is None else "read" if span is None else "range"
            if span:
                expected = expected[slice(*span)]
            order = stores[:]
            rng.shuffle(order)
            for store in order:
                rec = stats[store.name]
                start = time.perf_counter_ns()
                actual = store.read(rev, path, span)
                rec[kind].append((time.perf_counter_ns() - start) / 1e6)
                if actual != expected:
                    rec["errors"].append({"revision": rev, "path": path, "span": span})
        rows = []
        for store in stores:
            rec = stats[store.name]
            raw, payload, allocation, scope = store.accounting(pg_growth)
            row = {"scenario": scenario, "strategy": store.name, "scope": scope,
                   "revisions": len(snapshots), "files_checked": len(rec["read"]),
                   "range_checks": len(rec["range"]), "absence_checks": len(rec["absent"]),
                   "errors": len(rec["errors"]), "correctness": 1 - len(rec["errors"]) / len(checks),
                   "logical_bytes": logical, "unique_bytes": sum(sizes.values()),
                   "stored_payload_bytes": payload, "dedup_ratio": 1 - raw / logical,
                   "allocated_bytes": allocation, "transfer_bytes": rec["upload"]}
            for metric in ("write", "read", "range"):
                for p in (50, 95):
                    row[f"{metric}_p{p}_ms"] = percentile(rec[metric], p / 100)
            rows.append(row)
        return rows, {"first_incremental": bool(first), "samples_ms": stats,
                      "probes": checks, "corpus_id": hashlib.sha256(b"".join(sorted(sizes))).hexdigest()}


def run(ctx):
    rows, details = [], {}
    for scenario in WORKLOADS:
        with tempfile.TemporaryDirectory(prefix="brain-storage-") as root:
            group, details[scenario] = evaluate(ctx, scenario, root)
            rows.extend(group)
    return {"rows": rows, "details": details, "notes": [
        "Every version is read back after all writes, checking bytes, ranges and deleted paths. No cache eviction.",
        "Brain measures HTTP, PostgreSQL and indexing. Local SQLite and filesystem baselines omit graph and network. Compare latency within each service boundary.",
        "Both Brain strategies share objects, alternate first writes and report the same pair-wide PostgreSQL table growth. Local stores report their own allocated blocks.",
        "Transfer counts compact JSON upload bodies. Local stores receive the same serialization. Headers, responses and replication are excluded.",
        "Dedup ratio is the share of logical history avoided before codecs. PostgreSQL transparent compression affects allocation, not the counted payload.",
    ]}
