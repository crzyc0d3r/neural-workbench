"""Impact analysis against synthetic, independently executable dependency fixtures."""

from __future__ import annotations

import ast
from collections import defaultdict
from dataclasses import dataclass
import hashlib
import math
import random
import re
from time import perf_counter_ns

SCENARIOS = ("direct", "chain", "diamond", "fanout", "alias", "callback",
             "homonym", "sibling", "unused", "deletion")


@dataclass(frozen=True)
class Case:
    scenario: str
    target: str
    symbol: str
    files: frozenset[str]
    tests: frozenset[str]


def generate(language, seed, variants):
    """Render programs and record semantic labels independently of source parsing."""
    py = language == "python"
    suffix = ".py" if py else ".js"
    rng = random.Random(f"{seed}-{language}")
    sources, cases = {}, []

    for scenario in SCENARIOS:
        for _ in range(variants):
            tag = f"_{rng.getrandbits(40):010x}"
            root = "tariff" + tag
            symbol = "price" + tag
            positives, tests = set(), set()

            def function(name, expr, prelude=""):
                if py:
                    line = f"    {prelude}\n" if prelude else ""
                    return f"def {name}():\n{line}    return {expr}\n"
                line = f"  const {prelude};\n" if prelude else ""
                return f"export function {name}() {{\n{line}  return {expr};\n}}\n"

            def consumer(name, deps, *, test=False, affected=True):
                # Each module exposes a function. Positive consumers add one to
                # the sum of their inputs, so a mutation cannot cancel out.
                base = ("test_" if test else "") + name + tag
                path = base + suffix
                lines, terms = [], []
                prelude = ""
                for module, imported in deps:
                    local = imported
                    if scenario == "alias" and module == root:
                        local = "quote" + tag
                    spec = imported + (f" as {local}" if imported != local else "")
                    lines.append(f"from {module} import {spec}" if py else
                                 f'import {{ {spec} }} from "./{module}.js";')
                    if scenario == "callback" and module == root:
                        prelude = f"callback = {local}"
                        local = "callback"
                    terms.append(local + "()")
                body = function(base, " + ".join(terms + ["1"]), prelude)
                sources[path] = "\n".join(lines + [body])
                if affected:
                    positives.add(path)
                    if test:
                        tests.add(path)
                return base, base

            sources[root + suffix] = function(symbol, "275")
            original = root, symbol
            if scenario == "sibling":
                # Different API, same module. A file-level impact query can
                # reasonably return it, but the price mutation must not reach it.
                second = "currency" + tag
                sources[root + suffix] += function(second, "10")
                alt = consumer("currencyView", [(root, second)], affected=False)
                consumer("currencyCheck", [alt], test=True, affected=False)
            if scenario in {"homonym", "unused"}:
                clone = "legacy" + tag
                sources[clone + suffix] = function(symbol, "500")
                alt = consumer("legacyView", [(clone, symbol)], affected=False)
                consumer("legacyCheck", [alt], test=True, affected=False)

            # One executable negative in every case, including a word-for-word
            # distractor in a comment for the harder text retrieval cases.
            decoy, _ = consumer("unrelated", [], test=True, affected=False)
            if scenario in {"homonym", "sibling", "unused", "callback"}:
                sources[decoy + suffix] += ("# " if py else "// ") + symbol + "()\n"

            if scenario == "direct":
                consumer("fare", [original], test=True)
            elif scenario == "fanout":
                for i in range(rng.randint(5, 12)):
                    dep = consumer(f"route{i}", [original])
                    consumer(f"fare{i}", [dep], test=True)
            elif scenario == "diamond":
                arms = [consumer(name, [original]) for name in ("rail", "bus")]
                dep = consumer("journey", arms)
                consumer("fare", [dep], test=True)
            elif scenario != "unused":
                dep = original
                length = rng.randint(4, 9) if scenario == "chain" else 1
                for i in range(length):
                    dep = consumer(f"stage{i}", [dep])
                consumer("fare", [dep], test=True)
            cases.append(Case(scenario, root + suffix, symbol,
                              frozenset(positives), frozenset(tests)))

    # Remove any ordering signal supplied by the generator.
    items = list(sources.items())
    rng.shuffle(items)
    rng.shuffle(cases)
    return dict(items), cases


def dependency_indexes(sources):
    """Build file imports and a stronger direct-call index from source alone."""
    imports, calls = defaultdict(set), defaultdict(set)
    for path, source in sources.items():
        local = {}
        py = path.endswith(".py")
        if py:
            tree = ast.parse(source)
            for node in tree.body:
                if isinstance(node, ast.ImportFrom):
                    for binding in node.names:
                        local[binding.asname or binding.name] = (node.module + ".py", binding.name)
            definitions = {
                fn.name: {n.func.id for n in ast.walk(fn)
                          if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
                for fn in tree.body if isinstance(fn, ast.FunctionDef)
            }
        else:
            for spec, module in re.findall(r'import \{ ([\w ]+) \} from "\./([\w.]+)"', source):
                parts = spec.split(" as ")
                local[parts[-1]] = (module, parts[0])
            definitions = {
                name: set(re.findall(r"\b(\w+)\s*\(", body))
                for name, body in re.findall(r"function (\w+)\(\) \{([^}]*)\}", source)
            }
        for module, _ in local.values():
            imports[module].add(path)
        for fn, names in definitions.items():
            for name in names:
                if name in local:
                    calls[local[name]].add((path, fn))
    return imports, calls


def closure(index, target):
    seen = {target}
    todo = [target]
    while todo:
        for src in index.get(todo.pop(), ()):
            if src not in seen:
                seen.add(src)
                todo.append(src)
    return seen - {target}


def predict(strategy, case, sources, indexes):
    if strategy == "text":
        pattern = re.compile(r"\b" + re.escape(case.symbol) + r"\b")
        files = {p for p, s in sources.items() if p != case.target and pattern.search(s)}
    elif strategy == "imports":
        files = closure(indexes[0], case.target)
    elif strategy == "bindings":
        files = {path for path, _ in closure(indexes[1], (case.target, case.symbol))}
    else:
        raise ValueError(strategy)
    return files, {p for p in files if p.startswith("test_")}, False


def query_brain(ctx, strategy, workspace, case, expected_head, base):
    args = dict(workspace_id=workspace, depth=12, limit=150)
    if strategy == "brain-symbol":
        args.update(mode="impact", symbol_name=case.symbol, file_path=case.target)
    elif strategy == "brain-file":
        args.update(mode="changes", changed_paths=[case.target])
    else:
        args.update(mode="changes", base_id=base)
    result = ctx.mcp("code_graph_query", args)
    if result["snapshot_id"] != expected_head:
        raise RuntimeError("Impact benchmark received a stale snapshot")
    if strategy == "brain-delta" and result["deleted_paths"] != [case.target]:
        raise RuntimeError("Unexpected snapshot deletion set")
    # Missing or ambiguous symbols yield no predictions. Never substitute a
    # broader file search or silently drop the case from the denominator.
    impact = result.get("impact") or {}
    files = {n["path"] for n in result["nodes"] if n["depth"] and n["path"] != case.target}
    tests = {t["path"] for t in impact.get("tests", [])}
    partial = result["truncated"] or impact.get("depth_limited", False)
    return files, tests, bool(partial)


def metrics(observations, key):
    tp = fp = fn = 0
    for item in observations:
        actual, predicted = set(item["gold_" + key]), set(item["predicted_" + key])
        tp += len(actual & predicted)
        fp += len(predicted - actual)
        fn += len(actual - predicted)
    # No positives and no predictions means a correctly empty set. Any false
    # alarm or missed positive scores zero F1 when there are no true positives.
    return {
        key + "_precision": tp / (tp + fp) if tp + fp else float(not fn),
        key + "_recall": tp / (tp + fn) if tp + fn else float(not fp),
        key + "_f1": 2 * tp / (2 * tp + fp + fn) if tp + fp + fn else 1.0,
        key + "_tp": tp, key + "_fp": fp, key + "_fn": fn,
    }


def elapsed(start):
    return (perf_counter_ns() - start) / 1e6


def run(ctx):
    variants = {"smoke": 1, "standard": 3, "deep": 8}[ctx.scale]
    rng = random.Random(ctx.seed)
    body = {"name": "Impact evaluation", "slug": f"impact-eval-{ctx.seed}"}
    response = ctx.api("POST", "/api/projects", body)
    project = response.get("project", response)["id"]
    details, setup = [], {}
    for lang in ("python", "javascript"):
        sources, cases = generate(lang, ctx.seed, variants)
        ws = ctx.api("POST", f"/api/projects/{project}/workspaces",
                     {"name": lang, "machine_name": f"fixture-{lang}"})
        workspace = ws.get("workspace", ws)["id"]
        endpoint = f"/api/workspaces/{workspace}/push"
        start = perf_counter_ns()
        indexes = dependency_indexes(sources)
        local_ms = elapsed(start)
        payload = {"incremental": False,
                   "files": [{"path": p, "content": s} for p, s in sources.items()]}
        start = perf_counter_ns()
        pushed = ctx.api("POST", endpoint, payload)
        setup[lang] = {
            "files": len(sources), "push_ms": elapsed(start),
            "local_index_ms": local_ms, "symbols": pushed["symbols_indexed"],
            "corpus_sha256": hashlib.sha256(
                "".join(p + "\0" + s for p, s in sorted(sources.items())).encode()
            ).hexdigest(),
        }
        if pushed["files_synced"] != len(sources):
            raise RuntimeError("Incomplete code-graph benchmark workspace")
        head = pushed["snapshot"]["id"]
        # Deletion trials run last, each against its own immediately preceding
        # snapshot. Disjoint file names keep subsequent deletion labels valid.
        for case in sorted(cases, key=lambda c: c.scenario == "deletion"):
            base = head
            methods = ["text", "imports", "bindings"]
            if case.scenario == "deletion":
                delta = ctx.api("POST", endpoint, {"incremental": True, "files": [],
                                                   "deleted_paths": [case.target]})
                head = delta["snapshot"]["id"]
                methods.append("brain-delta")
                del sources[case.target]
            else:
                methods.extend(["brain-symbol", "brain-file"])
            samples = {method: [] for method in methods}
            results = {}
            for trial in range(ctx.repeats + 1):
                rng.shuffle(methods)
                for method in methods:
                    start = perf_counter_ns()
                    if method.startswith("brain-"):
                        result = query_brain(ctx, method, workspace, case, head, base)
                    else:
                        result = predict(method, case, sources, indexes)
                    duration = elapsed(start)
                    if trial:
                        samples[method].append(duration)
                    if results.setdefault(method, result) != result:
                        raise RuntimeError(f"Unstable {method} impact set for {case.target}")
            for method in sorted(methods):
                files, tests, partial = results[method]
                details.append(dict(language=lang, scenario=case.scenario, strategy=method,
                                    target=case.target, symbol=case.symbol,
                                    gold_file=sorted(case.files), gold_test=sorted(case.tests),
                                    predicted_file=sorted(files), predicted_test=sorted(tests),
                                    truncated=partial, ms=samples[method]))

    groups = defaultdict(list)
    for item in details:
        groups[item["scenario"], item["language"], item["strategy"]].append(item)
    rows = []
    for (scenario, language, strategy), items in sorted(groups.items()):
        ms = sorted(t for item in items for t in item["ms"])
        rows.append(dict(scenario=scenario, language=language, strategy=strategy,
                         cases=len(items), samples=len(ms), truncated=sum(i["truncated"] for i in items),
                         p50_ms=ms[math.ceil(.5 * len(ms)) - 1], p95_ms=ms[math.ceil(.95 * len(ms)) - 1],
                         **metrics(items, "file"), **metrics(items, "test")))
    return {"rows": rows, "details": details, "setup": setup, "notes": [
        "Generated mutation targets in Python and JavaScript. File sets include affected tests and exclude the changed file.",
        "Brain timings include MCP, SQL and transport. Local baselines operate on memory-resident sources or prebuilt maps. Compare quality separately.",
        "Quality is micro-averaged over targets. Repeats measure latency only. Correctly empty sets score 1, an empty mismatch scores 0.",
        "Deletion uses snapshot comparison. Other rows compare symbol queries and proposed file changes on the same symbol mutation.",
    ]}
