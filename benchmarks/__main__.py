"""Command-line runner for sealed Workbench experiments."""
import argparse
import csv
import hashlib
import importlib
import json
import os
import platform
import shutil
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from . import corpus, retrieval
from .lab import Context

DEFAULTS = ('retrieval', 'code_graph', 'continuity', 'storage', 'workflows', 'indexes', 'connectors', 'durability')
EXTERNAL = ('cranfield', 'custom')


def utc():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def arguments(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', required=True, help='Existing local Workbench Docker image')
    parser.add_argument('--db-image', default='timescale/timescaledb-ha:pg17')
    parser.add_argument('--models', help='Existing Docker volume with downloaded model, mounted read-only')
    parser.add_argument('--provider', choices=('local', 'mock'), default='local')
    parser.add_argument('--device', choices=('cpu', 'cuda'), default='cpu')
    parser.add_argument('--scale', choices=('smoke', 'standard', 'deep'), default='standard')
    parser.add_argument('--repeats', type=int)
    parser.add_argument('--seed', type=int, default=1729)
    parser.add_argument('--cranfield', type=Path, help='Original Glasgow cran.tar.gz')
    parser.add_argument('--dataset', type=Path, help='User-supplied judged JSON collection')
    parser.add_argument('--suites', help='Comma-separated subset of ' + ','.join(DEFAULTS + EXTERNAL))
    parser.add_argument('--out', type=Path, help='New output directory')
    args = parser.parse_args(argv)
    default = list(DEFAULTS)
    if args.cranfield:
        default.insert(1, 'cranfield')
    if args.dataset:
        default.append('custom')
    args.suites = [s.strip() for s in args.suites.split(',')] if args.suites is not None else default
    if len(set(args.suites)) != len(args.suites) or set(args.suites) - set(default):
        parser.error('Duplicate or unavailable suite. Check --cranfield and --dataset inputs.')
    if args.provider == 'local' and not args.models:
        parser.error('Local embeddings require --models')
    if args.repeats is None:
        args.repeats = dict(smoke=1, standard=3, deep=5)[args.scale]
    if args.repeats < 1:
        parser.error('Need a positive repeat count')
    if args.provider == 'mock' and (args.scale != 'smoke' or args.device != 'cpu'):
        parser.error('Mock embeddings are for CPU smoke checks only')
    args.out = args.out or Path('benchmarks/results') / datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    return args


def environment(args):
    digest = hashlib.sha256()
    for source in sorted(Path(__file__).parent.glob('*.py')):
        if source.name.startswith('test_'):
            continue
        digest.update(source.name.encode() + b'\0' + source.read_bytes() + b'\0')
    gpu = []
    if args.device == 'cuda' and shutil.which('nvidia-smi'):
        gpu = subprocess.run(['nvidia-smi','--query-gpu=name,driver_version','--format=csv,noheader'],
                             capture_output=True, text=True, check=False, timeout=15).stdout.splitlines()
    return dict(scale=args.scale, seed=args.seed, repeats=args.repeats,
                python=platform.python_version(), sqlite=sqlite3.sqlite_version,
                system=platform.platform(), cpus=os.cpu_count(), gpus=gpu,
                source_sha256=digest.hexdigest(), started=utc(), load_start=os.getloadavg())


def execute(ctx, name, args):
    if name == 'retrieval':
        return retrieval.run(ctx, corpus.workbench(args.scale, args.seed))
    if name == 'cranfield':
        return retrieval.run(ctx, corpus.cranfield(args.cranfield, args.scale, args.seed))
    if name == 'custom':
        return retrieval.run(ctx, corpus.custom(args.dataset))
    if name == 'indexes':
        data = (corpus.cranfield(args.cranfield, args.scale, args.seed) if args.cranfield
                else corpus.workbench(args.scale, args.seed))
        ctx.info['index_corpus'] = 'cranfield' if args.cranfield else 'retrieval'
        return importlib.import_module('.indexes', __package__).run(ctx, data)
    return importlib.import_module('.' + name, __package__).run(ctx)


def csv_cell(value):
    if isinstance(value, str) and value.lstrip().startswith(('=', '+', '-', '@')):
        return "'" + value
    return value


def save(out, name, result):
    raw = json.dumps(result, allow_nan=False, separators=(',', ':'))
    (out / (name + '.json')).write_text(raw + '\n')
    headers = dict.fromkeys(key for row in result['rows'] for key in row)
    with (out / (name + '.csv')).open('w', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=headers)
        writer.writeheader()
        for row in result['rows']:
            writer.writerow({k: csv_cell(v) for k,v in row.items()})


def main():
    from .report import build, failed_checks
    args = arguments()
    args.out.mkdir(mode=0o700, parents=True, exist_ok=False)
    print(f'Output {args.out}', flush=True)
    errors = []
    for name in args.suites:
        print(f'{utc()}  {name}', flush=True)
        metadata = environment(args)
        start = time.perf_counter()
        try:
            with Context(args).isolated(args) as ctx:
                data = execute(ctx, name, args)
                metadata.update(ctx.info)
            metadata.update(finished=utc(), wall_s=time.perf_counter() - start, load_end=os.getloadavg())
            save(args.out, name, dict(schema=1, suite=name, environment=metadata, **data))
            print(f"  {len(data['rows'])} rows in {metadata['wall_s']:.1f}s", flush=True)
            if failures := failed_checks(name, data):
                print(f"  {name} failed checks {failures}", file=sys.stderr)
        except Exception as error:
            import traceback
            traceback.print_exc()
            errors.append(dict(suite=name, error=type(error).__name__))
            (args.out / 'failures.json').write_text(json.dumps(errors))
    issues = build(args.out)
    if errors:
        sys.exit('Failed suites: ' + ', '.join(e['suite'] for e in errors))
    if issues:
        sys.exit('Integrity checks failed. See the report for details.')


if __name__ == '__main__':
    main()
