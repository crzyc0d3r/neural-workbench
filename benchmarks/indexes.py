"""Physical cosine index experiments against a sequential PostgreSQL oracle."""
from collections import defaultdict
import json
from math import ceil, isfinite
from random import Random
from statistics import fmean

from .metrics import percentile


STRATEGIES = (("exact", 0), ("hnsw", 40), ("hnsw", 200), ("diskann", 40), ("diskann", 200))
SELECTIVITY = (100, 10, 1)
K = 10


def _layout(n, size, seed):
    """Ordinal, base vector, secondary vector, perturbation percent, eligibility rank."""
    if n < 2 or size < n:
        raise ValueError("Need at least two source vectors and room for the full collection")
    rng = Random(seed)
    ranks = list(range(size))
    rng.shuffle(ranks)
    for i in range(size):
        base = i % n
        other = (base + rng.randrange(1, n)) % n
        yield i, base, other, 0 if i < n else rng.randint(10, 50), ranks[i]


def _schedule(probes, repeats, seed):
    rng = Random(seed)
    jobs = [(q, p, method, budget) for q in probes for p in SELECTIVITY
            for method, budget in STRATEGIES]
    # Warm and explain the entire matrix once before timing, including exact scans.
    for repeat in range(-1, repeats):
        rng.shuffle(jobs)
        for job in jobs:
            yield repeat, *job


# The same statement and bindings are used for plan inspection and timed runs.
# Only the compact access paths leave PostgreSQL. EXPLAIN text contains vectors.
_TRIAL = """
CREATE FUNCTION measure(qid int, pct int, method text, budget int, rep int, total int)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
    probe vector(384);
    sql text;
    knob text;
    actual int;
    path jsonb;
    mode text;
    result jsonb;
    started timestamptz;
    elapsed_ms double precision;
    hits double precision[];
BEGIN
    SELECT embedding INTO STRICT probe FROM probes WHERE id = qid;
    IF method <> 'exact' THEN
        knob := CASE method WHEN 'diskann' THEN 'diskann.query_search_list_size'
                            ELSE 'hnsw.ef_search' END;
        PERFORM set_config(knob, budget::text, true);
        -- Custom, unregistered GUC placeholders can accept arbitrary strings.
        -- Require the loaded extension's setting, even on the timed calls.
        SELECT setting::int INTO STRICT actual FROM pg_settings WHERE name = knob;
        IF actual <> budget THEN
            RAISE EXCEPTION 'Expected % = %, got %', knob, budget, actual;
        END IF;
    END IF;
    sql := format('SELECT coalesce(array_agg(ARRAY[id, d]), ARRAY[]::float8[]) FROM (
        SELECT id, embedding <=> $1 AS d FROM %I %s ORDER BY embedding <=> $1 LIMIT 10
        ) neighbors', method,
        CASE WHEN pct = 100 THEN ''
             ELSE 'WHERE eligibility < ' || ceil(total * pct / 100.0)::int END);
    result := jsonb_build_object('query', qid, 'pct', pct, 'method', method,
                                 'budget', coalesce(actual, 0), 'repeat', rep);
    IF rep = -1 THEN
        FOREACH mode IN ARRAY ARRAY['natural','forced'] LOOP
            PERFORM set_config('enable_seqscan',
                CASE WHEN mode = 'natural' OR method = 'exact' THEN 'on' ELSE 'off' END, true);
            EXECUTE 'EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, FORMAT JSON) ' || sql
                INTO path USING probe;
            result := result || jsonb_build_object(mode, jsonb_build_object(
                'nodes', jsonb_path_query_array(path, 'strict $.**."Node Type"', '{}', true),
                'indexes', jsonb_path_query_array(path, 'strict $.**."Index Name"', '{}', true),
                'loops', jsonb_path_query_array(path, 'strict $.**."Actual Loops"', '{}', true)));
        END LOOP;
        RETURN result;
    END IF;
    PERFORM set_config('enable_seqscan', CASE WHEN method = 'exact' THEN 'on' ELSE 'off' END, true);
    started := clock_timestamp();
    EXECUTE sql INTO hits USING probe;
    elapsed_ms := extract(epoch FROM clock_timestamp() - started) * 1000;
    RETURN result || jsonb_build_object('ms', elapsed_ms, 'hits', hits);
END $$;
"""


def _script(layout, jobs):
    # All input to psql below consists of generated integers and strategy names.
    # Corpus text, user-provided identifiers and vector literals never enter SQL.
    values = ",\n".join(str(row) for row in layout)
    schedule = ",\n".join(str((i, *job)) for i, job in enumerate(jobs))
    # Keep the larger graph in memory. The 64 MiB PostgreSQL default can
    # exhaust the DiskANN neighbor cache before a 16,384-row build completes.
    memory = "SET LOCAL maintenance_work_mem = '256MB';" if len(layout) > 10000 else ""
    return f"""
BEGIN;
SET LOCAL client_min_messages = warning;
SET LOCAL jit = off;
{memory}
CREATE SCHEMA ann_lab;
SET LOCAL search_path = ann_lab, public;
CREATE TABLE source_vectors AS
    SELECT (metadata->>'ordinal')::int AS id, embedding FROM public.memories
    WHERE metadata->>'ann_kind' = 'document' AND vector_norm(embedding) > 0;
CREATE TABLE probes AS
    SELECT (metadata->>'ordinal')::int AS id, embedding FROM public.memories
    WHERE metadata->>'ann_kind' = 'probe' AND vector_norm(embedding) > 0;
CREATE TABLE exact (id int, eligibility int, embedding vector(384) NOT NULL);
INSERT INTO exact
    SELECT g.id, g.eligibility,
       CASE WHEN pct = 0 THEN a.embedding
            ELSE l2_normalize(l2_normalize(a.embedding) +
                 l2_normalize(b.embedding) * array_fill((pct / 100.0)::real, ARRAY[384])::vector) END
    FROM (VALUES {values}) AS g(id,base,other,pct,eligibility)
    JOIN source_vectors a ON a.id = g.base JOIN source_vectors b ON b.id = g.other ORDER BY g.id;
CREATE TABLE hnsw AS SELECT * FROM exact ORDER BY id;
CREATE TABLE diskann AS SELECT * FROM exact ORDER BY id;
CREATE TABLE builds(method text, build_ms float8, index_bytes bigint);
DO $$
DECLARE started timestamptz;
BEGIN
    started := clock_timestamp();
    CREATE INDEX ann_hnsw ON hnsw USING hnsw (embedding vector_cosine_ops);
    INSERT INTO builds VALUES ('hnsw', extract(epoch FROM clock_timestamp()-started)*1000,
                               pg_relation_size('ann_hnsw'));
    started := clock_timestamp();
    CREATE INDEX ann_diskann ON diskann USING diskann (embedding vector_cosine_ops)
        WITH (storage_layout='plain');
    INSERT INTO builds VALUES ('diskann', extract(epoch FROM clock_timestamp()-started)*1000,
                               pg_relation_size('ann_diskann'));
END $$;
ANALYZE exact;
ANALYZE hnsw;
ANALYZE diskann;
SELECT jsonb_build_object(
    'sources', (SELECT count(*) FROM source_vectors),
    'probes', (SELECT count(*) FROM probes),
    'rows', (SELECT count(DISTINCT id) FROM exact),
    'heap_bytes', pg_relation_size('exact'),
    'builds', (SELECT json_agg(b) FROM builds b),
    'settings', (SELECT json_object_agg(name, setting) FROM pg_settings
        WHERE name LIKE 'hnsw.%' OR name LIKE 'diskann.%' OR name IN ('work_mem','maintenance_work_mem')));
{_TRIAL}
SELECT measure(qid,pct,method,budget,rep,{len(layout)})
FROM (VALUES {schedule}) AS job(pos,rep,qid,pct,method,budget) ORDER BY pos;
ROLLBACK;
"""


def _score(actual, exact):
    """A boundary tie can fill a boundary slot only, never displace a closer hit."""
    if not exact:
        raise ValueError("Missing exact neighbors")
    k = len(exact)
    cutoff = max(d for _, d in exact)
    strict = {i for i, d in exact if d < cutoff}
    found = {i for i, _ in actual}
    tied = sum(d == cutoff for _, d in actual)
    overlap = (len(strict & found) + min(k-len(strict), tied)) / k
    return dict(overlap=overlap, shortfall=k-len(actual), incomplete=len(actual) < k)


def _validate(plans, trials, layout, probes, repeats):
    size = len(layout)
    for records, rounds in [(plans, [-1]), (trials, range(repeats))]:
        expected = {(q, p, m, b, r) for q in probes for p in SELECTIVITY
                    for m, b in STRATEGIES for r in rounds}
        observed = {(t["query"], t["pct"], t["method"], t["budget"], t["repeat"]) for t in records}
        if observed != expected or len(records) != len(expected):
            raise RuntimeError("Incomplete or duplicate index experiment")
    for plan in plans:
        path = plan["forced"]
        method = plan["method"]
        index = [] if method == "exact" else ["ann_" + method]
        scan = "Seq Scan" if method == "exact" else "Index Scan"
        if (path["indexes"] != index or scan not in path["nodes"] or not path["loops"]
                or min(path["loops"]) <= 0):
            raise RuntimeError(f"Unexpected forced plan for {method}: {path}")
    for trial in trials:
        eligible = ceil(size * trial["pct"] / 100)
        hits = trial["hits"]
        k = min(eligible, K)
        ids = {i for i, _ in hits}
        if (len(hits) > k or len(ids) != len(hits)
                or any(i < 0 or i >= size or layout[i][-1] >= eligible or not isfinite(d)
                       for i, d in hits)):
            raise RuntimeError("Invalid, duplicate or out-of-scope neighbor")
        if trial["method"] == "exact" and len(hits) != k:
            raise RuntimeError("Sequential scan missed eligible rows")


def _benchmark(ctx, size, sources, probes):
    layout = list(_layout(sources, size, ctx.seed))
    jobs = _schedule(probes, ctx.repeats, ctx.seed)
    output = ctx.psql(_script(layout, jobs), timeout=1200)
    info, *records = (json.loads(line) for line in output.splitlines())
    if (info["rows"], info["sources"], info["probes"]) != (size, sources, len(probes)):
        raise RuntimeError("Missing, extra or zero-norm index vectors")
    plans = [t for t in records if t["repeat"] == -1]
    trials = [t for t in records if t["repeat"] >= 0]
    _validate(plans, trials, layout, probes, ctx.repeats)
    exact = {(t["query"], t["pct"], t["repeat"]): t["hits"]
             for t in trials if t["method"] == "exact"}
    groups, natural = defaultdict(list), defaultdict(list)
    for trial in trials:
        truth = exact[trial["query"], trial["pct"], trial["repeat"]]
        trial.update(_score(trial["hits"], truth))
        groups[trial["pct"], trial["method"], trial["budget"]].append(trial)
    for p in plans:
        natural[p["pct"], p["method"], p["budget"]].append(bool(p["natural"]["indexes"]))
    builds = {b["method"]: b for b in info["builds"]}
    rows = []
    for (pct, method, budget), group in sorted(groups.items()):
        build = builds.get(method, {})
        ms = [g["ms"] for g in group]
        eligible = ceil(size * pct / 100)
        rows.append(dict(family="index", scenario=f"rows_{size}_pct_{pct}",
                         strategy=method if not budget else f"{method}_{budget}",
                         size=size, eligible=eligible, k=min(K, eligible), n=len(ms),
                         probes=len(probes), p50_ms=percentile(ms, 50), p95_ms=percentile(ms, 95),
                         overlap=fmean(g["overlap"] for g in group),
                         shortfall=fmean(g["shortfall"] for g in group),
                         incomplete_fraction=fmean(g["incomplete"] for g in group),
                         natural_index_fraction=fmean(natural[pct, method, budget]),
                         build_ms=build.get("build_ms", 0), index_bytes=build.get("index_bytes", 0)))
    return rows, dict(**info, plans=plans, trials=trials)


def run(ctx, dataset):
    docs, queries = dataset
    limit, target = {"smoke": (8, 1024), "standard": (60, 4096), "deep": (120, 16384)}[ctx.scale]
    probes = Random(ctx.seed).sample(range(len(queries)), min(limit, len(queries)))
    if not probes or len(docs) < 2:
        raise ValueError("Indexes need at least two documents and a query")
    inputs = [("document", i, doc["content"]) for i, doc in enumerate(docs)]
    inputs += [("probe", i, queries[i]["text"]) for i in probes]
    ctx.store_many([dict(source_agent="index-benchmark", topic=f"ann-{kind}-{i % 16}",
                         metadata=dict(ann_kind=kind, ordinal=i), content=content)
                    for kind, i, content in inputs])
    ctx.drain()
    ctx.check_embeddings()
    rows, cases = [], []
    for size in sorted({len(docs), max(len(docs), target)}):
        group, info = _benchmark(ctx, size, len(docs), probes)
        rows.extend(group)
        cases.append(info)
    return dict(rows=rows, details=dict(cases=cases, probes=probes), notes=[
        "Forced plans compare physical index access against exact cosine search. Natural planner choices are measured separately.",
        "Overlap credits ties at the exact boundary. Filters keep a seeded subset of vector rows. Larger tables add clustered perturbations to real source embeddings.",
        "In-database latency includes planning and execution. Each index is built once per size and reused across settings.",
    ])
