// Exercise real Git path handling while capturing the exact request on loopback.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('Git impact sends both sides of moves and never uploads local source contents', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'brain-impact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '--quiet');
  writeFileSync(join(dir, 'old file.ts'), 'private fixture code');
  writeFileSync(join(dir, 'pending.ts'), 'private fixture code');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  git('mv', 'old file.ts', 'new file.ts');
  writeFileSync(join(dir, 'pending.ts'), 'different private text');
  writeFileSync(join(dir, 'new.ts'), 'new private code');

  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push({ path: req.url, rpc: JSON.parse(raw) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result: { structuredContent: { impact: { risk: 'unknown' } } } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = fileURLToPath(new URL('../scripts/brain-sync.mjs', import.meta.url));
  const workspace_id = '56227d34-9f2b-430e-b948-c075c6131022';
  const run = (...args) => promisify(execFile)(process.execPath, [
    client, 'impact', '--json', '--path', dir, '--workspace', workspace_id, ...args,
  ], { env: { ...process.env, BRAIN_API_KEY: '', BRAIN_URL: 'http://127.0.0.1:' + server.address().port } });
  await run('--staged');
  await run('--since', 'HEAD', '--depth', '6');
  await run('--symbol', 'example', '--file', 'pending.ts');
  await assert.rejects(run('--depth', '13'), /--depth/);
  assert.equal(calls.length, 3);
  for (const { path, rpc } of calls) {
    assert.equal(path, '/mcp');
    assert.equal(rpc.params.name, 'code_graph_query');
    assert.doesNotMatch(JSON.stringify(rpc), /private/);
  }
  assert.deepEqual(calls.map(c => c.rpc.params.arguments), [
    { workspace_id, depth: 3, mode: 'changes', changed_paths: ['new file.ts', 'old file.ts'] },
    { workspace_id, depth: 6, mode: 'changes', changed_paths: ['new file.ts', 'new.ts', 'old file.ts', 'pending.ts'] },
    { workspace_id, depth: 3, mode: 'impact', file_path: 'pending.ts', symbol_name: 'example' },
  ]);
});
