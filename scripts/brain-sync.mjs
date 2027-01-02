#!/usr/bin/env node
/**
 * Brain Workspace Sync CLI (R1)
 *
 * Sync uncommitted code snapshots across machines
 * without git commits, manage projects & workspaces, and query the Brain code graph.
 *
 * Zero external npm dependencies (Node 22 ESM).
 */

import { execFileSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  '.next',
  '.cache',
  'build',
  '__pycache__',
  '.venv',
  'venv',
]);

function printUsage() {
  console.log(`Usage: brain-sync.mjs <command> [options]

Global options:
  --url <url>          Brain server URL (default: $BRAIN_URL or http://127.0.0.1:8787)
  --api-key <key>      Bearer API key (default: $BRAIN_API_KEY)
  --json               Print raw JSON output

Commands:
  project create --name <name> [--slug <slug>] [--repo-url <url>] [--description <text>]
  project list

  workspace init --project <id|slug> --name <name> [--machine <hostname>] [--path <dir>] [--branch <branch>] [--base-commit <sha>]
  workspace list [--project <id|slug>] [--machine <hostname>]

  push --workspace <id> [--path <dir>] [--message <msg>] [--all] [--dry-run]
  pull --workspace <id> [--from-workspace <source_id>] [--path <dir>] [--snapshot <snapshot_id>] [--since <snapshot_id>] [--prefix <path>] [--sync] [--dry-run]
  blob put --workspace <id> --file <local-file> [--as <relative-path>] [--expected-snapshot <id>] [--dry-run]
  blob get --workspace <id> --path <relative-path> --out <local-file> [--snapshot <id>] [--force] [--dry-run]
  impact --workspace <id> [--path <git-dir>] [--staged] [--since <git-revision>] [--depth 1..12]
  impact --workspace <id> [--symbol <name> [--file <path>] | --file <path> | --node <uuid> | --snapshot [base-id]]
  source --workspace <id> --file <local-file> [--as <relative-source-path>]
  query --workspace <id> --q <term> [--language <lang>] [--kind <kind>] [--limit <n>]

Push includes binary files up to 64 MiB each. Use --dry-run to review sizes and deletions.
Outside Git or with --all it replaces the snapshot and can upload ignored files, including secrets.
Blob put stores original bytes in a new incremental snapshot. Use source for text extraction.
Blob get verifies SHA-256 and refuses to replace an existing file unless given --force.
`);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function getBaseUrl(flags) {
  const raw =
    (typeof flags.url === 'string' && flags.url) ||
    process.env.BRAIN_URL ||
    'http://127.0.0.1:8787';
  return raw.replace(/\/+$/, '');
}

function getApiKey(flags) {
  if (typeof flags['api-key'] === 'string' && flags['api-key']) {
    return flags['api-key'];
  }
  return process.env.BRAIN_API_KEY || '';
}

async function apiResponse(baseUrl, apiKey, endpoint, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (apiKey && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${apiKey}`);
  }
  const res = await fetch(`${baseUrl}${endpoint}`, {
    ...options,
    headers,
    redirect: 'error',
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try {
      const body = JSON.parse(text);
      msg = body?.error || body?.message || text;
    } catch { /* plain HTTP error */ }
    throw new Error(`${options.method || 'GET'} ${endpoint} failed (${res.status}): ${String(msg).slice(0, 500)}`);
  }
  return res;
}

async function apiRequest(baseUrl, apiKey, endpoint, options) {
  const res = await apiResponse(baseUrl, apiKey, endpoint, options);
  if (res.status === 204) return null;
  return res.json();
}

async function resolveProjectId(baseUrl, apiKey, idOrSlug) {
  if (!idOrSlug || typeof idOrSlug !== 'string') {
    throw new Error('--project <id|slug> is required');
  }
  if (UUID_RE.test(idOrSlug.trim())) {
    return idOrSlug.trim();
  }
  const res = await apiRequest(baseUrl, apiKey, '/api/projects');
  const projects = Array.isArray(res) ? res : res?.projects || [];
  const target = idOrSlug.trim().toLowerCase();
  const found = projects.find(
    (p) => p.slug?.toLowerCase() === target || p.name?.toLowerCase() === target,
  );
  if (!found) {
    throw new Error(`Project '${idOrSlug}' not found`);
  }
  return found.id;
}

function toPosixRel(relPath) {
  return relPath.split(path.sep).join('/');
}

function shouldSkipRelPath(relPosix) {
  const parts = relPosix.split('/');
  return parts.some((seg) => SKIP_DIRS.has(seg));
}

function relativeFile(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\\\0]|^[a-z]:/i.test(value) ||
      value.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git' ||
        (process.platform === 'win32' && /:|[. ]$/.test(part)))) {
    throw new Error('Unsafe workspace path: ' + JSON.stringify(value));
  }
  return value;
}

// Reject symlinks at every existing component, including the final file. A
// string-prefix check alone allows a checkout symlink to redirect writes.
function ensureSafeChildPath(root, name) {
  let current = root;
  const parts = relativeFile(name).split('/');
  for (const part of parts) {
    const parent = fs.lstatSync(current, { throwIfNoEntry: false });
    if (parent && !parent.isDirectory()) throw new Error('Unsafe directory or symlink: ' + current);
    current = path.join(current, part);
  }
  const file = fs.lstatSync(current, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error('Refusing symlink or non-file: ' + current);
  return current;
}

function checkSize(size, name) {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) {
    throw new Error('Invalid size or exceeds 64 MiB per file: ' + name);
  }
}

function readLocalFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error('Refusing symlink or non-file: ' + file);
  checkSize(stat.size, file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const data = fs.readFileSync(fd);
    if (data.length !== stat.size) throw new Error('File changed while reading: ' + file);
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

function readPushFile(rootDir, relPosix, changeKind = 'modified') {
  const data = readLocalFile(ensureSafeChildPath(rootDir, relPosix));
  const encoding = data.includes(0) || !isUtf8(data) ? 'base64' : 'utf8';
  return {
    path: relPosix,
    content: data.toString(encoding),
    encoding,
    change_kind: changeKind,
  };
}

function walkAllFiles(rootDir, currentDir = rootDir, out = []) {
  for (const ent of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(currentDir, ent.name);
    if (ent.isDirectory()) walkAllFiles(rootDir, full, out);
    else out.push(readPushFile(rootDir, toPosixRel(path.relative(rootDir, full))));
  }
  return out;
}

function tryGitInfo(dir) {
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
  });
  try {
    if (git('rev-parse', '--is-inside-work-tree').trim() !== 'true') {
      throw new Error('Not a Git work tree.');
    }
  } catch (error) {
    // A Git failure inside a checkout must not trigger a full replacement.
    for (let at = dir; ; at = path.dirname(at)) {
      if (fs.lstatSync(path.join(at, '.git'), { throwIfNoEntry: false })) throw error;
      if (path.dirname(at) === at) return null;
    }
  }

  const branch = git('branch', '--show-current').trim();
  let baseCommit;
  try { baseCommit = git('rev-parse', '--short', 'HEAD').trim(); } catch { /* Unborn branch */ }
  const prefix = git('rev-parse', '--show-prefix').replace(/\r?\n$/, '');
  // Porcelain v1 reports repo-relative names even with a subdirectory pathspec.
  // Splitting moves into delete/add handles both sides of a directory boundary.
  const status = git('status', '--porcelain=v1', '--no-renames', '-z', '-uall', '--', '.');
  const files = [];
  const deleted = new Set();
  for (const entry of status.split('\0')) {
    if (!entry) continue;
    const name = entry.slice(3);
    if (!name.startsWith(prefix)) throw new Error('Git path outside selected directory: ' + name);
    const rel = relativeFile(name.slice(prefix.length));
    if (shouldSkipRelPath(rel)) continue;
    const xy = entry.slice(0, 2);
    if (xy.includes('D')) {
      deleted.add(rel);
    } else {
      deleted.delete(rel);
      files.push(readPushFile(dir, rel, xy === '??' || xy[0] === 'A' ? 'added' : 'modified'));
    }
  }
  return { branch, baseCommit, files, deletedPaths: [...deleted] };
}

// Compute paths only. The local diff and untracked file contents never leave this process.
function gitImpactPaths(directory, flags) {
  const git = (...args) => execFileSync('git', args, {
    cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
  });
  try {
    if (git('rev-parse', '--is-inside-work-tree').trim() !== 'true') throw new Error();
  } catch {
    throw new Error('Choose a Git checkout with --path or supply --file, --symbol, --node or --snapshot.');
  }
  const names = new Set();
  function collect(raw) {
    for (const file of raw.split('\0')) {
      if (file && !shouldSkipRelPath(file)) names.add(file);
    }
  }
  let base;
  if (flags.since) {
    if (typeof flags.since !== 'string') throw new Error('--since requires a Git revision.');
    base = git('rev-parse', '--verify', '--end-of-options', flags.since + '^{commit}').trim();
  } else {
    try { base = git('rev-parse', '--verify', 'HEAD').trim(); } catch { /* Unborn branch */ }
  }
  // Show both sides of a move so the old path still reaches its callers.
  if (base) collect(git('diff', '--no-renames', '--name-only', '--relative', '-z', ...(flags.staged ? ['--cached'] : []), base, '--', '.'));
  else collect(git('ls-files', '-z', '--cached', '--', '.'));
  if (!flags.staged) collect(git('ls-files', '-z', '--others', '--exclude-standard', '--', '.'));
  return [...names].sort();
}

async function impact(baseUrl, apiKey, flags) {
  if (typeof flags.workspace !== 'string' || !UUID_RE.test(flags.workspace)) throw new Error('--workspace <uuid> is required.');
  const depth = Number(flags.depth ?? 3);
  if (!Number.isInteger(depth) || depth < 1 || depth > 12) throw new Error('Use --depth 1 through 12.');
  const args = { workspace_id: flags.workspace, depth, mode: 'changes' };
  const selectors = ['node', 'file', 'symbol', 'snapshot'].filter(k => flags[k]);
  if (selectors.length && (flags.since || flags.staged)) throw new Error('Use --since and --staged only with a local checkout.');
  if (selectors.length > 1 && !(selectors.length === 2 && flags.file && flags.symbol)) throw new Error('Choose one target or combine --symbol and --file.');
  for (const key of selectors) {
    if (key !== 'snapshot' && typeof flags[key] !== 'string') throw new Error('--' + key + ' needs a value.');
  }
  if (flags.snapshot) {
    if (typeof flags.snapshot === 'string') args.base_id = flags.snapshot;
  } else if (selectors.length) {
    args.mode = 'impact';
    args.node_id = flags.node;
    args.file_path = flags.file;
    args.symbol_name = flags.symbol;
  } else {
    args.changed_paths = gitImpactPaths(path.resolve(flags.path || '.'), flags);
    if (!args.changed_paths.length) {
      console.log(flags.json ? JSON.stringify({ workspace_id: args.workspace_id, changed_paths: [], impact: null }) : 'No changed paths in this checkout.');
      return;
    }
  }
  const res = await apiRequest(baseUrl, apiKey, '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'code_graph_query', arguments: args } }),
  });
  if (res?.error || res?.result?.isError) throw new Error(res.error?.message || res.result?.content?.[0]?.text || 'Impact query failed.');
  const data = res?.result?.structuredContent;
  if (!data || !('impact' in data)) throw new Error('Server does not support impact analysis. Update Brain and try again.');
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const report = data.impact;
  if (!report) throw new Error('No unique match. Narrow the selection with --file or --node, or request --json to see matches.');
  console.log('Impact · ' + report.risk.toUpperCase() + ' · ' + (data.snapshot_id || 'no synced snapshot'));
  if (args.changed_paths) console.log('Projected from ' + args.changed_paths.length + ' Git paths against the synced graph.');
  const files = n => n === 1 ? 'file' : 'files';
  console.log(report.direct + ' direct · ' + report.transitive + ' indirect · ' +
    report.files + ' affected ' + files(report.files) + ' · ' + report.test_count + ' test ' + files(report.test_count));
  for (const reason of report.reasons) console.log('  ' + reason);
  for (const n of data.nodes) {
    if (n.depth !== 0) console.log('  [' + n.depth + '] ' + n.path + (n.line ? ':' + n.line + ' ' + n.name : ''));
  }
  for (const n of report.tests) console.log('  Test · ' + n.path);
  for (const name of report.unmatched_paths) console.log('  Unindexed · ' + name);
  if (data.truncated || report.depth_limited) console.log('Partial results. Check traversal depth and graph limits.');
}

const sha256 = data => createHash('sha256').update(data).digest('hex');

function checkHash(hash, name) {
  if (!/^[a-f0-9]{64}$/i.test(hash)) throw new Error('Missing or invalid SHA-256 for ' + name);
}

function verifyBytes(data, file) {
  checkSize(data.length, file.path);
  if (file.byte_size != null && file.byte_size !== data.length) {
    throw new Error('Byte count mismatch for ' + file.path);
  }
  checkHash(file.blob_hash, file.path);
  if (sha256(data) !== file.blob_hash.toLowerCase()) throw new Error('SHA-256 mismatch for ' + file.path);
  return data;
}

// Older servers ignore metadata_only and may omit encoding. Some plain text
// looks like base64. Resolve the ambiguity with the stored hash, never a guess.
function inlineBytes(file) {
  let encoding = file.encoding;
  if (encoding == null) {
    const text = Buffer.from(file.content, 'utf8');
    if (sha256(text) === file.blob_hash) return verifyBytes(text, file);
    encoding = 'base64';
  }
  if (!['utf8', 'base64'].includes(encoding)) throw new Error('Unknown encoding for ' + file.path);
  const data = Buffer.from(file.content, encoding);
  if (encoding === 'base64' && data.toString('base64') !== file.content) {
    throw new Error('Invalid base64 for ' + file.path);
  }
  return verifyBytes(data, file);
}

async function downloadBlob(baseUrl, apiKey, workspace, name, snapshot, metadata) {
  const params = new URLSearchParams({ path: name });
  if (snapshot) params.set('snapshot_id', snapshot);
  const res = await apiResponse(baseUrl, apiKey, '/api/workspaces/' + workspace + '/blob?' + params);
  const header = res.headers.get('x-blob-hash') ?? res.headers.get('etag')?.replace(/^"|"$/g, '');
  const hash = metadata?.blob_hash ?? header;
  checkHash(hash, name);
  if (header && header !== hash) throw new Error('Snapshot SHA-256 mismatch for ' + name);
  if (res.headers.has('content-length')) checkSize(Number(res.headers.get('content-length')), name);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    checkSize(size, name);
    chunks.push(chunk);
  }
  return verifyBytes(Buffer.concat(chunks, size), { path: name, blob_hash: hash, byte_size: metadata?.byte_size });
}

function option(flags, key, fallback) {
  const value = flags[key] ?? fallback;
  if (typeof value !== 'string' || !value.trim()) throw new Error('--' + key + ' requires a value.');
  return value;
}

function uuid(flags, key) {
  const id = option(flags, key);
  if (!UUID_RE.test(id)) throw new Error('--' + key + ' requires a UUID.');
  return id.toLowerCase();
}

function printResult(result) {
  console.log(JSON.stringify(result, null, 2));
}

function warnUpload(bytes, binaries, incremental) {
  if (!incremental) console.error('Full snapshot replacement. This scan includes ignored files. Check for secrets with --dry-run.');
  if (binaries || bytes > 2 * 1024 * 1024) {
    console.error('Upload includes ' + binaries + ' binary files, ' + bytes + ' bytes total. Review with --dry-run.');
  }
}

async function push(baseUrl, apiKey, flags) {
  const workspace = uuid(flags, 'workspace');
  const dir = path.resolve(option(flags, 'path', '.'));
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Choose a directory, not a symlink.');
  const git = flags.all ? null : tryGitInfo(dir);
  const files = git?.files ?? walkAllFiles(dir);
  const deleted_paths = git?.deletedPaths ?? [];
  const summary = files.map(({ path, encoding, content }) => ({
    path, byte_size: Buffer.byteLength(content, encoding), is_binary: encoding === 'base64',
  }));
  const total = summary.reduce((n, f) => n + f.byte_size, 0);
  const binary = summary.filter(f => f.is_binary).length;
  const incremental = Boolean(git);
  warnUpload(total, binary, incremental);
  if (flags['dry-run']) {
    return printResult({ workspace_id: workspace, dry_run: true, incremental, byte_size: total,
      binary_files: binary, files: summary, deleted_paths });
  }
  const body = {
    machine_name: option(flags, 'machine', os.hostname()),
    branch: git?.branch,
    base_commit: git?.baseCommit,
    message: typeof flags.message === 'string' ? flags.message : '',
    incremental, files, deleted_paths,
  };
  printResult(await apiRequest(baseUrl, apiKey, '/api/workspaces/' + workspace + '/push', {
    method: 'POST', body: JSON.stringify(body),
  }));
}

async function pull(baseUrl, apiKey, flags) {
  const workspace = uuid(flags, 'workspace');
  const dir = path.resolve(option(flags, 'path', '.'));
  const from = flags['from-workspace'] == null ? null : uuid(flags, 'from-workspace');
  if (flags.sync && !from) throw new Error('--sync requires --from-workspace.');
  const dry = Boolean(flags['dry-run']);
  const params = new URLSearchParams({ metadata_only: 'true' });
  if (flags.snapshot != null) params.set('snapshot_id', uuid(flags, 'snapshot'));
  if (flags.since != null) params.set('since_snapshot_id', uuid(flags, 'since'));
  if (flags.prefix != null) params.set('path_prefix', option(flags, 'prefix'));
  const endpoint = '/api/workspaces/' + workspace;
  if (from && flags.sync && !dry) {
    await apiRequest(baseUrl, apiKey, endpoint + '/sync-from/' + from, { method: 'POST' });
  } else if (from) {
    params.set('source_workspace_id', from);
  }

  const response = await apiRequest(baseUrl, apiKey, endpoint + '/pull?' + params);
  const source = params.get('source_workspace_id') || workspace;
  const snapshot = response.snapshot?.id;
  if ((response.source_workspace_id && response.source_workspace_id !== source) ||
      (flags.snapshot && params.get('snapshot_id') !== snapshot)) throw new Error('Unexpected workspace or snapshot in pull response.');
  const files = response.files.filter(file => !file.is_deleted);
  const deletions = response.deleted_paths ?? [];
  const targets = new Set();
  for (const name of [...files.map(f => f.path), ...deletions]) {
    const target = ensureSafeChildPath(dir, name);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (targets.has(key)) throw new Error('Duplicate pull path: ' + name);
    targets.add(key);
  }
  for (const file of files) {
    checkHash(file.blob_hash, file.path);
    if (file.byte_size != null) checkSize(file.byte_size, file.path);
    if (file.content == null && !UUID_RE.test(snapshot)) throw new Error('Missing snapshot ID in pull metadata.');
  }

  let deleted = 0;
  if (!dry) {
    fs.mkdirSync(dir, { recursive: true });
    // Verify the entire batch before replacing any checkout file or applying
    // deletions. Use the reported snapshot even for a pull of the current head.
    const stage = fs.mkdtempSync(path.join(dir, '.brain-pull-'));
    try {
      for (const [index, file] of files.entries()) {
        const data = file.content == null
          ? await downloadBlob(baseUrl, apiKey, source, file.path, snapshot, file)
          : inlineBytes(file);
        fs.writeFileSync(path.join(stage, String(index)), data, { flag: 'wx' });
      }
      for (const [index, file] of files.entries()) {
        const target = ensureSafeChildPath(dir, file.path);
        const temp = path.join(stage, String(index));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const existing = fs.lstatSync(target, { throwIfNoEntry: false });
        if (existing) fs.chmodSync(temp, existing.mode & 0o777);
        fs.renameSync(temp, target);
      }
      for (const name of deletions) {
        const target = ensureSafeChildPath(dir, name);
        if (fs.existsSync(target)) {
          fs.unlinkSync(target);
          deleted++;
        }
      }
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  printResult({
    workspace_id: workspace, source_workspace_id: source, snapshot_id: snapshot ?? null, dry_run: dry,
    files_pulled: files.length, files_written: dry ? 0 : files.length, files_deleted: deleted,
    ...(dry && { files: files.map(({ path, byte_size, is_binary }) => ({ path, byte_size, is_binary })),
      deleted_paths: deletions }),
  });
}

async function blob(baseUrl, apiKey, flags, action) {
  if (!['get', 'put'].includes(action)) throw new Error('Use blob put or blob get.');
  const allowed = new Set(['url', 'api-key', 'workspace', 'json', 'dry-run',
    ...(action === 'put' ? ['file', 'as', 'expected-snapshot'] : ['path', 'out', 'snapshot', 'force'])]);
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) throw new Error('Unknown option for blob ' + action + ': --' + key);
  }
  const workspace = uuid(flags, 'workspace');
  const dry = Boolean(flags['dry-run']);
  const endpoint = '/api/workspaces/' + workspace;
  if (action === 'put') {
    const file = option(flags, 'file');
    const name = relativeFile(option(flags, 'as', path.basename(file)));
    const params = new URLSearchParams({ path: name });
    if (flags['expected-snapshot'] != null) params.set('expected_snapshot_id', uuid(flags, 'expected-snapshot'));
    const data = readLocalFile(file);
    const hash = sha256(data);
    warnUpload(data.length, Number(data.includes(0) || !isUtf8(data)), true);
    const report = { workspace_id: workspace, path: name, byte_size: data.length, blob_hash: hash, dry_run: dry };
    if (dry) return printResult(report);
    const result = await apiRequest(baseUrl, apiKey, endpoint + '/blob?' + params, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: data,
    });
    if (result?.blob_hash !== hash) throw new Error('Upload SHA-256 mismatch. Inspect the workspace before retrying.');
    return printResult({ ...report, snapshot_id: result.snapshot?.id });
  }
  const name = relativeFile(option(flags, 'path'));
  const target = path.resolve(option(flags, 'out'));
  const snapshot = flags.snapshot == null ? null : uuid(flags, 'snapshot');
  const dir = path.dirname(target);
  const output = ensureSafeChildPath(dir, path.basename(target));
  if (fs.existsSync(output) && flags.force !== true) throw new Error('Output exists. Use --force to replace ' + output);
  if (dry) {
    const params = new URLSearchParams({ metadata_only: 'true', path_prefix: name });
    if (snapshot) params.set('snapshot_id', snapshot);
    const response = await apiRequest(baseUrl, apiKey, endpoint + '/pull?' + params);
    const file = response.files.find(f => f.path === name && !f.is_deleted);
    if (!file) throw new Error('File missing from snapshot: ' + name);
    checkHash(file.blob_hash, name);
    return printResult({ path: name, out: output, dry_run: true, byte_size: file.byte_size,
      blob_hash: file.blob_hash, snapshot_id: response.snapshot?.id });
  }
  const data = await downloadBlob(baseUrl, apiKey, workspace, name, snapshot);
  fs.mkdirSync(dir, { recursive: true });
  if (flags.force === true) {
    const stage = fs.mkdtempSync(path.join(dir, '.brain-get-'));
    try {
      const temp = path.join(stage, 'blob');
      fs.writeFileSync(temp, data);
      const existing = fs.lstatSync(output, { throwIfNoEntry: false });
      if (existing) fs.chmodSync(temp, existing.mode & 0o777);
      fs.renameSync(temp, output);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  } else {
    fs.writeFileSync(output, data, { flag: 'wx' });
  }
  printResult({ workspace_id: workspace, path: name, out: output, dry_run: false,
    byte_size: data.length, blob_hash: sha256(data) });
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || positionals.length === 0) {
    printUsage();
    process.exit(0);
  }

  const baseUrl = getBaseUrl(flags);
  const apiKey = getApiKey(flags);
  const cmd = positionals[0];
  const sub = positionals[1];

  if (cmd === 'project' && sub === 'create') {
    const name = typeof flags.name === 'string' ? flags.name : '';
    if (!name.trim()) throw new Error('--name is required');
    const res = await apiRequest(baseUrl, apiKey, '/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        name,
        slug: typeof flags.slug === 'string' ? flags.slug : undefined,
        description: typeof flags.description === 'string' ? flags.description : undefined,
        repo_url: typeof flags['repo-url'] === 'string' ? flags['repo-url'] : undefined,
        default_branch:
          typeof flags['default-branch'] === 'string' ? flags['default-branch'] : undefined,
      }),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'project' && sub === 'list') {
    const res = await apiRequest(baseUrl, apiKey, '/api/projects');
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'workspace' && sub === 'init') {
    const projectId = await resolveProjectId(baseUrl, apiKey, flags.project);
    const name = typeof flags.name === 'string' ? flags.name : '';
    if (!name.trim()) throw new Error('--name is required');
    const machine =
      typeof flags.machine === 'string' && flags.machine.trim()
        ? flags.machine.trim()
        : os.hostname();
    const localPath = typeof flags.path === 'string' ? path.resolve(flags.path) : process.cwd();
    const res = await apiRequest(
      baseUrl,
      apiKey,
      `/api/projects/${encodeURIComponent(projectId)}/workspaces`,
      {
        method: 'POST',
        body: JSON.stringify({
          name,
          machine_name: machine,
          local_path: localPath,
          branch: typeof flags.branch === 'string' ? flags.branch : undefined,
          base_commit:
            typeof flags['base-commit'] === 'string' ? flags['base-commit'] : undefined,
        }),
      },
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'workspace' && sub === 'list') {
    const qs = new URLSearchParams();
    if (typeof flags.project === 'string' && flags.project.trim()) {
      const pid = await resolveProjectId(baseUrl, apiKey, flags.project);
      qs.set('project_id', pid);
    }
    if (typeof flags.machine === 'string' && flags.machine.trim()) {
      qs.set('machine_name', flags.machine.trim());
    }
    const qStr = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiRequest(baseUrl, apiKey, `/api/workspaces${qStr}`);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'impact') return impact(baseUrl, apiKey, flags);

  if (cmd === 'source') {
    if (typeof flags.workspace !== 'string' || !UUID_RE.test(flags.workspace)) throw new Error('--workspace <uuid> is required.');
    if (typeof flags.file !== 'string' || !flags.file) throw new Error('Choose a local document, image or recording with --file.');
    const name = flags.as ?? path.basename(flags.file);
    if (typeof name !== 'string' || !name || path.isAbsolute(name) || /(^|[\\/])\.\.([\\/]|$)/.test(name)) {
      throw new Error('--as must be a relative source path.');
    }
    const document = /\.(md|mdx|markdown|txt|rst|adoc|vtt|srt)$/i.test(name);
    if (!document && !/\.(pdf|png|jpg|jpeg|webp|tif|tiff|wav|mp3|m4a|ogg|flac|mp4|mov|mkv|webm)$/i.test(name)) {
      throw new Error('Unsupported file extension. Choose a document, image, audio or video file.');
    }
    const stat = fs.lstatSync(flags.file);
    if (!stat.isFile() || !stat.size) throw new Error('Choose a nonempty regular file.');
    if (stat.size > (document ? 256 * 1024 : 24 * 1024 * 1024)) {
      throw new Error('Uploads are limited to 256 KiB of text or 24 MiB of binary data.');
    }
    const data = fs.readFileSync(flags.file);
    const body = { path: toPosixRel(name), ...(document
      ? { content: new TextDecoder('utf-8', { fatal: true }).decode(data) }
      : { content_base64: data.toString('base64') }) };
    const { asset } = await apiRequest(baseUrl, apiKey, '/api/workspaces/' + flags.workspace + '/media', {
      method: 'POST', body: JSON.stringify(body),
    });
    console.log(flags.json ? JSON.stringify(asset, null, 2) :
      asset.path + ' · ' + asset.method + ' · ' + asset.concepts.length + ' concepts · ' +
      asset.links.length + ' links' + (asset.truncated ? ' · partial extraction' : ''));
    return;
  }

  if (cmd === 'push') return push(baseUrl, apiKey, flags);
  if (cmd === 'pull') return pull(baseUrl, apiKey, flags);
  if (cmd === 'blob') return blob(baseUrl, apiKey, flags, sub);

  if (cmd === 'query') {
    const qs = new URLSearchParams();
    if (typeof flags.workspace === 'string' && flags.workspace.trim()) {
      qs.set('workspace_id', flags.workspace.trim());
    }
    if (typeof flags.project === 'string' && flags.project.trim()) {
      const pid = await resolveProjectId(baseUrl, apiKey, flags.project);
      qs.set('project_id', pid);
    }
    if (typeof flags.q === 'string' && flags.q.trim()) {
      qs.set('q', flags.q.trim());
    }
    if (typeof flags.language === 'string' && flags.language.trim()) {
      qs.set('language', flags.language.trim());
    }
    if (typeof flags.kind === 'string' && flags.kind.trim()) {
      qs.set('symbol_kind', flags.kind.trim());
    }
    if (typeof flags.limit === 'string' && flags.limit.trim()) {
      qs.set('limit', flags.limit.trim());
    }
    const qStr = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiRequest(baseUrl, apiKey, `/api/code/search${qStr}`);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  printUsage();
  throw new Error(`Unknown command: ${positionals.join(' ')}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
