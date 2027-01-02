import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'scripts/brain-connect.mjs');
const profiles = {
  antigravity: '.gemini/config', 'claude-code': '.claude', codex: '.codex',
  'gemini-cli': '.gemini', cursor: '.cursor', grok: '.grok', windsurf: '.codeium/windsurf',
  copilot: '.copilot', opencode: '.config/opencode', cline: '.cline', continue: '.continue',
};
const registrations = {
  'claude-code': 'settings.json', codex: 'hooks.json', 'gemini-cli': 'settings.json',
  cursor: 'hooks.json', grok: 'config.toml', copilot: 'hooks/brain-hooks.json',
};
const all = [...Object.keys(profiles), 'claude-desktop', 'chatgpt'].join(',');
const text = file => fs.readFileSync(file, 'utf8');
const template = name => text(path.join(root, 'integrations', name));
function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brain installer '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = (...parts) => path.join(home, ...parts);
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), content);
  };
  const run = (...args) => {
    const res = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { HOME: home, USERPROFILE: home, COPILOT_HOME: file('.copilot'), APPDATA: file('AppData/Roaming'),
        PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot,
        BRAIN_API_KEY: 'fake-test-credential', BRAIN_URL: 'http://localhost:12345' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /fake-test-credential|other-secret/);
    return res.stdout;
  };
  return { file, write, run };
}

test('every local profile gets its own current skill, and every registered hook has both scripts', t => {
  const { run, file, write } = sandbox(t);
  write('.claude.json', JSON.stringify({ unrelated: 'other-secret' }));
  run('--agent', all, '--dry-run');
  assert.deepEqual(fs.readdirSync(file()), ['.claude.json']);
  const output = run('--agent', all, '--apply');
  for (const id of ['chatgpt', 'claude-desktop']) assert.ok(output.includes('"' + id + '"'));
  assert.equal(JSON.parse(text(file('.claude.json'))).unrelated, 'other-secret');
  assert.equal(text(file('.agents/skills/brain-memory/SKILL.md')), template('universal-skill.md'));
  for (const [id, dir] of Object.entries(profiles)) {
    const guide = text(file(dir, 'skills/brain-memory/SKILL.md'));
    assert.equal(guide, template(id + '/SKILL.md'));
    assert.ok(guide.includes('"' + id + '"'));
    for (const key of ['code_rename', 'code_get_source', 'impact', 'expected_snapshot_id', 'changed_paths']) {
      assert.ok(guide.includes(key), id + ' missing ' + key);
    }
    if (!(id in registrations)) continue;
    const config = text(file(dir, registrations[id]));
    for (const name of ['user-prompt-submit.mjs', 'stop-reminder.mjs']) {
      assert.equal(text(file(dir, 'hooks/brain', name)), template('claude-code/hooks/' + name).replaceAll('\r\n', '\n'));
      assert.equal(config.split('hooks/brain/' + name).length, 2, id + ' duplicate or absent ' + name);
    }
  }
  const cline = JSON.parse(text(file('.cline/data/settings/cline_mcp_settings.json'))).mcpServers.brain;
  assert.ok(!cline.autoApprove.includes('code_rename'));
  assert.ok(!cline.autoApprove.includes('memory_manage'));
  assert.doesNotMatch(run('--refresh', '--apply'), /\[written\]/);
});

test('refresh updates managed content once, repairs a hook pair and preserves unrelated settings byte for byte', t => {
  const { run, file, write } = sandbox(t);
  const settings = {
    '.codex/config.toml': '[mcp_servers.brain]\nurl = "https://old.example/mcp"\n',
    '.codex/hooks.json': '{"hooks":{"Stop":[]},"unrelated":"other-secret"}',
    '.gemini/settings.json': '{/* client comments */"token":"other-secret"}',
    '.cline/data/settings/cline_mcp_settings.json': '{"mcpServers":{"brain":{"disabled":true,"env":{"BRAIN_API_KEY":"other-secret"}}}}',
    '.claude/CLAUDE.md': 'Local rules only',
  };
  for (const [name, content] of Object.entries(settings)) write(name, content);
  write('.codex/AGENTS.md', 'My preface\n<!-- BRAIN-MEMORY:START -->\nold\n<!-- BRAIN-MEMORY:END -->\nUser footer\n');
  write('.codex/hooks/brain/stop-reminder.mjs', 'old');
  write('.gemini/skills/brain-memory/SKILL.md', 'old');
  run('--refresh');
  assert.equal(text(file('.codex/hooks/brain/stop-reminder.mjs')), 'old');
  assert.match(run('--refresh', '--apply'), /\[written\]/);
  for (const [name, content] of Object.entries(settings)) assert.equal(text(file(name)), content);
  const md = text(file('.codex/AGENTS.md'));
  assert.ok(md.startsWith('My preface\n') && md.endsWith('User footer\n'));
  assert.equal(md.split('BRAIN-MEMORY:START').length, 2);
  assert.match(md, /code_rename/);
  assert.ok(fs.existsSync(file('.codex/hooks/brain/user-prompt-submit.mjs')));
  assert.ok(fs.existsSync(file('.cline/skills/brain-memory/SKILL.md')));
  assert.ok(!fs.existsSync(file('.claude/skills')));
  assert.ok(!fs.existsSync(file('.gemini/config')));
  assert.doesNotMatch(run('--refresh', '--apply'), /\[written\]/);
  assert.equal(fs.readdirSync(file('.codex')).filter(s => s.startsWith('AGENTS.md.bak.')).length, 1);
});

test('refresh on an unconfigured host creates nothing', t => {
  const { run, file } = sandbox(t);
  run('--refresh', '--apply');
  assert.deepEqual(fs.readdirSync(file()), []);
});
