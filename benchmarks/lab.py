"""Lifecycle and transport for a throwaway Workbench. No existing-service mode."""
import concurrent.futures
import contextlib
import http.client
import ipaddress
import json
import os
import re
import secrets
import subprocess
import sys
import time


def docker(*args, stdin=None, timeout=180, env=None):
    result = subprocess.run(["docker", *args], input=stdin, capture_output=True,
                            text=True, timeout=timeout, env=env)
    if result.returncode:
        # Never print a connection string, the environment or a complete request.
        raise RuntimeError(f"Docker {args[0]} failed: {result.stderr[:600]}")
    return result.stdout.strip()


def slug():
    return 'nwb-experiment-' + secrets.token_hex(7)


class Context:
    def __init__(self, args):
        self.scale = args.scale
        self.seed = args.seed
        self.repeats = args.repeats
        self.key = secrets.token_hex(28)
        self.db = slug()
        self.app = slug()
        self.info = {}

    def request(self, method, path, body=None, headers=None):
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("Expected a relative endpoint")
        h = {"Authorization": "Bearer " + self.key}
        if body is not None and not isinstance(body, (bytes, str)):
            h["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        h.update(headers or {})
        conn = http.client.HTTPConnection(self.address, 8787, timeout=90)
        try:
            conn.request(method, path, body=body, headers=h)
            res = conn.getresponse()
            return res.status, dict((k.lower(), v) for k, v in res.getheaders()), res.read()
        finally:
            conn.close()

    def api(self, method, path, body=None):
        status, _, payload = self.request(method, path, body)
        if not 200 <= status < 300:
            raise RuntimeError(f"{method} {path.split('?')[0]} returned {status}: {payload[:240]!r}")
        return json.loads(payload) if payload else None

    def mcp(self, name, arguments):
        res = self.api('POST', '/mcp', {'jsonrpc': '2.0', 'method': 'tools/call', 'id': 1,
                                       'params': {'name': name, 'arguments': arguments}})
        if res.get('error') or res.get('result', {}).get('isError'):
            raise RuntimeError(f"{name}: {str(res)[:320]}")
        return res['result'].get('structuredContent') or json.loads(res['result']['content'][0]['text'])

    def psql(self, sql, timeout=180):
        return docker('exec', '-i', self.db, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
                      '-U', 'brain', '-d', 'brain', stdin=sql, timeout=timeout)

    def sql(self, query):
        query = query.strip().rstrip(';')
        return json.loads(self.psql("SELECT coalesce(json_agg(q), '[]') FROM (" + query + ") q;"))

    def drain(self):
        start = time.monotonic()
        while time.monotonic() - start < 300:
            queue = self.api('GET', '/api/status')['queue']
            if queue['failed_memories']:
                raise RuntimeError('An embedding failed. Check the local model cache and device.')
            if queue['pending_memories'] == queue['pending_nodes'] == 0:
                return time.monotonic() - start
            time.sleep(.03)
        raise TimeoutError('Embeddings did not drain in 300s')

    def store_many(self, records, workers=6):
        def store(row):
            data = self.api('POST', '/api/memories', row)
            if len(data['memory_ids']) != 1 or data.get('skipped'):
                raise RuntimeError('Expected exactly one new memory per input')
            return data['memory_ids'][0]
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            return list(pool.map(store, records))

    def check_embeddings(self):
        for table in ('memories', 'graph_nodes'):
            if self.psql(f"SELECT count(*) FROM {table} WHERE embedding_status IS DISTINCT FROM 'ready' OR embedding IS NULL;") != '0':
                raise RuntimeError(f'{table} contains missing embeddings')

    def crash_app(self):
        if not getattr(self, 'app_id', None):
            raise RuntimeError('Crash tests require an active disposable app')
        label = docker('inspect', '-f', '{{index .Config.Labels "org.neural-workbench.lab"}}', self.app_id)
        if label != self.network or not re.fullmatch(r'[0-9a-f]{64}', self.app_id):
            raise RuntimeError('Refusing to kill an unowned container')
        docker('kill', '--signal=KILL', self.app_id)
        docker('start', self.app_id)
        self.wait_for_app()

    def wait_for_app(self):
        for _ in range(120):
            try:
                self.address = docker('inspect', '-f',
                                      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', self.app)
                if not ipaddress.ip_address(self.address).is_private:
                    raise RuntimeError("Expected private Docker bridge")
                if self.api('GET', '/api/health').get('status') == 'ok':
                    return
            except (OSError, RuntimeError, ValueError, http.client.HTTPException):
                time.sleep(.5)
        raise RuntimeError('Disposable app did not become ready. Run on a native Linux Docker host.')

    @contextlib.contextmanager
    def isolated(self, args):
        net = slug()
        if not sys.platform.startswith('linux'):
            raise RuntimeError("Run on a native Linux Docker host with private bridge access")
        if args.models:
            if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', args.models):
                raise ValueError('Use a Docker volume name for the read-only model cache')
            docker('volume', 'inspect', '-f', '{{.Name}}', args.models)
        image = docker('image', 'inspect', '-f', '{{.Id}}', args.image)
        db_image = docker('image', 'inspect', '-f', '{{.Id}}', args.db_image)
        password = secrets.token_hex(24)
        env = dict(os.environ, POSTGRES_PASSWORD=password, BRAIN_API_KEY=self.key,
                   ADMIN_PASSCODE=secrets.token_hex(24),
                   DATABASE_URL=f'postgres://brain:{password}@pg:5432/brain')
        owned = []
        docker('network', 'create', '--internal', net)
        try:
            def start(name, *options):
                ident = docker('create', '--name', name, '--network', net, '--label',
                               f'org.neural-workbench.lab={net}', *options, env=env)
                owned.append(ident)
                docker('start', ident)
            start(self.db, '--network-alias', 'pg', '-e', 'POSTGRES_PASSWORD',
                  '-e', 'NO_TS_TUNE=true', '-e', 'POSTGRES_USER=brain', '-e', 'POSTGRES_DB=brain',
                  '--shm-size=512m', db_image)
            for _ in range(80):
                try:
                    docker('exec', self.db, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'brain', '-d', 'brain')
                    break
                except RuntimeError:
                    time.sleep(.5)
            else:
                raise RuntimeError("Postgres startup timed out")
            options = ['--gpus', 'all'] if args.device == 'cuda' else []
            if args.models:
                options += ['--mount', f'type=volume,src={args.models},dst=/app/models,readonly']
            start(self.app, *options, '-e', 'DATABASE_URL', '-e', 'AUTH_MODE=secured',
                  '-e', 'BRAIN_API_KEY', '-e', 'ADMIN_PASSCODE', '-e', 'ENRICHMENT_PROVIDER=none',
                  '-e', 'CONNECTOR_SYNC_INTERVAL_SECS=0', '-e', 'EMBEDDING_PROVIDER=' + args.provider,
                  '-e', 'EMBEDDING_DEVICE=' + args.device, '-e', 'RUST_LOG=warn', image)
            self.app_id, self.network = owned[-1], net
            self.wait_for_app()
            status = self.api('GET', '/api/status')
            if status['auth_mode'] != 'secured' or status['counts']['memories'] != 0:
                raise RuntimeError('Expected a fresh secured benchmark instance')
            if status['embedding_provider'] != args.provider:
                raise RuntimeError('Unexpected embedding provider')
            self.info = dict(app_image=image, db_image=db_image,
                             app_revision=docker('image','inspect','-f',
                               '{{ index .Config.Labels "org.opencontainers.image.revision" }}',image),
                             extensions=self.sql("SELECT extname,extversion FROM pg_extension ORDER BY 1"),
                             postgres=self.psql("show server_version;"),
                             device=status['embedding_device'], provider=args.provider,
                             model=status['embedding_model'])
            # Fail closed on a missing model instead of scoring the lexical fallback as hybrid.
            self.store_many([dict(topic='lab-warmup',content='isolated benchmark warmup',
                                  source_agent='benchmark',is_private=True)])
            self.drain()
            self.check_embeddings()
            self.info['device'] = self.api('GET', '/api/status')['embedding_device']
            if args.provider != 'mock' and self.info['device'] != args.device:
                raise RuntimeError("Embedding device differs from request")
            yield self
        finally:
            self.app_id = None
            for ident in reversed(owned):
                try:
                    docker('rm', '-fv', ident)
                except RuntimeError as err:
                    print(f'Cleanup error for {ident}: {err}', file=sys.stderr)
            docker('network', 'rm', net)
