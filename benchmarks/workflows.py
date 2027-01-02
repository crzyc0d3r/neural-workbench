"""Real workflow scheduler. Identical computations with and without ordering edges."""
from collections import defaultdict
from datetime import datetime
from random import Random
from statistics import fmean
from time import monotonic, sleep

from .metrics import percentile


def _template(key, text, deps=()):
    return dict(key=key, title=key, node_type="transform_json", depends_on=list(deps),
                config=dict(mode="template", template=text))


def _fixture(kind, width, serial, seed):
    """The only difference within a pair is dependencies between workers."""
    nodes = [_template("begin", "{{prompt}}")]
    results, fields = {}, []
    for i in range(width):
        deps = ["begin"]
        if i and serial:
            deps.append(f"job{i-1}")
        key = f"job{i}"
        n = (seed % 997) + i * 13
        if kind == "transform":
            nodes.append(_template(key, f"{{{{begin.output}}}}-{n}", deps))
            fields.append("{{" + key + ".output}}")
            results[key] = f"parcel-{n}"
        else:
            # Statement intervals are measured inside PostgreSQL. Node timestamps
            # include time waiting for a worker permit in the scheduler.
            n += 150000 if kind == "aggregate" else 1000
            sql = ("SELECT sum(x) AS total, statement_timestamp() AS t0, "
                   f"clock_timestamp() AS t1 FROM generate_series(1, {n}) AS x")
            if kind == "wait":
                sql += " CROSS JOIN pg_sleep(0.025)"
            nodes.append(dict(key=key, title=key, node_type="db_query", depends_on=deps,
                              config=dict(sql=sql, read_only=True, db_kind="brain_postgres")))
            fields.append("{{" + key + ".rows.0.total}}")
            results[key] = n * (n + 1) // 2
    if width:
        nodes.append(_template("join", "|".join(fields), results))
    final = "|".join(map(str, results.values())) if width else "parcel"
    return dict(nodes=nodes, edges=[]), results, final


def _execute(ctx, spec, name):
    wf = ctx.api("POST", "/api/workflows", dict(name=name, graph_spec=spec))
    start = monotonic()
    run = ctx.api("POST", "/api/workflows/" + wf["id"] + "/run", {"prompt": "parcel"})
    polls = 0
    while monotonic() - start < 30:
        detail = ctx.api("GET", "/api/runs/" + run["id"])
        polls += 1
        if detail["run"]["status"] in ("completed", "failed", "cancelled"):
            return detail, (monotonic() - start) * 1000, polls
        sleep(.005)
    raise TimeoutError(f"Workflow did not terminate within 30 seconds: {name}")


def _peak(intervals):
    """Maximum simultaneous intervals, with end excluded."""
    events = [(t, delta) for a, b in intervals if a < b for t, delta in ((a, 1), (b, -1))]
    active = peak = 0
    for _, change in sorted(events):
        active += change
        peak = max(peak, active)
    return peak


def _validate(detail, spec, expected, final):
    run = detail["run"]
    nodes = {n["node_key"]: n for n in detail["nodes"]}
    correct = (run["status"] == "completed" and run["output"].get("final_output") == final
               and len(nodes) == len(detail["nodes"]) == len(spec["nodes"]))
    wrong_order, intervals, queries, results = [], [], [], {}
    parse = datetime.fromisoformat
    for step in spec["nodes"]:
        key = step["key"]
        node = nodes.get(key, {})
        if node.get("status") != "completed":
            correct = False
            continue
        start, finish = parse(node["started_at"]), parse(node["finished_at"])
        if finish < start or any(
            not nodes.get(dep, {}).get("finished_at") or parse(nodes[dep]["finished_at"]) > start
            for dep in step["depends_on"]
        ):
            wrong_order.append(key)
        value = node["output_data"]
        if key not in expected:
            correct &= value.get("output") == ("parcel" if key == "begin" else final)
            continue
        intervals.append((start, finish))
        if step["node_type"] == "db_query":
            if len(value.get("rows", [])) != 1:
                correct = False
                continue
            row, = value["rows"]
            queries.append((parse(row["t0"]), parse(row["t1"])))
            results[key] = row.get("total")
        else:
            results[key] = value.get("output")
    return dict(status=run["status"], exact=correct and results == expected,
                output=run["output"].get("final_output"), expected=final, results=results,
                order_errors=wrong_order, peak_scheduled=_peak(intervals),
                peak_parallel=_peak(queries) if queries else None,
                server_ms=(parse(run["finished_at"])-parse(run["created_at"])).total_seconds()*1000)


def _controls(ctx):
    """Skipped parents caused by a failed node and by an inactive edge differ."""
    bad = _template("bad", "invalid")
    bad["config"]["output_format"] = "json"
    nodes = [bad, _template("alone", "ok"), _template("child", "no", ["bad"]),
             _template("join", "no", ["alone", "child"])]
    cases = [("failure", dict(nodes=nodes, edges=[]), "failed", None,
              {"bad": "failed", "alone": "completed", "child": "skipped", "join": "skipped"},
              {"child": "upstream_failed", "join": "upstream_failed"})]
    for branch, other in [("yes", "no"), ("no", "yes")]:
        router = dict(key="gate", title="gate", node_type="condition_router", depends_on=[],
                      config=dict(left=branch, operator="eq", right="yes"))
        edges = [{"from": "gate", "to": key, "condition_branch": choice}
                 for key, choice in (("yes", "true"), ("no", "false"))]
        nodes = [router, _template("yes", "Y", ["gate"]), _template("no", "N", ["gate"]),
                 _template("join", "merged", ["yes", "no"])]
        cases.append(("branch_" + branch, dict(nodes=nodes, edges=edges), "completed", "merged",
                      {"gate": "completed", branch: "completed", other: "skipped", "join": "completed"},
                      {other: "branch_not_taken"}))
    controls = {}
    for name, spec, status, final, expected, reasons in cases:
        detail, _, _ = _execute(ctx, spec, name)
        run = detail["run"]
        states = {n["node_key"]: n["status"] for n in detail["nodes"]}
        skipped = run["output"].get("skipped", {})
        ok = (run["status"] == status and states == expected and skipped == reasons
              and (final is None or run["output"].get("final_output") == final))
        controls[name] = dict(ok=ok, status=run["status"], states=states, skipped=skipped)
    return controls


def _row(samples):
    first = samples[0]
    query_peaks = [s["peak_parallel"] for s in samples if s["peak_parallel"] is not None]
    return dict(family="workflow", scenario=first["scenario"], strategy=first["strategy"],
                n=len(samples), width=first["width"],
                p50_ms=percentile([s["ms"] for s in samples], 50),
                p95_ms=percentile([s["ms"] for s in samples], 95),
                server_p50_ms=percentile([s["server_ms"] for s in samples], 50),
                peak_scheduled=max(s["peak_scheduled"] for s in samples),
                peak_parallel=max(query_peaks, default=None),
                exact_fraction=fmean(s["exact"] for s in samples),
                order_errors=sum(len(s["order_errors"]) for s in samples))


def run(ctx):
    ctx.drain()
    widths = {"smoke": [3], "standard": [3, 8], "deep": [3, 8, 16]}[ctx.scale]
    matrix = [(kind, width) for kind in ("transform", "aggregate", "wait") for width in widths]
    rng = Random(ctx.seed)
    first = {scenario: rng.randrange(2) for scenario in matrix}
    samples, groups, paired = [], defaultdict(list), []
    for repeat in range(ctx.repeats):
        rng.shuffle(matrix)
        for kind, width in [("one_step", 0), *matrix]:
            scenario = f"{kind}_{width}" if width else kind
            strategies = ["chain", "fan_out"] if width else ["baseline"]
            if width and (repeat + first[kind, width]) % 2:
                strategies.reverse()
            pair = {}
            for strategy in strategies:
                spec, expected, final = _fixture(kind, width, strategy == "chain", ctx.seed + repeat)
                detail, ms, polls = _execute(ctx, spec, scenario + " " + strategy)
                trial = dict(scenario=scenario, strategy=strategy, repeat=repeat, width=width,
                             ms=ms, polls=polls, **_validate(detail, spec, expected, final))
                samples.append(trial)
                groups[scenario, strategy].append(trial)
                pair[strategy] = trial
            if width:
                a, b = pair["chain"], pair["fan_out"]
                valid = all(t["exact"] and not t["order_errors"] for t in (a, b))
                paired.append(dict(scenario=scenario, repeat=repeat, equivalent=valid,
                                   chain_over_fan_out=a["ms"]/b["ms"] if valid else None))
    controls = _controls(ctx)
    checks = {name: outcome["ok"] for name, outcome in controls.items()}
    checks["outputs"] = all(t["exact"] for t in samples)
    checks["dependencies"] = all(not t["order_errors"] for t in samples)
    checks["serial_queries"] = all(t["peak_parallel"] in (None, 1)
                                   for t in samples if t["strategy"] == "chain")
    return {
        "rows": [_row(group) for _, group in sorted(groups.items())],
        "details": dict(checks=checks, samples=samples, pairs=paired, controls=controls),
        "notes": [
            "Same workers and final join. The chain adds ordering edges. Times include submission and polling every 5 ms. One step measures a common floor.",
            "peak_scheduled includes permit waits. peak_parallel counts overlapping PostgreSQL statements. wait injects a fixed 25 ms database delay per query.",
        ],
    }
