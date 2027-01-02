"""Offline reporting. Rebuild from any directory of runner result files."""
import argparse
import json
from pathlib import Path
from .code_graph import metrics
from .metrics import percentile
from .retrieval import aggregate

SECTIONS = {
    'retrieval': ('Project search', 'ndcg', 'Do entities and hybrid ranking help recover the right decision?'),
    'cranfield': ('Cranfield search', 'ndcg', 'How well do the same methods retrieve documents on an independent collection?'),
    'custom': ('Custom collection', 'ndcg', 'How do the retrieval methods compare on your own judgments?'),
    'indexes': ('Vector indexes', 'overlap', 'When does approximate search lose neighbors or return too few matches?'),
    'code_graph': ('Change impact', 'test_recall', 'Which tests would observe each mutation, and how many suggestions are false alarms?'),
    'handoff': ('Handoff quality', 'decision_recall', 'How many current decisions fit the receiving agent’s context budget?'),
    'write': ('Write visibility', 'p95_ms', 'What is the cost of waiting for a ready embedding before releasing a writer?'),
    'storage': ('File history', 'transfer_bytes', 'How much traffic and storage does it take to preserve the same files?'),
    'connectors': ('Connector replay', 'latest_exact', 'What do different ingestion policies keep after retries and revisions?'),
    'workflows': ('Workflow execution', 'p50_ms', 'Which independent tasks benefit from concurrent execution?'),
    'durability': ('Crash recovery', 'retained', 'Which acknowledged writes and attachments survive an application crash?'),
}


def checks(name, result):
    rows = result['rows']
    details = result.get('details', {})
    values = dict(details.get('checks', {})) if isinstance(details, dict) else {}
    values.update(result.get('checks', {}))
    values['measurements'] = bool(rows)
    if name == 'connectors':
        values['retention'] = details['retention']['passed']
        brain = [r for r in rows if r['strategy'] in ('brain_custom', 'brain_versioned')]
        values['replay'] = bool(brain) and all(r['replay_idempotent'] and r['stale_replay_idempotent']
                                               for r in brain)
        values['originals'] = all(r['provenance'] == r['original_kept'] == r['file_recall'] == 1
                                  for r in brain)
        values['distinct'] = all(r['rows_stored'] == r['identities'] for r in brain
                                 if r['strategy'] == 'brain_custom')
        values['revision_history'] = all(r['latest_exact'] == r['history'] == 1 for r in brain
                                         if r['strategy'] == 'brain_versioned')
    if name == 'storage':
        values['original_bytes'] = all(row['errors'] == 0 for row in rows)
    if name == 'durability':
        persistent = [r for r in rows if r['strategy'] in ('brain', 'sqlite_wal')]
        controls = [r for r in rows if r['strategy'] == 'sqlite_memory']
        values.update(
            comparisons=bool(controls) and len(persistent) == 2 * len(controls),
            persisted=all(r['exact'] and r['ordered'] and r['handoff_ok'] and r['keyword_ok'] for r in persistent),
            replay=all(r['replay_idempotent'] for r in persistent),
            ready=all(r['ready_after_drain'] == r['acknowledged'] for r in rows if r['strategy'] == 'brain'),
            volatile_control=all(not r['retained'] and not r['files_retained']
                                 and not r['replay_idempotent'] for r in controls))
    return values


def failed_checks(name, data):
    return [k for k,v in checks(name, data).items() if v is not True]


def overall_impact(details):
    """Only compare methods on shared mutation targets, with matched denominators."""
    grouped = {}
    for d in details:
        if d['scenario'] != 'deletion':
            grouped.setdefault(d['strategy'], []).append(d)
    output = []
    for method, items in grouped.items():
        times = [t for i in items for t in i['ms']]
        output.append(dict(scenario='all_edits', language='both', strategy=method, cases=len(items),
                           samples=len(times), truncated=sum(i['truncated'] for i in items),
                           p50_ms=percentile(times, 50), p95_ms=percentile(times, 95),
                           **metrics(items, 'file'), **metrics(items, 'test')))
    return output


def panels(data):
    for key, (title, metric, question) in SECTIONS.items():
        suite = 'continuity' if key in ('write', 'handoff') else key
        if suite not in data:
            continue
        result = data[suite]
        rows = result['rows']
        if suite == 'retrieval':
            cases = [q for q in result['details']['queries'] if q['family'] != 'graph_alias']
            additional = aggregate(cases, result['environment']['seed'])
            rows = rows + [dict(r, scenario='excluding_aliases') for r in additional if r['scenario'] == 'all']
            result['notes'] = [*result['notes'],
                'Excluding aliases is a post hoc sensitivity check on the same judgments. It removes the graph-only alias questions.']
        if suite == 'continuity':
            rows = [r for r in rows if r['family'] == key]
        if suite == 'code_graph':
            rows = overall_impact(result['details']) + rows
        yield dict(key=key, title=title, question=question, metric=metric, suite=suite,
                   rows=rows, checks=checks(suite, result))


def md(value):
    if isinstance(value, float):
        return f'{value:.5g}'
    if value is None:
        return '—'
    return str(value).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace(
        '|', r'\|').replace('\n', ' ').replace('\r', ' ').replace('[', r'\[')


def markdown(data, sections, errors):
    lines = ['# Neural Workbench architecture measurements', '',
             'The [interactive report](report.html) includes case-level evidence and environment details.',
             'Check the measurement boundary and the number of independent observations before comparing strategies.', '']
    if errors:
        lines += ['**Incomplete run**', '', *['- ' + md(e) for e in errors], '']
    for section in sections:
        title, rows = section['title'], section['rows']
        name = section['suite']
        result = data[name]
        env = result['environment']
        if env['provider'] == 'mock':
            lines.append('**Mock vectors. Harness checks only.**')
        columns = [k for k in dict.fromkeys(k for r in rows for k in r) if k != 'family']
        lines.extend([f'## {title}', '', section['question'], '',
                      f"{md(env['scale'])} · seed {env['seed']} · {env['repeats']} requested passes · "
                      f"{md(env['model'])} · {md(env['device'])} · {md(env['started'])}",
                      '', f'[CSV]({name}.csv) · [Raw data]({name}.json)', ''])
        lines.extend('- ' + md(note) for note in result.get('notes', []))
        lines += ['', '| ' + ' | '.join(columns) + ' |', '|' + ' --- |' * len(columns)]
        for row in rows:
            lines.append('| ' + ' | '.join(md(row.get(c)) for c in columns) + ' |')
        lines.append('')
    return '\n'.join(lines)


def build(out):
    out = Path(out)
    data = {}
    errors = []
    for path in sorted(out.glob('*.json')):
        result = json.loads(path.read_text())
        if path.name == 'failures.json':
            errors.extend(e['suite'] + ' / ' + e['error'] for e in result)
            continue
        if not isinstance(result, dict) or result.get('schema') != 1:
            continue
        name = result['suite']
        if name != path.stem or name not in {*SECTIONS, 'continuity'} - {'write', 'handoff'}:
            raise ValueError(f'Unexpected suite {name}')
        data[name] = result
        errors.extend(name + ' / ' + reason for reason in failed_checks(name, result))
    if not data and not errors:
        raise ValueError('No benchmark results found')
    sections = list(panels(data))
    template = Path(__file__).with_name('report.html').read_text()
    payload = json.dumps(dict(data=data, panels=sections, errors=errors),
                         allow_nan=False, separators=(',', ':')).replace('<', r'\u003c')
    (out / 'report.html').write_text(template.replace('__EVIDENCE__', payload))
    (out / 'report.md').write_text(markdown(data, sections, errors))
    print(f"Wrote {out / 'report.html'} and {out / 'report.md'}")
    return errors


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    if build(parser.parse_args().directory):
        raise SystemExit('Review failed checks in report')
