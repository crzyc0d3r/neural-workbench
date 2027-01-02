"""Application process loss after commit. Only the lab owns server lifecycle."""
from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
import random
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid


def batch(seed, cycle, count):
    """Use unique search tokens and idempotency keys, with one attachment per turn."""
    label = f"recovery-{seed}-{cycle}"
    thread = str(uuid.uuid5(uuid.NAMESPACE_URL, label))
    rng = random.Random(label)
    items = []
    for i in range(count):
        token = "dispatch" + "".join(rng.choices("abcdefghijklmnpqrstuvwxyz", k=12))
        goal = f"Use stop {i + 1} on route {cycle + 1}"
        data = b"\x00\xff" + rng.randbytes(2046)
        items.append(dict(
            thread_id=thread, topic=label, memory_type="note", external_id=f"{label}-{i}",
            source_agent=("codex", "cursor", "claude-code")[i % 3],
            content=f"{token} is confirmed. {goal}.",
            handoff=dict(current_goal=goal, key_decisions=[f"Route at revision {i}"],
                         open_next_steps=[f"Confirm stop {i + 1}"], summary=f"Dispatch revision {i}"),
            attachments=[dict(name=f"manifest-{i}.bin", content_base64=base64.b64encode(data).decode())]))
    return items


def _sqlite_child(dbfile):
    # No shared handles with the parent. An acknowledgement is flushed after COMMIT.
    db = sqlite3.connect(dbfile)
    mode = db.execute("PRAGMA journal_mode=WAL").fetchone()[0]
    db.execute("PRAGMA synchronous=FULL")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS notes(
          id TEXT PRIMARY KEY, external_id TEXT UNIQUE, content TEXT, source_agent TEXT,
          filename TEXT, attachment BLOB);
        CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY, handoff TEXT);
        CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(id UNINDEXED, content);
    """)
    print(json.dumps({"mode": mode}), flush=True)
    for line in sys.stdin:
        action, payload = json.loads(line)
        if action == "write":
            with db:
                prev = db.execute("SELECT id FROM notes WHERE external_id=?",
                                  (payload["external_id"],)).fetchone()
                if prev:
                    result = [prev[0], True]
                else:
                    mid = str(uuid.uuid4())
                    f = payload["attachments"][0]
                    db.execute("INSERT INTO notes VALUES(?,?,?,?,?,?)",
                               (mid, payload["external_id"], payload["content"],
                                payload["source_agent"], f["name"], base64.b64decode(f["content_base64"])))
                    db.execute("INSERT INTO words VALUES(?,?)", (mid, payload["content"]))
                    db.execute("INSERT OR REPLACE INTO state VALUES(1,?)", (json.dumps(payload["handoff"]),))
                    result = [mid, False]
        elif action == "inspect":
            handoff = db.execute("SELECT handoff FROM state").fetchone()
            rows = db.execute("SELECT id,content,source_agent,filename,attachment FROM notes ORDER BY rowid")
            messages = [[mid, text, agent, name, hashlib.sha256(data).hexdigest()]
                        for mid, text, agent, name, data in rows]
            result = dict(messages=messages, handoff=json.loads(handoff[0]) if handoff else None,
                          matches=[r[0] for r in db.execute(
                              "SELECT id FROM words WHERE words MATCH ?", (payload,))])
        else:
            raise ValueError(action)
        print(json.dumps(result), flush=True)


class LocalService:
    def __init__(self, directory, persist):
        self.path = str(Path(directory) / "state.db") if persist else ":memory:"
        self.name = "sqlite_wal" if persist else "sqlite_memory"
        self.mode = "wal" if persist else "memory"
        self.start()

    def start(self):
        self.process = subprocess.Popen([sys.executable, "-u", __file__, "--worker", self.path],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        if self.process.stdout.readline().strip() != json.dumps({"mode": self.mode}):
            self.close()
            raise RuntimeError("SQLite worker startup failed or journal mode unavailable")

    def close(self):
        self.process.kill()
        self.process.wait(timeout=10)
        self.process.stdin.close()
        self.process.stdout.close()

    def crash(self):
        self.close()
        self.start()

    def rpc(self, method, value):
        self.process.stdin.write(json.dumps((method, value)) + "\n")
        self.process.stdin.flush()
        return json.loads(self.process.stdout.readline())

    def write(self, payload):
        return self.rpc("write", payload)

    def inspect(self, items):
        return self.rpc("inspect", items[-1]["content"].split()[0])


class Workbench:
    name = "brain"

    def __init__(self, ctx):
        self.ctx = ctx

    def write(self, payload):
        record = self.ctx.api("POST", "/api/memories", payload)
        mid, = record["memory_ids"]
        return mid, record["skipped"]

    def crash(self):
        self.ctx.crash_app()

    def inspect(self, items):
        tid = items[-1]["thread_id"]
        code, _, body = self.ctx.request("GET", f"/api/threads/{tid}")
        if code == 404:
            return dict(messages=[], matches=[], handoff=None)
        if code != 200:
            raise RuntimeError(f"Unexpected HTTP {code} reading recovered thread")
        messages = sorted(json.loads(body)["memories"], key=lambda m: m["turn_index"])
        resume = self.ctx.mcp("memory_resume", {"thread_id": tid, "target_agent": "reviewer"})
        state = {k: resume["thread"].get(k) for k in items[-1]["handoff"]}
        search = self.ctx.api("POST", "/api/search", dict(
            query=items[-1]["content"].split()[0], topic=items[-1]["topic"], mode="keyword", limit=5))
        rows = []
        for m in messages:
            files = self.ctx.api("GET", "/api/memories/" + m["id"] + "/attachments")["attachments"]
            name, digest = None, None
            if len(files) == 1:
                name = files[0]["name"]
                code, _, data = self.ctx.request("GET", "/api/attachments/" + files[0]["id"])
                if code == 200:
                    digest = hashlib.sha256(data).hexdigest()
            rows.append([m["id"], m["content"], m["source_agent"], name, digest])
        return dict(messages=rows, handoff=state, matches=[m["memory"]["id"] for m in search["results"]],
                    ready=sum(m["embedding_status"] == "ready" for m in messages))


def verify(observed, items, ids):
    expected = []
    for mid, item in zip(ids, items, strict=True):
        f = item["attachments"][0]
        raw = base64.b64decode(f["content_base64"])
        expected.append([mid, item["content"], item["source_agent"], f["name"], hashlib.sha256(raw).hexdigest()])
    records = observed["messages"]
    # Order, provenance and exact identities are distinct from replaying equivalent content.
    texts = [r[:3] for r in records]
    files = [[r[0], *r[3:]] for r in records]
    return dict(retained=sum(r[:3] in texts for r in expected),
                files_retained=sum([r[0], *r[3:]] in files for r in expected),
                ordered=[r[:3] for r in expected] == texts,
                handoff_ok=observed["handoff"] == items[-1]["handoff"],
                keyword_ok=observed["matches"] == [ids[-1]],
                exact=records == expected)


def exercise(store, items, cycle, ctx=None):
    ids, latencies = [], []
    for item in items:
        start = time.perf_counter()
        mid, skipped = store.write(item)
        latencies.append((time.perf_counter() - start) * 1000)
        if skipped:
            raise RuntimeError("New request unexpectedly reused an external ID")
        ids.append(mid)
    start = time.perf_counter()
    store.crash()
    restarted = time.perf_counter()
    # No replay or indexing barrier can hide data loss before this point.
    immediate = store.inspect(items)
    checked = time.perf_counter()
    result = verify(immediate, items, ids)
    drained, vectors = None, None
    if ctx is not None:
        ctx.drain()
        drained = (time.perf_counter() - start) * 1000
        tid = uuid.UUID(items[0]["thread_id"])
        vectors = int(ctx.sql(f"""SELECT count(*) AS ready FROM memories WHERE thread_id='{tid}'
                             AND embedding_status='ready' AND embedding IS NOT NULL""")[0]["ready"])
    # Retry all original requests and then an old one again to expose a regressed handoff.
    responses = [store.write(item) for item in items + [items[0]]]
    after = store.inspect(items)
    replay = verify(after, items, ids)
    replay_ok = (all(skipped and observed == expected
                     for (observed, skipped), expected in zip(responses, ids + [ids[0]], strict=True))
                 and replay["exact"] and replay["handoff_ok"] and replay["keyword_ok"])
    row = dict(scenario=f"kill_after_ack_{cycle + 1}", strategy=store.name, acknowledged=len(ids),
               restart_ms=round((restarted - start) * 1000, 3),
               verification_ms=round((checked - restarted) * 1000, 3),
               initial_ready=immediate.get("ready"), ready_after_drain=vectors,
               crash_to_drain_ms=round(drained, 3) if drained is not None else None,
               replay_idempotent=replay_ok, after_replay_count=len(after["messages"]),
               replay_skips=sum(skip for _, skip in responses), **result)
    return row, dict(strategy=store.name, scenario=row["scenario"], ack_ms=latencies,
                     after_replay=replay, replay_requests=len(responses))


def run(ctx):
    size = {"smoke": 3, "standard": 12, "deep": 32}[ctx.scale]
    rows, details = [], []
    for cycle in range(2 if ctx.scale == "deep" else 1):
        items = batch(ctx.seed, cycle, size)
        ctx.drain()
        row, detail = exercise(Workbench(ctx), items, cycle, ctx)
        rows.append(row)
        details.append(detail)
        for persist in (True, False):
            with tempfile.TemporaryDirectory(prefix="brain-kill-") as directory:
                store = LocalService(directory, persist)
                try:
                    row, detail = exercise(store, items, cycle)
                    rows.append(row)
                    details.append(detail)
                finally:
                    store.close()
    return {"rows": rows, "details": details, "notes": [
        "Kill the service process after the final acknowledged write. PostgreSQL, the host and the filesystem remain running.",
        "Retention and keyword visibility are checked before replay. Only Brain is scored for asynchronous vector readiness.",
        "SQLite is a local child process with FTS5 and no embedding worker. Restart costs include different startup and transport work.",
        "The in-memory case is a negative control. A replay can reconstruct messages while losing their original identities.",
    ]}


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "--worker":
        raise SystemExit("Use the isolated benchmark runner")
    _sqlite_child(sys.argv[2])
