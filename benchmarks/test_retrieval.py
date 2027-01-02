"""Offline scorer, collection, integrity check and reporting tests."""
import contextlib
import io
import json
import math
import os
from pathlib import Path
import tempfile
import unittest

from . import corpus
from .__main__ import arguments, save
from .lab import Context
from .metrics import paired, percentile, quality, rrf
from .report import build, failed_checks, overall_impact
from .retrieval import BM25, eligible, run


class Scores(unittest.TestCase):
    def test_discount_and_misses(self):
        gold = {'a': 2, 'b': 1}
        self.assertEqual(quality(['a', 'b'], gold)['ndcg'], 1)
        out = quality(['x', 'a', 'b'], gold, 2)
        self.assertAlmostEqual(out['ndcg'], 3 / math.log2(3) / (3 + 1 / math.log2(3)))
        self.assertEqual((out['mrr'], out['precision'], out['recall'], out['hit1']), (.5, .5, .5, 0))
        self.assertFalse(any(quality([], gold).values()))
        with self.assertRaises(ValueError):
            quality(['a', 'a'], gold)
        with self.assertRaises(ValueError):
            quality([], {})

    def test_percentiles_and_cluster_units(self):
        self.assertEqual(percentile(range(100, 0, -1), 95), 95)
        self.assertIsNone(percentile([], 50))
        cases = [('first', 1)] * 16 + [('second', -1), ('second', 0)]
        r = paired(cases, 73)
        self.assertEqual((r['clusters'], r['lo'], r['hi']), (2, -.5, 1))
        self.assertAlmostEqual(r['delta'], 15/18)
        self.assertEqual((r['wins'], r['ties'], r['losses']), (16, 1, 1))
        self.assertEqual(paired(cases, 73), r)
        self.assertIsNone(paired([('a', 0)], 73)['lo'])

    def test_fusion_without_label_priority(self):
        self.assertEqual(rrf([['q','y'], ['z','y']])[0], 'y')
        self.assertEqual(rrf([['a','b'], ['b','a']]), rrf([['b','a'], ['a','b']]))
        self.assertEqual(rrf([['a'], ['b']]), ['b', 'a'])

    def test_only_matched_cases_in_edits(self):
        case = dict(strategy='binding', gold_file=[], predicted_file=[], gold_test=[], predicted_test=[],
                    scenario='callback', truncated=False, ms=[.1])
        out, = overall_impact([case, dict(case, scenario='deletion', predicted_file=['z'])])
        self.assertEqual((out['cases'], out['file_f1']), (1, 1))


class Collections(unittest.TestCase):
    def test_project_labels_and_filters(self):
        for scale in ('standard', 'deep'):
            docs, queries = corpus.workbench(scale, 42)
            self.assertEqual((docs, queries), corpus.workbench(scale, 42))
            self.assertEqual(len(queries), 128)
            self.assertEqual(len({d['id'] for d in docs}), len(docs))
            for q in queries:
                allowed = [d for d in docs if eligible(d, q['filters'])]
                self.assertTrue(q['gold'].keys() <= {d['id'] for d in allowed})
                self.assertGreater(len(allowed), 1)
                self.assertFalse(any(d.get('is_private') for d in allowed))
                if q['family'] in ('quoted', 'identifier'):
                    exact = {d['id'] for d in allowed if q['text'].strip('"').lower() in d['content'].lower()}
                    self.assertEqual(exact, q['gold'].keys())
                if q['family'] == 'graph_alias':
                    self.assertFalse(any(q['text'] in d['content'] for d in allowed))

    def test_bm25_metadata_and_private(self):
        docs, queries = corpus.workbench('smoke', 42)
        q = next(q for q in queries if q['family'] == 'graph_alias')
        keys = {d['id'] for d in docs}
        for enriched in (True, False):
            bm = BM25(docs, enriched)
            with contextlib.closing(bm.db):
                self.assertEqual(bm.rank(q['text'], keys), list(q['gold']) if enriched else [])
                self.assertEqual(bm.rank('!"*', keys), [])
                self.assertEqual(bm.rank(q['text'], set()), [])

    def test_validate_user_judgments(self):
        doc = corpus.document('a', 'text')
        for gold in ({}, {'b': 2}, {'a': True}, {'a': 6}, {'a': 1.25}):
            with self.assertRaises(ValueError):
                run(None, ([doc], [corpus.query(1, 'test', gold, 'x', 'group')]))

    def test_archive_verification(self):
        with tempfile.TemporaryDirectory() as out:
            path = Path(out) / 'wrong'
            path.write_bytes(b'fake')
            with self.assertRaisesRegex(ValueError, 'checksum'):
                corpus.cranfield(path, 'standard', 42)

    @unittest.skipUnless(os.environ.get('CRANFIELD_ARCHIVE'), 'Optional Cranfield collection')
    def test_ordinal_ids(self):
        docs, queries = corpus.cranfield(os.environ['CRANFIELD_ARCHIVE'], 'standard', 42)
        self.assertEqual((len(docs), len(queries), sum(len(q['gold']) for q in queries)), (1398, 225, 1611))
        self.assertEqual(queries[-1]['id'], '225')
        self.assertEqual(len(queries[124]['gold']), 16)


class Runner(unittest.TestCase):
    def test_isolation_guards(self):
        base = ['--image', 'example', '--provider', 'mock', '--scale', 'smoke']
        args = arguments(base)
        self.assertEqual(args.repeats, 1)
        with self.assertRaises(RuntimeError):
            Context(args).crash_app()
        for bad in (['--repeats','0'], ['--scale','deep'], ['--suites','cranfield'],
                    ['--suites','storage,storage'], ['--suites','live']):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                arguments(base + bad)

    def test_failures_visible_and_report_escapes_data(self):
        with tempfile.TemporaryDirectory() as out:
            out = Path(out)
            env = dict(scale='smoke', provider='mock',seed=1,repeats=1,model='mock',device='cpu',started='now')
            trap = '</script><script>danger()</script>'
            result = dict(schema=1, suite='storage', rows=[dict(strategy='=example', scenario=trap, errors=1)],
                          details={}, notes=['test'], environment=env)
            self.assertEqual(failed_checks('storage', result), ['original_bytes'])
            save(out, 'storage', result)
            self.assertTrue(build(out))
            self.assertNotIn(trap, (out / 'report.html').read_text())
            self.assertIn("'=example", (out / 'storage.csv').read_text())
            self.assertEqual(json.loads((out / 'storage.json').read_text()), result)
