"""Check benchmark labels and scoring without any server or real repository."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock

from benchmarks import code_graph as cg


# Execute generated fixtures only, never checked-out code from a workspace.
_PY_PROBE = '''
import importlib, json, sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
result = {}
for path, name in json.load(sys.stdin).items():
    try:
        result[path] = getattr(importlib.import_module(path[:-3]), name)()
    except ModuleNotFoundError as error:
        result[path] = error.name + ".py"
print(json.dumps(result))
'''

_JS_PROBE = '''
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
const result = {};
for (const [path, name] of Object.entries(JSON.parse(readFileSync(0, 'utf8')))) {
    try {
        result[path] = (await import('./' + path))[name]();
    } catch (error) {
        if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
        result[path] = basename(error.url);
    }
}
console.log(JSON.stringify(result));
'''


def execute(language, sources, targets):
    """Run functions in a fresh process so imports cannot leak between mutations."""
    with tempfile.TemporaryDirectory() as folder:
        base = Path(folder)
        (base / "package.json").write_text('{"type":"module"}', encoding="utf-8")
        for path, source in sources.items():
            (base / path).write_text(source, encoding="utf-8")
        cmd = ([sys.executable, "-I", "-B", "-c", _PY_PROBE] if language == "python"
               else [shutil.which("node"), "--input-type=module", "-e", _JS_PROBE])
        # Disabled startup hooks make the child independent of local tooling.
        env = {k: v for k, v in os.environ.items() if k not in {"NODE_OPTIONS", "NODE_PATH"}}
        raw = subprocess.check_output(cmd, cwd=folder, text=True, input=json.dumps(targets),
                                      env=env, timeout=30)
        return json.loads(raw)


class GraphFixtures(unittest.TestCase):
    def check_mutations(self, language):
        sources, cases = cg.generate(language, 812, 1)
        targets = {path: Path(path).stem for path in sources}
        for case in cases:
            targets[case.target] = case.symbol
            legacy = case.target.replace("tariff_", "legacy_")
            if legacy in targets:
                targets[legacy] = case.symbol
        baseline = execute(language, sources, targets)
        self.assertTrue(all(isinstance(v, int) for v in baseline.values()))
        for case in cases:
            with self.subTest(language=language, scenario=case.scenario):
                mutation = sources.copy()
                if case.scenario == "deletion":
                    del mutation[case.target]
                else:
                    mutation[case.target] = mutation[case.target].replace("return 275", "return 276")
                outcomes = execute(language, mutation, targets)
                self.assertNotEqual(outcomes[case.target], baseline[case.target])
                affected = {p for p, value in outcomes.items() if value != baseline[p]} - {case.target}
                self.assertEqual(affected, case.files)
                self.assertEqual({p for p in affected if p.startswith("test_")}, case.tests)
                if case.scenario == "deletion":
                    self.assertTrue(all(outcomes[p] == case.target for p in affected))

    def test_python_mutations(self):
        self.check_mutations("python")

    @unittest.skipUnless(shutil.which("node"), "JavaScript label audit requires Node 22")
    def test_javascript_mutations(self):
        self.check_mutations("javascript")

    def test_repeatability_and_size(self):
        sources, cases = cg.generate("python", 55, 3)
        self.assertEqual((sources, cases), cg.generate("python", 55, 3))
        self.assertNotEqual(sources, cg.generate("python", 56, 3)[0])
        self.assertEqual(len(cases), 3 * len(cg.SCENARIOS))
        self.assertEqual(len({c.target for c in cases}), len(cases))

    def test_baselines_use_source_only(self):
        for language in ("python", "javascript"):
            sources, cases = cg.generate(language, 83, 1)
            index = cg.dependency_indexes(sources)
            for case in cases:
                # Expected errors are intentional. Do not give any strategy labels.
                blank = cg.Case(case.scenario, case.target, case.symbol, frozenset(), frozenset())
                with self.subTest(method="bindings", scenario=case.scenario, lang=language):
                    files, tests, _ = cg.predict("bindings", blank, sources, index)
                    self.assertEqual(files, set() if case.scenario == "callback" else case.files)
                    self.assertEqual(tests, set() if case.scenario == "callback" else case.tests)
                with self.subTest(method="imports", scenario=case.scenario, lang=language):
                    files, tests, _ = cg.predict("imports", blank, sources, index)
                    if case.scenario == "sibling":
                        self.assertTrue(files > case.files and tests > case.tests)
                    else:
                        self.assertEqual(files, case.files)
                        self.assertEqual(tests, case.tests)
                if case.scenario == "chain":
                    files, tests, _ = cg.predict("text", blank, sources, index)
                    self.assertEqual(len(files), 1)
                    self.assertFalse(tests)

    def test_scoring(self):
        def scores(expected, predicted):
            return cg.metrics([dict(gold_file=expected, predicted_file=predicted)], "file")
        self.assertEqual(scores([], [])["file_f1"], 1)
        self.assertEqual(scores(["a"], [])["file_f1"], 0)
        self.assertEqual(scores([], ["a"])["file_f1"], 0)
        stats = scores(["a", "b", "c"], ["b", "d"])
        self.assertAlmostEqual(stats["file_precision"], .5)
        self.assertAlmostEqual(stats["file_recall"], 1 / 3)
        self.assertAlmostEqual(stats["file_f1"], .4)
        self.assertEqual(cg.closure({"a": ["b"], "b": ["a"]}, "a"), {"b"})

    def test_mcp_does_not_substitute_local_answers(self):
        case = cg.Case("direct", "entry.js", "start", frozenset(), frozenset())
        ctx = Mock()
        ctx.mcp.return_value = {
            "snapshot_id": "current", "impact": None, "truncated": False,
            "nodes": [{"depth": 0, "path": "entry.js"}, {"depth": 0, "path": "twin.js"}],
        }
        def query(method):
            return cg.query_brain(ctx, method, "ws", case, "current", "parent")

        self.assertEqual(query("brain-symbol"), (set(), set(), False))
        self.assertEqual(ctx.mcp.call_args.args[1]["symbol_name"], "start")
        ctx.mcp.return_value.update(
            nodes=[{"depth": 1, "path": "test_view.js"}],
            impact={"tests": [], "depth_limited": True},
        )
        # The graph can reach a file without actually classifying it as a test.
        self.assertEqual(query("brain-file"), ({"test_view.js"}, set(), True))
        self.assertEqual(ctx.mcp.call_args.args[1]["changed_paths"], ["entry.js"])
        ctx.mcp.return_value.update(deleted_paths=["other.js"])
        with self.assertRaisesRegex(RuntimeError, "deletion"):
            query("brain-delta")
        self.assertEqual(ctx.mcp.call_args.args[1]["base_id"], "parent")
        ctx.mcp.return_value.update(snapshot_id="stale")
        with self.assertRaisesRegex(RuntimeError, "stale"):
            query("brain-symbol")


if __name__ == "__main__":
    unittest.main()
