// Run with node --test tests/rename.mjs after installing frontend dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const script = name => readFileSync(new URL('../backend/src/rename.' + name, import.meta.url), 'utf8');
const compiler = process.env.BRAIN_TYPESCRIPT_LIB ||
  fileURLToPath(new URL('../frontend/node_modules/typescript/lib/typescript.js', import.meta.url));

function plan(files, new_name = 'fresh', parameters = {}) {
  const target = { name: 'old', kind: 'function', path: Object.keys(files)[0], line: 1, ...parameters };
  const [program, ...args] = target.path.endsWith('.py')
    ? ['python3', '-ISB', '-c', script('py')]
    : [process.execPath, '-e', script('cjs'), compiler];
  const res = spawnSync(program, args, {
    encoding: 'utf8', timeout: 10000, input: JSON.stringify({ files, target, new_name }),
  });
  assert.equal(res.status, 0, res.stderr);
  const result = JSON.parse(res.stdout);
  if (result.error) return result;
  const output = { ...files };
  for (const { path, edits } of result.files) {
    let text = Buffer.from(files[path]);
    for (const { start, after } of edits.reverse()) {
      assert.equal(text.subarray(start, start + target.name.length).toString(), target.name);
      text = Buffer.concat([text.subarray(0, start), Buffer.from(after), text.subarray(start + target.name.length)]);
    }
    output[path] = text.toString();
  }
  return { output };
}

test('TypeScript renames imports and references but preserves aliases, shadows, literal text and keys', () => {
  const sources = {
    'src/lib.ts': 'export function old() { return 1; }\nconst methods = { old };',
    'src/use.ts': "import { old as run } from './lib'; run();",
    'src/other.ts': 'export function old() {}\nold();',
    'ui/app.tsx': "import { old } from '../src/lib';\nconst label = '🐝 old'; old(); // old\nfunction f(old: any) { old(); }",
    'cli.ts': "import * as api from './src/lib'; api.old();",
  };
  assert.deepEqual(plan(sources).output, {
    ...sources,
    'src/lib.ts': 'export function fresh() { return 1; }\nconst methods = { old: fresh };',
    'src/use.ts': "import { fresh as run } from './lib'; run();",
    'ui/app.tsx': "import { fresh } from '../src/lib';\nconst label = '🐝 old'; fresh(); // old\nfunction f(old: any) { old(); }",
    'cli.ts': "import * as api from './src/lib'; api.fresh();",
  });
});

test('JS references resolve a synced path alias without loading plugins or external files', () => {
  const result = plan({
    'src/actions.js': 'export const old = () => 1;',
    'ui/page.jsx': "import {old} from '@/actions'; export const view = () => <span>{old()}</span>;",
    'jsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
  });
  assert.equal(result.output?.['ui/page.jsx'], "import {fresh} from '@/actions'; export const view = () => <span>{fresh()}</span>;");
});

test('TypeScript class methods are specific to the receiver', () => {
  const classes = 'class A {\n old() {return 1}\n run() { this.old() }\n}\nnew A().old();\nconst b = {old() {}}; b.old();';
  const result = plan({ 'a.ts': classes }, 'fresh', { kind: 'method', line: 2 });
  assert.equal(result.output?.['a.ts'], classes.replace('old', 'fresh').replace('this.old', 'this.fresh').replace('A().old', 'A().fresh'));
});

test('TypeScript rejects duplicate declarations, keywords and captures at call sites', () => {
  const mod = 'export function old() {}';
  assert.match(plan({ 'a.ts': mod + '\nfunction fresh() {}' }).error, /conflict/);
  assert.match(plan({ 'a.ts': mod }, 'class').error, /identifier/);
  assert.match(plan({
    'a.ts': mod, 'b.ts': "import {old} from './a'; function b(fresh: any) {old()}",
  }).error, /conflict/);
});

test('Python traces imports, re-exports and aliases, including UTF-8 and CRLF spans', () => {
  const sources = {
    'src/task/engine.py': 'def old(n):\r\n    return old(n - 1) if n else 0\r\n',
    'src/task/__init__.py': 'from .engine import old',
    'src/main.py': "from task import old\nprint('old 🐝', old(1)) # old\ndef other(old): return old(1)",
    'src/cli.py': 'from task.engine import old as run\nrun(2)',
    'src/check.py': 'import task.engine as app\napp.old(1)',
    'src/other.py': 'def old(n): return n\nold(1)',
  };
  assert.deepEqual(plan(sources).output, {
    ...sources,
    'src/task/engine.py': 'def fresh(n):\r\n    return fresh(n - 1) if n else 0\r\n',
    'src/task/__init__.py': 'from .engine import fresh',
    'src/main.py': "from task import fresh\nprint('old 🐝', fresh(1)) # old\ndef other(old): return old(1)",
    'src/cli.py': 'from task.engine import fresh as run\nrun(2)',
    'src/check.py': 'import task.engine as app\napp.fresh(1)',
  });
});

test('Python binds comprehension variables, closures, defaults, lambdas and format expressions', () => {
  const functions = [
    'async def old(): return 3',
    'def outer(v=old):',
    '    def inner(): return old()',
    '    return [old() for old in callbacks], lambda old: old()',
    'msg = f"old {old()}"',
  ];
  const result = plan({ 'f.py': functions.join('\n') });
  assert.deepEqual(result.output?.['f.py'].split('\n'), [
    'async def fresh(): return 3',
    'def outer(v=fresh):',
    '    def inner(): return fresh()',
    '    return [old() for old in callbacks], lambda old: old()',
    'msg = f"old {fresh()}"',
  ]);
});

test('Python methods follow resolvable receivers only', () => {
  const result = plan({
    'a.py': 'class Cart:\n    def old(self): return 1\n    def cost(self): return self.old()\n',
    'b.py': 'from a import Cart\ncart = Cart()\ncart.old()\ndef cost(c: Cart): return c.old()\nother.old()',
  }, 'fresh', { kind: 'method', line: 2 });
  assert.equal(result.output?.['a.py'], 'class Cart:\n    def fresh(self): return 1\n    def cost(self): return self.fresh()\n');
  assert.equal(result.output?.['b.py'], 'from a import Cart\ncart = Cart()\ncart.fresh()\ndef cost(c: Cart): return c.fresh()\nother.old()');
});

test('Python rejects invalid identifiers, ambiguous rebindings, wildcard imports and capture', () => {
  const mod = 'def old(): pass\n';
  assert.match(plan({ 'a.py': mod }, 'class').error, /identifier/);
  assert.match(plan({ 'a.py': mod + 'old = 3' }).error, /more than once/);
  assert.match(plan({ 'a.py': mod, 'b.py': 'from a import *' }).error, /wildcard/);
  assert.match(plan({ 'a.py': mod + 'def f(fresh): return old()' }).error, /conflict/);
});
