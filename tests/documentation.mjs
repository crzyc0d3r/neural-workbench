// Run with node --test tests/documentation.mjs. This stays offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = name => readFileSync(join(root, name), 'utf8');
const paths = ['README.md', 'CONTRIBUTING.md', 'cloudflared/README.md'];
for (const file of readdirSync(join(root, 'benchmarks'))) {
  if (file.endsWith('.md')) paths.push(join('benchmarks', file));
}
for (const base of ['docs', 'examples', 'integrations']) {
  for (const file of readdirSync(join(root, base), {recursive: true})) {
    if (/\.mdc?$/.test(file)) paths.push(join(base, file));
  }
}
const documents = new Map(paths.map(name => [name, read(name)]));

test('local Markdown links, section names and screenshot references', () => {
  const headings = new Map();
  const prose = new Map();
  for (const [name, text] of documents) {
    const body = text.replace(/```[\s\S]*?```/g, '');
    prose.set(name, body);
    const anchors = new Set();
    for (const [, label] of body.matchAll(/^#{1,6} (.+)$/gm)) {
      const slug = label.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-');
      let anchor = slug;
      for (let i = 1; anchors.has(anchor); i++) anchor = slug + '-' + i;
      anchors.add(anchor);
    }
    headings.set(name, anchors);
  }
  const errors = [];
  const referenced = new Set();
  for (const [name, text] of prose) {
    const links = [...text.matchAll(/\]\(([^\s)]+)\)/g),
      ...text.matchAll(/<(?:img|source)\b[^>]*\s(?:src|srcset)="([^"]+)"/g)];
    for (const [, href] of links) {
      if (/^[a-z][a-z\d+.-]*:/i.test(href)) continue;
      const [file, anchor] = href.split('#');
      const target = file ? relative(root, resolve(root, dirname(name), decodeURIComponent(file))) : name;
      referenced.add(target);
      if (target.startsWith('..') || !existsSync(join(root, target))) errors.push(name + ' → ' + href);
      else if (anchor && headings.has(target) && !headings.get(target).has(decodeURIComponent(anchor))) errors.push(name + ' → ' + href);
    }
  }
  for (const name of readdirSync(join(root, 'docs/screens'), {recursive: true})) {
    if (name.endsWith('.png') && !referenced.has(join('docs/screens', name))) errors.push('Unused screenshot ' + name);
  }
  assert.deepEqual(errors, []);
});

test('gallery includes matching light and dark PNGs for every screen', () => {
  const pngs = folder => readdirSync(join(root, folder)).filter(f => f.endsWith('.png')).sort();
  const screens = pngs('docs/screens');
  assert.ok(screens.length >= 11);
  assert.deepEqual(pngs('docs/screens/light'), screens);
  for (const file of screens) {
    for (const prefix of ['screens/', 'screens/light/']) {
      const path = prefix + file;
      assert.ok(documents.get('docs/gallery.md').includes('](' + path + ')'), path);
      const bytes = readFileSync(join(root, 'docs', path));
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', path);
      assert.ok(bytes.readUInt32BE(16) >= 1200 && bytes.readUInt32BE(20) >= 760, path);
    }
  }
});

test('migration plan navigation, release gates and local-only operation', () => {
  const plan = read('docs/upgrade-plan.html');
  const ids = [...plan.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(ids.length, new Set(ids).size);
  for (const [, target] of plan.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(target), target);
  const groups = [...plan.matchAll(/<input type="checkbox" id="c(\d)(\d)"/g)]
    .map(([, scope, gate]) => scope + gate);
  assert.deepEqual(groups, ['00', '01', '02', '03', '10', '11', '12', '13',
    '20', '21', '22', '23', '30', '31', '32', '33']);
  for (const target of ['scope', 'kind', 'candidate', 'fallback', 'unresolved', 'evidenceRef']) {
    assert.ok(ids.includes(target), 'Missing rehearsal record field ' + target);
  }
  for (const phase of ['A0', 'A1', 'A2', 'A3', 'A4', 'A5']) {
    assert.ok(plan.includes('<tr><td>' + phase + ' · '), 'Missing writer phase ' + phase);
  }
  assert.match(plan, /authorization:\s*false/);
  assert.doesNotMatch(plan, /release:\s*['"]681a9e9['"]/);
  assert.doesNotMatch(plan, /<script[^>]*src=|<iframe\b|<form\b|\bfetch\(|XMLHttpRequest|WebSocket\(/);
  assert.doesNotMatch(plan, /Private deployment snapshot|Private copy · Proposed rollout/);
});

test('JSON examples parse and code blocks close', () => {
  for (const [name, text] of documents) {
    assert.equal([...text.matchAll(/^\s*```/gm)].length % 2, 0, name);
    for (const [, code] of text.matchAll(/```json\s*\n([\s\S]*?)```/g)) {
      assert.doesNotThrow(() => JSON.parse(code), name + ' JSON example');
    }
  }
});

test('API reference lists every explicit method and path in the Axum router', () => {
  const reference = documents.get('docs/reference.md');
  const listed = new Set();
  for (const [, methods, path] of reference.matchAll(/`([A-Z/]+) (\/[^?` ]+)/g)) {
    for (const method of methods.split('/')) listed.add(method + ' ' + path);
  }
  const routes = new Set();
  const router = read('backend/src/main.rs');
  for (const [, path, chain] of router.matchAll(/\.route\(\s*"([^"]+)",\s*([\s\S]*?)(?=\n\s*\.(?:route|layer|merge|with_state)\(|;)/g)) {
    for (const [, method] of chain.matchAll(/\b(get|post|patch|delete|put)\(/g)) {
      routes.add(method.toUpperCase() + ' ' + path);
    }
  }
  assert.ok(routes.has('GET /api/health') && routes.has('POST /mcp'), 'Check the router parser');
  assert.deepEqual([...routes].filter(route => !listed.has(route)), []);
});

test('MCP guide covers all tool names and graph modes checked by discovery', () => {
  const check = read('scripts/check-brain.mjs');
  const guide = documents.get('docs/mcp-protocol.md');
  for (const section of ['tools', 'modes']) {
    const names = check.split('const ' + section + ' = [')[1].split(']')[0];
    const values = [...names.matchAll(/'([a-z_]+)'/g)].map(match => match[1]);
    assert.ok(values.length > 0);
    for (const name of values) assert.ok(guide.includes('`' + name + '`'), name);
  }
});
