"""Paired write policies, persistence checks and cross-agent context strategies."""
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from random import Random
from statistics import fmean
from threading import Barrier
from time import monotonic, sleep
from uuid import UUID, NAMESPACE_URL, uuid5
import re

from .metrics import percentile


AGENTS = ("codex", "cursor", "claude-code", "gemini-cli")


def _id(name):
    return str(uuid5(NAMESPACE_URL, "nwb/continuity/" + name))


def _messages(ctx, tid):
    return ctx.api("GET", "/api/threads/" + tid)["memories"]


def _wait_visibility(ctx, tid, mid):
    # Bound the wait per request. Missing/failed embeddings invalidate a trial.
    deadline = monotonic() + 120
    polls = 0
    while monotonic() < deadline:
        polls += 1
        for item in _messages(ctx, tid):
            if item["id"] == mid:
                if item["embedding_status"] == "ready":
                    return polls
                if item["embedding_status"] == "failed":
                    raise RuntimeError("Embedding failed during continuity run")
                break
        sleep(0.01)
    raise TimeoutError("Committed memory did not become ready")


def _check_writes(expected, stored):
    """Validate order within each writer, never assume simultaneous writers' order."""
    issues = Counter()
    left = Counter(expected)
    last = {}
    for row in stored:
        key = (row["thread_id"], row["id"], row["source_agent"], row["content"])
        left[key] -= 1
        if row["turn_index"] != last.get(row["thread_id"], -1) + 1:
            issues["sequence_gap_or_duplicate"] += 1
        last[row["thread_id"]] = row["turn_index"]
        if row["embedding_status"] != "ready" or not row["has_vector"]:
            issues["missing_embedding"] += 1
    if left.total() or any(left.values()):
        issues["missing_or_wrong_fields"] = sum((+left).values())
        issues["unexpected_or_duplicate"] = sum((-left).values())
    positions = {row["id"]: row["turn_index"] for row in stored}
    last_position = {}
    for tid, mid, agent, _ in expected:
        if mid in positions:
            if positions[mid] <= last_position.get((tid, agent), -1):
                issues["writer_reordered"] += 1
            last_position[tid, agent] = positions[mid]
    return dict(issues)


def _batch(ctx, label, clients, shared, writes, repeat, policy):
    key = f"load-{ctx.seed}-{label}-{repeat}-{policy}"
    threads = [_id(f"{key}-{i}") for i in range(1 if shared else clients)]
    ctx.drain()
    start_times = []
    barrier = Barrier(clients + 1, action=lambda: start_times.append(monotonic()), timeout=60)

    def writer(worker):
        topic = f"{key}-{worker % len(threads)}"
        tid = threads[worker % len(threads)]
        agent = f"{AGENTS[worker % len(AGENTS)]}-{worker}"
        records = []
        barrier.wait()
        for i in range(writes):
            # Identical payload text for paired alternatives.
            text = (f"Operator {worker}, dispatch {repeat}-{i}. Check the backup bus timetable "
                    f"for station {(worker * 11 + i + ctx.seed) % 71} before opening the gate.")
            req = dict(thread_id=tid, source_agent=agent, content=text, topic=topic)
            t0 = monotonic()
            response = ctx.api("POST", "/api/memories", req)
            ack = monotonic()
            mid, = response["memory_ids"]
            if response["skipped"] or response["thread_id"] != tid:
                raise RuntimeError("Unexpected duplicate or wrong thread in fresh write run")
            polls = _wait_visibility(ctx, tid, mid) if policy == "wait_visible" else 0
            released = monotonic() if polls else ack
            records.append(((tid, mid, agent, text), (ack - t0) * 1000,
                            (released - t0) * 1000, polls, released))
        return records

    with ThreadPoolExecutor(max_workers=clients) as pool:
        futures = [pool.submit(writer, i) for i in range(clients)]
        barrier.wait()
        start, = start_times
        samples = [sample for task in futures for sample in task.result()]
        finish = max(s[4] for s in samples)
        queue = ctx.api("GET", "/api/status")["queue"]
        deadline = monotonic() + 180
        pending_at_first_probe = queue["pending_memories"]
        while queue["pending_memories"] or queue["pending_nodes"]:
            if monotonic() >= deadline:
                raise TimeoutError("Continuity batch did not drain")
            sleep(0.01)
            queue = ctx.api("GET", "/api/status")["queue"]
        drained = monotonic()
    # Query only after timing, and select only the generated UUIDs.
    ids = ",".join(f"'{UUID(t)}'" for t in threads)
    stored = ctx.sql(f"""SELECT id, thread_id, source_agent, content, turn_index,
        embedding_status, (embedding IS NOT NULL) AS has_vector,
        EXTRACT(EPOCH FROM (updated_at-created_at))*1000 AS server_age_ms
        FROM memories WHERE thread_id IN ({ids}) ORDER BY thread_id, turn_index""")
    stored.sort(key=lambda row: (row["thread_id"], row["turn_index"]))
    errors = _check_writes([s[0] for s in samples], stored)
    return dict(scenario=label, strategy=policy, repeat=repeat, clients=clients,
                thread_count=len(threads), n=len(samples), issues=errors,
                ack_ms=[s[1] for s in samples], release_ms=[s[2] for s in samples],
                probes=sum(s[3] for s in samples), pending_at_first_probe=pending_at_first_probe,
                ready_count=sum(r["embedding_status"] == "ready" and r["has_vector"] for r in stored),
                server_age_ms=[float(r["server_age_ms"]) for r in stored],
                seconds=finish-start, drained_s=drained-start)


def _write_row(trials):
    first = trials[0]
    n = sum(t["n"] for t in trials)
    release = [v for t in trials for v in t["release_ms"]]
    ack = [v for t in trials for v in t["ack_ms"]]
    wall = sum(t["seconds"] for t in trials)
    drained = sum(t["drained_s"] for t in trials)
    return dict(family="write", scenario=first["scenario"], strategy=first["strategy"],
                n=n, batches=len(trials), clients=first["clients"], threads=first["thread_count"],
                p50_ms=percentile(release, 50), p95_ms=percentile(release, 95),
                ack_p95_ms=percentile(ack, 95), throughput_s=n/wall, drained_s=drained,
                ready_s=n/drained, drain_ms=1000*(drained-wall)/len(trials),
                poll_requests=sum(t["probes"] for t in trials),
                pending_fraction=sum(t["pending_at_first_probe"] for t in trials)/n,
                ready_fraction=sum(t["ready_count"] for t in trials)/n,
                integrity_errors=sum(sum(t["issues"].values()) for t in trials))


def _retry_probe(ctx, clients):
    """Repeated delivery of one provider record must produce one insert."""
    topic = f"continuity-replay-{ctx.seed}"
    tid = _id(topic)
    barrier = Barrier(clients, timeout=60)

    def deliver(i):
        body = dict(source_agent="dispatch", topic=topic, thread_id=tid,
                    memory_type="note", external_id=topic, content="North terminal closed.")
        barrier.wait()
        if i % 2:
            return ctx.mcp("memory_store_turn", body)
        return ctx.api("POST", "/api/memories", body)

    with ThreadPoolExecutor(max_workers=clients) as pool:
        replies = list(pool.map(deliver, range(clients)))
    stored = _messages(ctx, tid)
    inserted = sum(not reply["skipped"] for reply in replies)
    skip_count = sum(reply["skipped"] for reply in replies)
    ok = (inserted == len(stored) == 1 and stored[0]["external_id"] == topic
          and all(r["thread_id"] == tid and r["memory_ids"] == [stored[0]["id"]] for r in replies))
    return dict(attempts=clients, inserted=inserted, skipped=skip_count, stored=len(stored), ok=ok)


# A small event language makes answer checking deterministic. All adapters get
# the same history and no reader receives the answer key.
DECISIONS = {
    "region": ("sydney", "nairobi", "manila", "quito"),
    "cutover": ("monday", "tuesday", "friday", "sunday"),
    "retention": ("30days", "60days", "90days", "365days"),
    "rollout": ("canary", "shadow", "parallel", "regional"),
    "owner": ("sasha", "vera", "morgan", "dara"),
    "queue": ("tram", "metro", "ferry", "coach"),
}
RECORD = re.compile(r"\bSET ([a-z]+)=([a-z0-9]+)\b")


def _scenario(seed, gap, pattern=0):
    rng = Random(seed)
    keys = list(DECISIONS)
    rng.shuffle(keys)
    # Choose the answer key independently of the SET parser and server state.
    choices = {k: rng.sample(DECISIONS[k], 2) for k in keys}
    truth = {k: v[int(i in (0, 3))] for i, (k, v) in enumerate(choices.items())}
    initial = [(k, choices[k][0]) for k in keys]
    changes = [(k, choices[k][1]) for k in (keys[0], keys[3])]
    # Move amendments relative to the recent-message boundary. A short
    # final context may see both, only one or neither of the amendments.
    noise = [None] * (gap + 2)
    if pattern == 0:
        turns = initial + noise[:-2] + [changes[0], None, changes[1], None]
    elif pattern == 1:
        turns = initial + [changes[0]] + noise + [changes[1]]
    else:
        turns = initial + changes + noise
    return turns, truth


def _set_line(key, value):
    return f"SET {key}={value}"


def _history(ctx, scenario, repeat, gap):
    turns, truth = _scenario(ctx.seed + repeat, gap, repeat % 3)
    topic = f"handoff-{ctx.seed}-{repeat}-{scenario}"
    tid = _id(topic)
    recorded, state = [], {}
    for i, event in enumerate(turns):
        agent = AGENTS[i % len(AGENTS)]
        body = dict(source_agent=agent, topic=topic, thread_id=tid)
        if event:
            key, value = event
            state[key] = value
            msg = f"{_set_line(key, value)}. Approved at the regional planning review, item {i}."
            # Replay a well-maintained writer, a writer that stopped updating,
            # or one that mistakenly sends deltas to the replacement API.
            if i < len(DECISIONS) or scenario != "stale":
                snapshot = {key: value} if scenario == "delta" else state
                body["handoff"] = dict(key_decisions=[_set_line(k, v) for k, v in snapshot.items()])
        else:
            msg = f"Inspection {i}. We reviewed signage in Zürich and updates to the platform map."
        body["content"] = msg
        ctx.mcp("memory_store_turn", body)
        recorded.append((agent, msg))
    args = dict(thread_id=tid, recent_turns=4, target_agent="reviewer")
    reads = [("resume", lambda: ctx.mcp("memory_resume", args)),
             ("transcript", lambda: _messages(ctx, tid))]
    if repeat % 2:
        reads.reverse()
    payloads, latency = {}, {}
    for key, fetch in reads:
        start = monotonic()
        payloads[key] = fetch()
        latency[key] = (monotonic() - start) * 1000
    resumed, messages = payloads["resume"], payloads["transcript"]
    evidence = resumed["recent_memories"]
    provenance = (
        resumed["thread"]["id"] == tid
        and resumed["thread"]["last_agent"] == recorded[-1][0]
        and [(m["source_agent"], m["content"]) for m in evidence] == recorded[-4:]
        and [(m["source_agent"], m["content"]) for m in messages] == recorded
    )

    def render(items):
        return [f'{m["source_agent"]}: {m["content"]}' for m in items]

    return dict(truth=truth, recorded=render(messages), recent=render(evidence),
                decisions=resumed["thread"]["key_decisions"],
                brief=resumed["handoff_brief"].splitlines(), provenance=provenance,
                resume_ms=latency["resume"], transcript_ms=latency["transcript"])


def _read(lines):
    """Most recent explicit SET wins. Missing facts stay unanswered."""
    return dict(RECORD.findall("\n".join(lines)))


def _contexts(history):
    transcript = history["recorded"]
    reduced = _read(transcript)
    return {
        "last_four": history["recent"],
        "transcript": transcript,
        "handoff_fields": history["decisions"],
        "handoff_plus_recent": history["decisions"] + history["recent"],
        "markdown_brief": history["brief"],
        "event_reducer": [_set_line(k, v) for k, v in reduced.items()],
    }


def _bounded(lines, budget):
    """Select a contiguous suffix of intact lines. Zero allows unlimited context."""
    size = 0
    selected = []
    for line in reversed(lines):
        cost = len(line.encode("utf-8")) + bool(selected)
        if budget and size + cost > budget:
            break
        size += cost
        selected.append(line)
    return list(reversed(selected)), size


def _score(lines, truth, budget):
    kept, used = _bounded(lines, budget)
    observed = _read(kept)
    hits = sum(observed.get(k) == v for k, v in truth.items())
    stale = sum(k in observed and observed[k] != v for k, v in truth.items())
    return dict(decision_recall=hits/len(truth), stale_fraction=stale/len(truth),
                exact_fraction=int(observed == truth), context_bytes=used,
                omitted=[k for k in truth if k not in observed],
                wrong=[k for k, v in truth.items() if k in observed and observed[k] != v])


def _filter_probe(ctx):
    """Public and private synthetic twins with the same topic and search key."""
    topic = f"continuity-filter-{ctx.seed}"
    marker = "samplecontinuitymarker"
    tids = [_id(topic + str(i)) for i in range(2)]
    for index, tid in enumerate(tids):
        ctx.mcp("memory_store_turn", dict(source_agent="codex", topic=topic, thread_id=tid,
                                         content=f"{marker} dispatch {index}", is_private=bool(index)))
    public = ctx.mcp("memory_resume", dict(topic=topic, target_agent="reviewer"))
    ok = public["thread"]["id"] == tids[0]
    result_sets = []
    for include_private in (False, True):
        result = ctx.mcp("memory_recall", dict(query=marker, topic=topic, mode="keyword",
                                               include_private=include_private))
        result_sets.append({item["memory"]["thread_id"] for item in result["results"]})
    return ok and result_sets == [{tids[0]}, set(tids)]


def _handoff(ctx, gap):
    results, details = defaultdict(list), []
    for repeat in range(ctx.repeats):
        for scenario in ("maintained", "stale", "delta"):
            history = _history(ctx, scenario, repeat, gap)
            scores = []
            for strategy, lines in _contexts(history).items():
                for budget in (192, 1024, 0):
                    score = _score(lines, history["truth"], budget)
                    results[(scenario, strategy, budget)].append(score)
                    scores.append(dict(strategy=strategy, budget_bytes=budget, **score))
            details.append(dict(repeat=repeat, scenario=scenario, turns=len(history["recorded"]),
                                provenance_ok=history["provenance"], resume_ms=history["resume_ms"],
                                transcript_ms=history["transcript_ms"], truth=history["truth"],
                                scores=scores))
    rows = []
    for (scenario, strategy, budget), trials in results.items():
        rows.append(dict(family="handoff", scenario=scenario, strategy=strategy, budget_bytes=budget,
                         n=len(trials)*len(DECISIONS), threads=len(trials),
                         decision_recall=fmean(s["decision_recall"] for s in trials),
                         stale_fraction=fmean(s["stale_fraction"] for s in trials),
                         exact_fraction=fmean(s["exact_fraction"] for s in trials),
                         mean_bytes=fmean(s["context_bytes"] for s in trials)))
    return rows, details


def run(ctx):
    """Use a fresh isolated instance. No existing user records are needed."""
    clients, total, gap = {"smoke": (2, 4, 1), "standard": (4, 12, 6),
                            "deep": (8, 32, 42)}[ctx.scale]
    replay = _retry_probe(ctx, clients)
    results, batches = defaultdict(list), []
    scenarios = [("serial", 1, True), ("shared", clients, True), ("separate", clients, False)]
    rng = Random(ctx.seed)
    for repeat in range(ctx.repeats):
        rng.shuffle(scenarios)
        for label, writers, shared in scenarios:
            order = ["async_ack", "wait_visible"]
            # Counterbalance the paired execution order over repeated batches.
            if (repeat + ctx.seed + len(label)) % 2:
                order.reverse()
            for policy in order:
                batch = _batch(ctx, label, writers, shared, total // writers, repeat, policy)
                results[(label, policy)].append(batch)
                batches.append(batch)
    rows = [_write_row(trials) for trials in results.values()]
    context_rows, histories = _handoff(ctx, gap)
    filter_ok = _filter_probe(ctx)
    ctx.drain()
    checks = {
        "replay": replay["ok"],
        "visibility": filter_ok,
        "provenance": all(item["provenance_ok"] for item in histories),
        "persisted": all(not batch["issues"] for batch in batches),
    }
    return {
        "rows": rows + context_rows,
        "details": dict(checks=checks, replay=replay, batches=batches, histories=histories),
        "notes": [
            "Write policies use the same asynchronous server. wait_visible adds client polling. Compare drained throughput (ready_s) separately from client release latency.",
            "Handoff scores use six scripted SET decisions per thread. A byte budget of 0 means unrestricted. Event reduction reads the entire transcript before packing. No LLM inference is measured.",
            "All continuity checks passed." if all(checks.values()) else "Review failed continuity checks in the raw report.",
        ],
    }
