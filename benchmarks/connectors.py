"""Replay upstream deliveries, keeping historical evidence separate from current state."""
from __future__ import annotations

import base64
from collections import defaultdict
from contextlib import closing
from dataclasses import dataclass
from email.message import EmailMessage
from email.policy import SMTP
import hashlib
import json
from pathlib import Path
from random import Random
import sqlite3
import tempfile
from time import monotonic
import uuid

from .metrics import percentile


MODELS = ("sqlite_append", "sqlite_global_id", "sqlite_body_hash", "sqlite_first",
          "sqlite_upsert", "sqlite_max_version", "sqlite_history")
PROVIDERS = ("east", "west")


@dataclass(frozen=True)
class Event:
    source: str
    key: str
    version: int
    text: str
    files: tuple[tuple[str, bytes], ...] = ()

    @property
    def identity(self):
        return self.source, self.key


def events(seed, groups):
    """Provider order is preserved even when requests are batched."""
    rng = Random(seed)
    stream = []
    for i in range(groups):
        first, second = (b"\x00\xff" + rng.randbytes(1022) for _ in range(2))
        old = (("manifest.bin", first),)
        new = (("manifest.bin", second),)
        renamed = (("café.bin", second),)

        def add(kind, version, text, files=(), source="east"):
            stream.append(Event(source, f"{kind}-{i}", version, f"Route {i} {text}", files))

        for _ in range(3):
            add("retry", 1, "Board at Pier 4", old)
        add("edit", 1, "Take the bus")
        add("edit", 2, "Take the train")
        for v in (1, 3, 2):
            add("late", v, f"Dispatch at {v} pm")
        add("collision", 1, "Eastbound platform", old)
        for key in ("twinA", "twinB"):
            add(key, 1, "Ticket valid")
        add("backfill", 1, "File arrives later")
        add("backfill", 2, "File arrives later", old)
        add("replace", 1, "Ticket issued", old)
        add("replace", 2, "Ticket issued", new)
        add("rename", 1, "Photo attached", new)
        add("rename", 2, "Photo attached", renamed)
        add("collision", 1, "Westbound platform", new, "west")
    return sorted(stream, key=lambda e: e.source)


def requests(stream, size):
    chunks = []
    for item in stream:
        if not chunks or len(chunks[-1]) == size or item.source != chunks[-1][0].source:
            chunks.append([])
        chunks[-1].append(item)
    return chunks


def payload(item):
    data = dict(id=item.key, version_id=f"{item.key}@{item.version}", version=item.version,
                title=f"{item.source} {item.key}", text=item.text, ignored="unmapped-fixture")
    files = [dict(name=name, content_base64=base64.b64encode(raw).decode()) for name, raw in item.files]
    return dict(data=data, attachments=files)


def attachments(ctx, mid):
    refs = ctx.api("GET", f"/api/memories/{mid}/attachments")["attachments"]
    values = []
    for ref in refs:
        status, _, body = ctx.request("GET", "/api/attachments/" + ref["id"])
        if status != 200:
            raise RuntimeError(f"Cannot read connector attachment, HTTP {status}")
        values.append((ref["name"], body))
    return tuple(sorted(values))


class Custom:
    def __init__(self, ctx, scenario, versioned):
        self.ctx = ctx
        self.versioned = versioned
        self.name = "brain_versioned" if versioned else "brain_custom"
        self.ids, self.names = {}, {}
        for source in PROVIDERS:
            name = f"{scenario}-{self.name}-{source}"
            result = ctx.api("POST", "/api/connectors", dict(
                name=name, connector_type="custom:" + source, topic_slug="lab-deliveries", enabled=True,
                config=dict(content_path="data.text", title_path="data.title",
                            id_path="data.version_id" if versioned else "data.id")))
            self.ids[source] = str(uuid.UUID(result["id"]))
            self.names[source] = name

    def write(self, items):
        cid = self.ids[items[0].source]
        body = [payload(item) for item in items]
        run = self.ctx.api("POST", f"/api/connectors/{cid}/ingest", body[0] if len(body) == 1 else body)
        if (run["connector_id"] != cid or run["status"] != "completed"
                or run["items_processed"] != len(items)
                or run["memories_created"] + run["memories_skipped"] != len(items)):
            raise RuntimeError("Connector returned inconsistent ingestion counters")
        return run["memories_skipped"]

    def inspect(self):
        sources = {cid: source for source, cid in self.ids.items()}
        scope = ",".join(f"'{cid}'" for cid in sources)
        rows = self.ctx.sql(f"""
            SELECT id, content, source_agent, source_connector_id, external_id, metadata
              FROM memories WHERE source_connector_id IN ({scope}) ORDER BY id
        """)
        result = []
        for row in rows:
            cid = row["source_connector_id"]
            source = sources[cid]
            key = row["metadata"].get("record_id", "")
            if "unmapped-fixture" in json.dumps(row):
                raise RuntimeError("Custom mapping persisted an unselected field")
            if (row["source_agent"] != "custom:" + source
                    or row["external_id"] != f"connector:{cid}:{key}"
                    or row["metadata"].get("source_name") != self.names[source]):
                source = "unverified"
            version = 0
            if self.versioned and "@" in key:
                key, suffix = key.rsplit("@", 1)
                version = int(suffix)
            files = attachments(self.ctx, row["id"])
            result.append((row["id"], Event(source, key, version, row["content"], files)))
        return result


class Local:
    """One durable database per policy. Physical row keys encode the conflict rule."""
    def __init__(self, directory, name):
        if name not in MODELS:
            raise ValueError(name)
        self.name = name
        self.db = sqlite3.connect(Path(directory) / f"{name}.db")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("""CREATE TABLE docs(
            token TEXT UNIQUE, source TEXT, record_id TEXT, revision INTEGER, body TEXT, files TEXT)""")

    def close(self):
        self.db.close()

    def write(self, items):
        statement = "INSERT OR IGNORE INTO docs VALUES(?,?,?,?,?,?)"
        if self.name in ("sqlite_upsert", "sqlite_max_version"):
            statement += """ ON CONFLICT(token) DO UPDATE SET
               revision=excluded.revision, body=excluded.body, files=excluded.files
               WHERE excluded.revision """
            statement += "> revision" if self.name == "sqlite_max_version" else "!= revision"
        skipped = 0
        with self.db:
            for event in items:
                record = payload(event)
                data = record["data"]
                token = json.dumps(event.identity)
                if self.name == "sqlite_global_id":
                    token = data["id"]
                elif self.name == "sqlite_body_hash":
                    token = hashlib.sha256(data["text"].encode()).hexdigest()
                elif self.name == "sqlite_history":
                    token = json.dumps((event.source, data["version_id"]))
                elif self.name == "sqlite_append":
                    token = None  # SQLite allows multiple NULL values in a unique index.
                cursor = self.db.execute(statement, (token, event.source, data["id"], data["version"],
                                                     data["text"], json.dumps(record["attachments"])))
                skipped += cursor.rowcount == 0
        return skipped

    def inspect(self):
        rows = self.db.execute("SELECT rowid,source,record_id,revision,body,files FROM docs ORDER BY rowid")
        return [(mid, Event(source, key, version, text,
                            tuple(sorted((f["name"], base64.b64decode(f["content_base64"], validate=True))
                                         for f in json.loads(files)))))
                for mid, source, key, version, text, files in rows]


def score(stream, records, versioned):
    """Source revisions determine gold. Each candidate must derive its view from storage."""
    truth, observed = defaultdict(list), defaultdict(list)
    for item in stream:
        truth[item.identity].append(item)
    for _, item in records:
        observed[item.identity].append(item)
    by_key = {}
    for key, expected in truth.items():
        stored = observed[key]
        latest = max(expected, key=lambda item: item.version)
        current = (max(stored, key=lambda item: item.version) if versioned else stored[-1]) if stored else None
        first = expected[0]
        original = any(r.text == first.text and set(first.files) <= set(r.files) for r in stored)
        by_key["/".join(key)] = dict(
            provenance=bool(stored), original_kept=original,
            latest_text=bool(current and current.text == latest.text),
            latest_exact=bool(current and (current.text, current.files) == (latest.text, latest.files)))
    result = {metric: sum(values[metric] for values in by_key.values()) / len(truth)
              for metric in ("provenance", "original_kept", "latest_text", "latest_exact")}

    def history(items):
        return {(e.identity, e.text, e.files) for e in items}

    def files(items):
        return {(e.identity, name, content) for e in items for name, content in e.files}

    actual = [e for _, e in records]
    versions, originals = history(stream), files(stream)
    result.update(history=len(versions & history(actual)) / len(versions),
                  file_recall=len(originals & files(actual)) / len(originals) if originals else None,
                  identities=len(truth), rows_stored=len(records), files_stored=sum(len(e.files) for e in actual))
    return result, by_key


def exercise(store, stream, scenario, repeats):
    chunks = requests(stream, 1 if scenario == "single" else 200)

    def submit():
        times, skipped = [], 0
        for items in chunks:
            start = monotonic()
            skipped += store.write(items)
            times.append((monotonic() - start) * 1000)
        return times, skipped

    times, skipped = submit()
    before = store.inspect()
    scores, by_key = score(stream, before, store.name in ("brain_versioned", "sqlite_history"))
    replay = [submit() for _ in range(repeats)]
    after = store.inspect()
    # An ordered full replay can converge even when a single old retry rolls state back.
    older = [e for e in stream if e.source == "east" and e.version == 1
             and e.key.split("-", 1)[0] in ("edit", "late", "replace", "rename", "backfill")]
    for chunk in requests(older, 1 if scenario == "single" else 200):
        store.write(chunk)
    after_stale = store.inspect()
    row = dict(strategy=store.name, scenario=scenario, deliveries=len(stream), requests=len(chunks),
               write_ms=sum(times), request_p95_ms=percentile(times, 95), skips=skipped,
               replay_requests=len(chunks) * repeats, replay_skips=sum(n for _, n in replay),
               stale_replay_idempotent=after_stale == after,
               replay_idempotent=before == after, replay_growth=len(after) - len(before), **scores)
    detail = dict(strategy=store.name, scenario=scenario, by_key=by_key, request_ms=times,
                  replay_ms=[t for t, _ in replay], stale_deliveries=len(older),
                  batch_sizes=list(map(len, chunks)))
    return row, detail


def archive(data):
    msg = EmailMessage(policy=SMTP)
    msg["Message-ID"] = "<dispatch-1@example.invalid>"
    msg["From"] = "dispatcher@example.invalid"
    msg["To"] = "operator@example.invalid"
    msg["Subject"] = "Depot schedule"
    msg.set_content("Please read the enclosed manifest.")
    msg.add_attachment(data, maintype="application", subtype="octet-stream", filename="depot.bin")
    msg.set_boundary("lab-mail-boundary")
    return msg.as_string()


def retention(ctx, seed):
    """The saved archive connector accepts inline synthetic EML. No paths or remote services."""
    data = b"\xff\0" + Random(seed).randbytes(126)
    connector = ctx.api("POST", "/api/connectors", dict(
        name="Fixture mail", connector_type="email_mbox", topic_slug="lab-mail", enabled=True,
        config=dict(format="eml", eml=archive(data))))
    cid = str(uuid.UUID(connector["id"]))
    url = "/api/connectors/" + cid
    stages, original = [], None
    for stage, setting in (("default", None), ("enabled", True), ("retry", True), ("disabled", False)):
        if stage in ("enabled", "disabled"):
            ctx.api("PATCH", url, dict(config=dict(retain_attachments=setting,
                    eml=archive(data if setting else data + b"changed"))))
        run = ctx.api("POST", url + "/sync")
        records = ctx.sql(f"""
            SELECT id,content,metadata FROM memories WHERE source_connector_id='{cid}' ORDER BY id
        """)
        if stage == "default" and len(records) == 1:
            original = records[0]["id"]
        files = [f for m in records for f in attachments(ctx, m["id"])]
        text_clean = all("Please read the enclosed manifest." in m["content"]
                         and base64.b64encode(data).decode()[:32] not in json.dumps(m) for m in records)
        expected = [] if stage == "default" else [("depot.bin", data)]
        passed = (run["status"] == "completed" and run["items_processed"] == 1
                  and run["memories_created"] == int(stage == "default")
                  and run["memories_skipped"] == int(stage != "default")
                  and len(records) == 1 and records[0]["id"] == original
                  and files == expected and text_clean)
        stages.append(dict(stage=stage, passed=passed, memories=len(records), files=len(files),
                           skipped=run["memories_skipped"], text_clean=text_clean))
    return dict(passed=all(s["passed"] for s in stages), stages=stages)


def batch_failure(ctx):
    """A late file decoding error can occur after an earlier record committed."""
    store = Custom(ctx, "failures", False)
    path = "/api/connectors/" + store.ids["east"] + "/ingest"
    good = [Event("east", str(i), 1, f"Dispatch {i}", (("note.bin", bytes([0, i])),))
            for i in (1, 2)]
    missing = [payload(e) for e in good]
    del missing[1]["data"]["text"]
    mapping_code = ctx.request("POST", path, missing)[0]
    mapping_rows = store.inspect()
    malformed = [payload(e) for e in good]
    malformed[1]["attachments"][0]["content_base64"] = "!!!!"
    file_code = ctx.request("POST", path, malformed)[0]
    partial = store.inspect()
    skipped = store.write(good)
    restored = store.inspect()
    scores, _ = score(good, restored, False)
    passed = (mapping_code == file_code == 400 and not mapping_rows and len(partial) <= 1
              and skipped == len(partial) and set(partial) <= set(restored)
              and len(restored) == 2 and scores["latest_exact"] == 1)
    return dict(passed=passed, mapping_http=mapping_code, rows_after_mapping_error=len(mapping_rows),
                file_http=file_code, rows_after_file_error=len(partial), corrected_skips=skipped,
                rows_after_retry=len(restored))


def run(ctx):
    stream = events(ctx.seed, {"smoke": 1, "standard": 3, "deep": 7}[ctx.scale])
    checks = retention(ctx, ctx.seed)
    recovery = batch_failure(ctx)
    rows, details = [], []
    for scenario in ("single", "batch"):
        for versioned in ((False, True) if scenario == "single" else (True, False)):
            ctx.drain()
            row, detail = exercise(Custom(ctx, scenario, versioned), stream, scenario, ctx.repeats)
            row["retention_ok"] = checks["passed"]
            rows.append(row)
            details.append(detail)
        with tempfile.TemporaryDirectory(prefix="brain-ingest-") as directory:
            for name in MODELS:
                with closing(Local(directory, name)) as store:
                    row, detail = exercise(store, stream, scenario, ctx.repeats)
                row["retention_ok"] = None
                rows.append(row)
                details.append(detail)
    ctx.drain()
    return dict(rows=rows, details=dict(retention=checks, batch_failure=recovery, trials=details,
                                        checks=dict(batch_recovery=recovery["passed"])), notes=[
        "First-delivery evidence and latest upstream state answer different questions. A stable ID does not request an update.",
        "Versioned IDs preserve edits using client-supplied revisions and a client-side projection over persisted records.",
        "Custom pushes carry explicit attachments. The independent retention probe syncs a synthetic email archive.",
        "Replay equality compares final IDs, text, origins and file bytes. Skip counts can coexist with attachment additions.",
        "Local SQLite writes omit HTTP, graph and embedding work. Absolute service timings have different scopes.",
    ])
