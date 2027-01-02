"""Black-box rankings, independently implemented baselines and paired analysis."""
from collections import defaultdict
from statistics import mean
from time import perf_counter
import hashlib
import json
import random
import re
import sqlite3

from .metrics import paired, percentile, quality, rrf, summarize

K = 10
DEPTH = 40
SCORES = ('ndcg', 'mrr', 'recall', 'precision', 'hit1')
MODES = ('hybrid', 'vector', 'keyword', 'graph')


def eligible(d, f):
    return (not d.get('is_private') and
            all(d.get(source, 'conversation') == f[key] for key, source in [
                ('agent','source_agent'), ('topic','topic'), ('memory_type','memory_type')] if key in f)
            and (not f.get('pinned_only') or d.get('pinned'))
            and f.get('date_from', '') <= d.get('date', '') <= f.get('date_to', '9999'))


class BM25:
    """FTS5 Porter, OR over distinct terms, same content/visibility as the API."""
    def __init__(self, docs, include_entities=False):
        self.db = sqlite3.connect(':memory:')
        self.db.execute("CREATE VIRTUAL TABLE docs USING fts5(id UNINDEXED,body,tokenize='porter unicode61')")
        def index(d):
            if not include_entities:
                return d['content']
            return ' '.join([d['content']] + [e['name'] for e in d.get('entities', [])])
        self.db.executemany("INSERT INTO docs VALUES (?,?)",
                            ((d['id'], index(d)) for d in docs if not d.get('is_private')))

    def rank(self, text, allowed):
        tokens = dict.fromkeys(re.findall(r'[^\W_]+', text.lower()))
        if not tokens:
            return []
        query = ' OR '.join(f'"{token}"' for token in tokens)
        rows = self.db.execute('SELECT id FROM docs WHERE docs MATCH ? ORDER BY rank, rowid', (query,))
        ids = []
        for (key,) in rows:
            if key in allowed:
                ids.append(key)
                if len(ids) == DEPTH:
                    break
        return ids


def aggregate(records, seed):
    grouped = defaultdict(list)
    for record in records:
        for category in ('all', record['family']):
            grouped[category].append(record)
    rows = []
    for category, cases in grouped.items():
        for name in cases[0]['methods']:
            entries = [r['methods'][name] for r in cases]
            deltas = [(case['group'], case['methods']['hybrid']['ndcg'] - item['ndcg'])
                      for case, item in zip(cases, entries)]
            diff = paired(deltas, seed)
            timings = [t for item in entries for t in item['times_ms']]
            rows.append(dict(scenario=category, strategy=name, queries=len(cases), k=K,
                             **summarize(entries, SCORES), **diff,
                             scope=('REST' if name in MODES else
                                    'in-process' if name in ('ingest_recency','bm25','bm25_entities') else 'replay'),
                             p50_ms=percentile(timings,50), p95_ms=percentile(timings,95),
                             mean_unique_top10=mean(item['distinct'] for item in entries)))
    return rows


def run(ctx, dataset):
    docs, queries = dataset
    by_key = {d['id']: d for d in docs}
    if len(by_key) != len(docs) or len({q['id'] for q in queries}) != len(queries) or not queries or not docs:
        raise ValueError('Duplicate IDs or no queries')
    for q in queries:
        if not q['gold'] or not isinstance(q['gold'], dict) or any(
                type(v) is not int or not 1 <= v <= 5 for v in q['gold'].values()):
            raise ValueError('Use a map of documents to integer grades 1 to 5')
        if any(not isinstance(q[key], str) or not q[key].strip()
               for key in ('id', 'text', 'group', 'family')):
            raise ValueError('Each query needs nonempty text, ID, group and family')
        if not q['gold'].keys() <= by_key.keys() or q['family'] == 'all':
            raise ValueError('Unknown document in judgments or reserved scenario')
    fingerprint = hashlib.sha256(json.dumps(dataset, sort_keys=True).encode()).hexdigest()
    rng = random.Random(ctx.seed)
    bm = BM25(docs)
    enriched = BM25(docs, include_entities=True) if any(d.get('entities') for d in docs) else None
    start = perf_counter()
    ids = ctx.store_many([{k:v for k,v in d.items() if k!='id'} for d in docs])
    mapping = dict(zip(ids, by_key))
    seconds = perf_counter() - start
    queue_s = ctx.drain()
    ctx.check_embeddings()
    if len(mapping) != len(docs):
        raise RuntimeError('Multiple inputs resolved to the same memory')
    ctx.psql('ANALYZE memories; ANALYZE memory_entities; ANALYZE graph_nodes;')
    recent = [mapping[x['id']] for x in ctx.sql(
        'SELECT id FROM memories WHERE NOT is_private ORDER BY created_at DESC,id') if x['id'] in mapping]

    def rank(name, text, filters, allowed):
        if name == 'ingest_recency':
            return [k for k in recent if k in allowed][:DEPTH]
        if name == 'bm25':
            return bm.rank(text, allowed)
        if name == 'bm25_entities':
            return enriched.rank(text, allowed)
        results = ctx.api('POST', '/api/search', dict(query=text, mode=name, limit=DEPTH, **filters))
        ranked = [mapping.get(hit['memory']['id']) for hit in results['results']]
        if name == 'vector' and not filters and not ranked:
            raise RuntimeError('Empty unfiltered vector ranking. Check the embedding service.')
        if any(key not in allowed for key in ranked):
            raise RuntimeError(f'{name} returned private, out-of-filter or foreign records')
        return ranked

    base = list(MODES) + ['bm25', 'ingest_recency']
    fusions = [('rrf_text_vector', ('keyword','vector')),
               ('rrf_bm25_vector', ('bm25','vector')),
               ('rrf_all', ('keyword','vector','graph'))]
    if enriched:
        base.append('bm25_entities')
        fusions.append(('rrf_entities_vector', ('bm25_entities', 'vector')))
    cache = {}
    log = {}
    for q in queries:
        signature = json.dumps(q['filters'],sort_keys=True)
        if signature not in cache:
            cache[signature] = {d['id'] for d in docs if eligible(d, q['filters'])}
        if not q['gold'].keys() <= cache[signature] or q['family'] == 'all':
            raise ValueError('Invalid judgments or reserved scenario')
        log[q['id']] = dict(id=q['id'], group=q['group'], family=q['family'], gold=q['gold'],
                            methods=defaultdict(list), eligible=len(cache[signature]))
    for name in base:
        rank(name,'warmup query',{},cache.get('{}', set(recent)))
    for repeat in range(ctx.repeats):
        # Block by query, randomize both query and strategy order at each repeat.
        order = list(queries)
        rng.shuffle(order)
        for q in order:
            rng.shuffle(base)
            ranked = {}
            timings = {}
            allowed = cache[json.dumps(q['filters'],sort_keys=True)]
            for name in base:
                t = perf_counter()
                ranked[name] = rank(name,q['text'],q['filters'],allowed)
                timings[name] = (perf_counter()-t)*1000
            for name, inputs in fusions:
                ranked[name] = rrf([ranked[n] for n in inputs])
            for name, ids in ranked.items():
                result = quality(ids, q['gold'], K)
                log[q['id']]['methods'][name].append(dict(top=ids[:K], ms=timings.get(name), **result))
        print(f'  scored {len(queries)} queries, pass {repeat+1}/{ctx.repeats}', flush=True)

    for case in log.values():
        for name, trials in case['methods'].items():
            case['methods'][name] = dict(**summarize(trials, SCORES),
                distinct=len({tuple(t['top']) for t in trials}),
                tops=[t['top'] for t in trials],
                times_ms=[t['ms'] for t in trials if t['ms'] is not None])
    bm.db.close()
    if enriched:
        enriched.db.close()
    return dict(rows=aggregate(list(log.values()),ctx.seed),
                details=dict(queries=list(log.values()),documents=len(docs), dataset_sha256=fingerprint,
                             ingest_s=seconds, drain_s=queue_s,
                             checks={'filtered_results':True,'all_embeddings':True}),
                notes=['Scores at 10 from depth 40. Repeat scores averaged per query before resampling.',
                       'Delta is hybrid minus alternative nDCG. 95% paired cluster intervals are exploratory.',
                       'REST timings include embedding, network and hydration. Local CPU timings exclude transport. '
                       'Replay fusion combines recorded rankings and has no end-to-end timing.',
                       'Hybrid can request 160 candidates per channel internally. Replay is limited to the 40 exposed by each mode.',
                       'Graph uses lexical and vector seeds. The entities baseline flattens the supplied tags into searchable text.',
                       'Ingest recency uses creation time. Synthetic insertion order is shuffled.'])
