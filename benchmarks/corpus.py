"""No example text from external collections is bundled or written to results."""
import hashlib
import json
import random
import re
import tarfile
from pathlib import Path

CRAN_URL = 'https://ir.dcs.gla.ac.uk/resources/test_collections/cran/cran.tar.gz'
CRAN_SHA = '8c48a8412e4a7e6e0dd5af99c959f8d75fdf88135602adc1a56aa22770652d64'


def document(key, content, **attrs):
    return {'id': str(key), 'content': content, 'source_agent': 'bench', 'topic': 'collection', **attrs}


def query(key, text, gold, group, family, **filters):
    return dict(id=str(key), text=text, gold=gold, group=group, family=family, filters=filters)


def cranfield(path, scale, seed):
    path = Path(path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != CRAN_SHA:
        raise ValueError('Unexpected Cranfield archive checksum. Use the Glasgow collection.')
    with tarfile.open(path, 'r:gz') as archive:
        # Read only the three known members, never unpack an untrusted archive.
        def entries(name):
            raw = archive.extractfile(name).read().decode('ascii')
            for entry in re.split(r'(?m)^\.I ', raw)[1:]:
                ident = entry.split()[0]
                fields = re.split(r'(?m)^\.([TABW])\s*\n', entry)
                data = dict(zip(fields[1::2], fields[2::2]))
                title = ' '.join(data.get('T', '').split())
                text = ' '.join(data.get('W', '').split())
                # The title is often repeated as the first line in .W.
                if title and not text.startswith(title):
                    text = title + ' ' + text
                yield ident, text.strip()

        docs = [document(key, text) for key, text in entries('cran.all.1400')]
        judgments = {}
        for line in archive.extractfile('cranqrel').read().decode('ascii').splitlines():
            if not line.strip():
                continue
            qid, did, grade = line.split()
            if int(grade) > 0 and did != '995':
                judgments.setdefault(qid, {})[did] = 1
        # Qrels use ordinal IDs. The query file's .I numbers have gaps.
        queries = [query(i, text, judgments[str(i)], str(i), 'published')
                   for i, (_, text) in enumerate(entries('cran.qry'), 1)]
    if len(queries) != 225 or len(docs) != 1400 or {d['id'] for d in docs if not d['content']} != {'471', '995'}:
        raise ValueError('Cranfield parse failure')
    docs = [d for d in docs if d['content']]  # Two empty source records.
    if scale == 'smoke':
        queries = random.Random(seed).sample(queries, 10)
    return docs, queries


# Each row is one independently authored requirement, an indirect user question,
# a plausible but superseded choice and an alias carried by graph metadata alone.
CASES = [
    ('Juniper', 'weekday trains', 'Validate return tickets until the last train leaves',
     'Can a passenger get home after midnight on the same pass?', 'Expire tickets at midnight', 'railcard'),
    ('Beacon', 'weather sensors', 'Buffer the observations locally during a satellite outage',
     'Where do measurements go when the uplink dies?', 'Discard readings without a connection', 'barometer'),
    ('Osprey', 'invoice delivery', 'Use a unique request key to suppress duplicate charges',
     'How do we stop billing twice on retries?', 'Charge every attempt separately', 'cashier'),
    ('Clover', 'garden watering', 'Open the valve only before sunrise',
     'At what time of day should irrigation start?', 'Start watering in late afternoon', 'greenhouse'),
    ('Ember', 'event admissions', 'Reserve six wheelchair spaces next to the main exit',
     'How much accessible seating is set aside near the door?', 'Assign every seat at check-in', 'boxoffice'),
    ('Topaz', 'offline maps', 'Keep the previous tiles until the download has been verified',
     'If a new road atlas is corrupt what will the user see?', 'Purge old files before refreshing', 'wayfinder'),
    ('Indigo', 'photograph archive', 'Deduplicate identical originals and retain every caption',
     'Do two descriptions of the same picture share disk space?', 'Save a full copy per album', 'darkroom'),
    ('Laurel', 'classroom supplies', 'Recycle unopened kits into the autumn stock',
     'What do we do with unused boxes at the end of term?', 'Ship surplus equipment back to the vendor', 'schoolhouse'),
    ('Saffron', 'parcel collection', 'Hold unclaimed goods at the depot for ten days',
     'How long can I wait before picking up a missed shipment?', 'Return to sender immediately', 'lockers'),
    ('Kite', 'museum audio', 'Offer the printed transcript at reception',
     'How can a visitor read the narration without headphones?', 'Rely on the mobile app alone', 'docent'),
    ('Beryl', 'service alerts', 'Send a weekly digest for low priority incidents',
     'How frequently will minor outages trigger a notification?', 'Page everyone immediately', 'pager'),
    ('Marlin', 'kitchen ordering', 'Freeze the number of meals two days before departure',
     'When is the deadline for changing catering quantities?', 'Accept changes on the morning of the trip', 'galley'),
    ('Quartz', 'warehouse inventory', 'Count every shelf once per month',
     'What cadence did we choose for stock checks?', 'Inspect only after a discrepancy', 'storeroom'),
    ('Linden', 'translation review', 'Require a second fluent reader for each release',
     'Who double checks the new wording before publication?', 'Publish automatically after spelling checks', 'glossary'),
    ('Robin', 'commuter fares', 'Give children under six a free ride',
     'Does a five year old need to pay for a bus pass?', 'Charge all riders the adult price', 'farebox'),
    ('Opal', 'volunteer rota', 'Invite the next standby helper when someone cancels',
     'How is an empty shift filled after a withdrawal?', 'Leave last minute gaps open', 'roster'),
]


def workbench(scale, seed):
    rng = random.Random(seed)
    docs, queries = [], []
    cases = CASES[:4] if scale == 'smoke' else CASES
    noise = {'smoke': 3, 'standard': 12, 'deep': 64}[scale]
    for index, (name, subject, decision, question, old, alias) in enumerate(cases):
        key = f'k{index:02d}'
        ticket = f'ADR{rng.randrange(100000, 999999)}'
        tag = f'{alias}{index:02d}'
        record = f'{name} approved {subject}. {decision}. {ticket}.'
        latest = dict(topic='project-' + name.lower(), date='2026-03-12', pinned=True,
                      source_agent='codex', memory_type='note')
        docs.append(document(key, record, **latest, entities=[dict(name=tag, node_type='concept'),
                             dict(name=name, node_type='project')],
                             relations=[dict(source=name, source_type='project', relation='uses',
                                             target=tag, target_type='concept')]))
        docs.append(document(key+'-backup', f'{name} test for {subject}: {decision.lower()}.',
                             topic=latest['topic'], date='2026-03-14', source_agent='cursor'))
        docs.append(document(key+'-old', f'{name} {subject}. January draft, withdrawn: {old}.',
                             topic=latest['topic'], date='2026-01-01', source_agent='codex'))
        docs.append(document(key+'-private', f'{name} {subject} {question} {ticket} {tag}',
                             is_private=True, **latest))
        docs.append(document(key+'-trap', f'Workshop agenda: {question} No policy agreed here.',
                             topic=latest['topic'], date='2026-02-09', source_agent='claude-code'))
        for j in range(noise):
            other = cases[(index + 1 + rng.randrange(len(cases)-1)) % len(cases)]
            material = rng.choice(['Monthly review of', 'Team checklist for', 'Pending issue on',
                                   'Suppliers discussing', 'Request a quote on'])
            draft = rng.choice([other[4], 'Defer until the budget meeting'])
            content = f'{name}: {material} {other[1]}. {draft}. Ref {index}/{j}.'
            docs.append(document(f'{key}-noise-{j}', content, topic=latest['topic'],
                                 pinned=j % 4 == 1, memory_type='note' if j % 4 == 1 else 'conversation',
                                 date='2026-03-03', source_agent='codex' if j % 3 else 'cursor',
                                 entities=[dict(name=other[5], node_type='concept')]))
        for doc in docs:
            if doc['id'].startswith(key+'-') and not doc.get('is_private'):
                doc.setdefault('entities', []).append(dict(name=name, node_type='project'))
        related = {key: 2, key+'-backup': 1}
        for family, text, gold, filters in [
            ('identifier', ticket, {key: 1}, {}),
            ('paraphrase', question, related, {}),
            ('current_policy', f'{name} approved policy on {subject}', {key: 1}, {}),
            ('quoted', '"' + decision.split(' ', 1)[1] + '"', related, {}),
            ('graph_alias', tag, {key: 1}, {}),
            ('partial_word', name[:max(2,len(name)-2)] + ' ' + subject[:-1], related, {}),
            ('scoped', f'{name} {subject}', {key: 1}, dict(topic=latest['topic'], agent='codex',
                    date_from='2026-03-01', date_to='2026-03-31', pinned_only=True, memory_type='note')),
            ('multi_evidence', name+' '+subject, {key: 1, key+'-backup': 1}, {}),
        ]:
            queries.append(query(key+'-'+family, text, gold, key, family, **filters))
    # The exact ordering of offers and superseded decisions is deliberately mixed.
    rng.shuffle(docs)
    return docs, queries


def custom(path):
    data = json.loads(Path(path).read_text())
    docs = [document(d['id'], d['text']) for d in data['documents']]
    queries = [query(q['id'], q['text'], q['gold'], str(q.get('group', q['id'])),
                     q.get('family', 'custom')) for q in data['queries']]
    return docs, queries
