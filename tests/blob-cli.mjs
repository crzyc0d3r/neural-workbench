// Standalone loopback tests. No running Brain instance or real workspaces needed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const client = fileURLToPath(new URL('../scripts/brain-sync.mjs', import.meta.url));
const workspace = randomUUID();
const head = randomUUID();
const previous = randomUUID();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'brain-blob-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  const mock = { files: [], deleted: [], blobs: new Map() };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.local');
    const query = Object.fromEntries(url.searchParams);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    requests.push({ route: url.pathname, method: req.method, query, body, type: req.headers['content-type'] });
    const json = obj => res.end(JSON.stringify(obj));
    if (req.headers.authorization !== 'Bearer test-token') {
      res.statusCode = 401;
      return json({ error: 'Missing fixture credentials' });
    }
    if (url.pathname.endsWith('/push')) return json({ snapshot: { id: head } });
    if (url.pathname.endsWith('/pull')) {
      return json({ snapshot: { id: query.snapshot_id ?? head }, files: mock.files,
        deleted_paths: mock.deleted, source_workspace_id: query.source_workspace_id ?? workspace });
    }
    if (req.method === 'PUT') {
      if (query.expected_snapshot_id && query.expected_snapshot_id !== head) {
        res.statusCode = 409;
        return json({ error: 'Stale snapshot' });
      }
      return json({ blob_hash: digest(body), snapshot: { id: head } });
    }
    const data = mock.blobs.get(query.path);
    if (data === undefined) {
      res.statusCode = 404;
      return json({ error: 'Missing blob' });
    }
    res.setHeader('X-Blob-Hash', mock.hash || digest(data));
    res.setHeader('Content-Length', data.length);
    res.end(data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  async function run(...args) {
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [client, ...args, '--workspace', workspace], { cwd: dir, env: { ...process.env,
        BRAIN_URL: 'http://127.0.0.1:' + server.address().port, BRAIN_API_KEY: 'test-token' } });
    return { result: JSON.parse(stdout), stderr };
  }
  return { dir, run, requests, mock };
}

test('Git and full pushes preserve large text, late NULs, non-UTF8 data, BOM and empty files', async t => {
  const { dir, run, requests } = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  const sub = join(dir, 'photos');
  fs.mkdirSync(sub);
  fs.writeFileSync(join(sub, 'old.bin'), 'original');
  fs.writeFileSync(join(sub, 'kept.txt'), 'committed');
  git('add', '.');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'baseline');
  fs.unlinkSync(join(sub, 'old.bin'));
  fs.writeFileSync(join(dir, 'outside.txt'), 'outside');
  const expected = new Map([
    ['late null.bin', Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0, 1, 2])])],
    ['bad utf8.bin', Buffer.from([0xff, 0xfe])],
    ['big.txt', Buffer.alloc(2 * 1024 * 1024 + 1, 65)],
    ['empty', Buffer.alloc(0)],
    ['bom.txt', Buffer.from('\uFEFFこんにちは\r\n')],
  ]);
  for (const [name, data] of expected) fs.writeFileSync(join(sub, name), data);
  const preview = await run('push', '--path', sub, '--dry-run');
  assert.equal(requests.length, 0);
  assert.equal(preview.result.binary_files, 2);
  assert.equal(preview.result.files.length, 5);
  assert(!preview.result.files.some(f => 'content' in f));
  assert.deepEqual(preview.result.deleted_paths, ['old.bin']);
  assert.match(preview.stderr, /binary/);

  await run('push', '--path', sub);
  await run('push', '--path', sub, '--all');
  for (const [index, req] of requests.entries()) {
    const { incremental, files, deleted_paths } = JSON.parse(req.body);
    assert.equal(req.route, '/api/workspaces/' + workspace + '/push');
    assert.equal(incremental, !index);
    assert.deepEqual(deleted_paths, index ? [] : ['old.bin']);
    assert.equal(files.length, expected.size + index);
    for (const [name, bytes] of expected) {
      const file = files.find(f => f.path === name);
      assert.equal(file.encoding, name.endsWith('.bin') ? 'base64' : 'utf8');
      assert.deepEqual(Buffer.from(file.content, file.encoding), bytes);
    }
  }
});

test('unsafe files abort the entire push before POST', async t => {
  const { dir, run, requests } = await fixture(t);
  const file = join(dir, 'oversize');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 64 * 1024 * 1024 + 1);
  await assert.rejects(run('push', '--all'), /64 MiB/);
  await assert.rejects(run('blob', 'put', '--file', file), /64 MiB/);
  fs.unlinkSync(file);
  if (process.platform !== 'win32') {
    fs.symlinkSync('../elsewhere', file);
    await assert.rejects(run('push', '--all'), /symlink/);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    await assert.rejects(run('push'), /symlink/);
  }
  assert.equal(requests.length, 0);
});

test('pull uses metadata only for preview, pins every raw read to the source snapshot and verifies before changing files', async t => {
  const { dir, run, requests, mock } = await fixture(t);
  const source = randomUUID();
  const out = join(dir, 'download');
  const data = Buffer.from([1, 255, 0, 2, 3]);
  mock.deleted = ['old.txt'];
  mock.files = [
    { path: 'text', byte_size: 3, blob_hash: digest('new'), encoding: 'utf8', is_binary: false },
    { path: 'assets/a & b.bin', byte_size: 5, blob_hash: digest(data), encoding: 'base64', is_binary: true },
  ];
  mock.blobs.set('text', Buffer.from('new'));
  mock.blobs.set('assets/a & b.bin', Buffer.from([0, 0, 0, 0, 0]));
  const pull = (...args) => run('pull', '--path', out, '--from-workspace', source, ...args);
  const dry = await pull('--dry-run', '--sync');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].query.metadata_only, 'true');
  assert.equal(dry.result.files_written, 0);
  assert.deepEqual(dry.result.deleted_paths, ['old.txt']);
  assert(!fs.existsSync(out));

  fs.mkdirSync(out);
  fs.writeFileSync(join(out, 'text'), 'original');
  fs.writeFileSync(join(out, 'old.txt'), 'keep until verified');
  await assert.rejects(pull(), /SHA-256 mismatch/);
  assert.equal(fs.readFileSync(join(out, 'text'), 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(out).sort(), ['old.txt', 'text']);
  mock.blobs.set('assets/a & b.bin', data);
  const live = await pull();
  assert.equal(live.result.files_written, 2);
  assert.equal(live.result.files_deleted, 1);
  assert.deepEqual(fs.readFileSync(join(out, 'assets/a & b.bin')), data);
  assert.deepEqual(requests.at(-1).query, { path: 'assets/a & b.bin', snapshot_id: head });
  assert.equal(requests.at(-1).route, '/api/workspaces/' + source + '/blob');

  const old = Buffer.from([9, 8, 7, 6, 5]);
  mock.files[1].blob_hash = digest(old);
  mock.blobs.set('assets/a & b.bin', old);
  await pull('--snapshot', previous);
  assert.equal(requests.at(-1).query.snapshot_id, previous);
  assert.deepEqual(fs.readFileSync(join(out, 'assets/a & b.bin')), old);
});

test('legacy inline pulls distinguish literal base64 text by digest and reject unverified writes and unsafe paths', async t => {
  const { dir, run, mock } = await fixture(t);
  const text = '/wAC';
  const binary = Buffer.from(text, 'base64');
  mock.files = [
    { path: 'literal', blob_hash: digest(text), content: text },
    { path: 'bin', blob_hash: digest(binary), content: text },
    { path: 'empty', blob_hash: digest(''), content: '', encoding: 'utf8' },
  ];
  await run('pull');
  assert.deepEqual(fs.readFileSync(join(dir, 'bin')), binary);
  assert.equal(fs.readFileSync(join(dir, 'literal'), 'utf8'), text);
  assert.equal(fs.statSync(join(dir, 'empty')).size, 0);
  mock.files[1].content = 'YWFh';
  await assert.rejects(run('pull'), /SHA-256 mismatch/);
  assert.deepEqual(fs.readFileSync(join(dir, 'bin')), binary);
  mock.files = [];
  mock.deleted = ['../other'];
  await assert.rejects(run('pull'), /Unsafe workspace path/);
  if (process.platform !== 'win32') {
    fs.symlinkSync('..', join(dir, 'escape'));
    mock.deleted = ['escape/other'];
    await assert.rejects(run('pull'), /symlink/);
  }
});

test('blob put/get transfer exact raw bytes with snapshot guards, dry runs and overwrite protection', async t => {
  const { dir, run, requests, mock } = await fixture(t);
  const name = 'assets/☃ + 1.bin';
  const data = Buffer.from([254, 255, 0, 128]);
  fs.writeFileSync(join(dir, 'upload'), data);
  const put = (...args) => run('blob', 'put', '--file', 'upload', '--as', name, ...args);
  const get = (...args) => run('blob', 'get', '--path', name, '--out', 'download', '--snapshot', previous, ...args);
  await put('--dry-run');
  await assert.rejects(put('--expected-snapshot='), /requires a value/);
  await assert.rejects(put('--snapshot', previous), /Unknown option/);
  assert.equal(requests.length, 0);
  await assert.rejects(put('--expected-snapshot', previous), /409/);
  const result = await put('--expected-snapshot', head);
  assert.equal(result.result.blob_hash, digest(data));
  assert.equal(requests.at(-1).type, 'application/octet-stream');
  assert.deepEqual(requests.at(-1).query, { path: name, expected_snapshot_id: head });
  assert.deepEqual(requests.at(-1).body, data);
  mock.files = [{ path: name, blob_hash: digest(data), byte_size: data.length }];
  mock.blobs.set(name, data);
  await get('--dry-run');
  const output = join(dir, 'download');
  assert(!fs.existsSync(output));
  await get();
  assert.deepEqual(requests.at(-1).query, { path: name, snapshot_id: previous });
  assert.deepEqual(fs.readFileSync(output), data);
  await assert.rejects(get(), /--force/);
  fs.writeFileSync(output, 'local');
  fs.chmodSync(output, 0o600);
  mock.hash = digest('mismatch');
  await assert.rejects(get('--force'), /SHA-256 mismatch/);
  assert.equal(fs.readFileSync(output, 'utf8'), 'local');
  mock.hash = null;
  await get('--force');
  assert.deepEqual(fs.readFileSync(output), data);
  if (process.platform !== 'win32') assert.equal(fs.statSync(output).mode & 0o777, 0o600);
});
