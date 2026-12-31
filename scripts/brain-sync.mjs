#!/usr/bin/env node
/**
 * Brain Workspace Sync CLI (R1)
 *
 * Sync uncommitted code snapshots across machines (spark-54b2, spark-7df1, MOAB)
 * without git commits, manage projects & workspaces, and query the Brain code graph.
 *
 * Zero external npm dependencies (Node 22 ESM).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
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

  push --workspace <id> [--path <dir>] [--message <msg>] [--all]
  pull --workspace <id> [--from-workspace <source_id>] [--path <dir>] [--snapshot <snapshot_id>] [--since <snapshot_id>] [--sync] [--dry-run]
  query --workspace <id> --q <term> [--language <lang>] [--kind <kind>] [--limit <n>]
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

async function apiRequest(baseUrl, apiKey, endpoint, options = {}) {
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
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const msg = json?.error || json?.message || text || `HTTP ${res.status}`;
    throw new Error(`${options.method || 'GET'} ${endpoint} failed (${res.status}): ${msg}`);
  }
  return json;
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

function isBinaryBuffer(buf) {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function readPushFile(rootDir, relPosix, changeKind = 'modified') {
  const absPath = path.join(rootDir, ...relPosix.split('/'));
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
    return null;
  }
  const buf = fs.readFileSync(absPath);
  if (isBinaryBuffer(buf)) {
    return null;
  }
  return {
    path: relPosix,
    content: buf.toString('utf8'),
    encoding: 'utf8',
    change_kind: changeKind,
  };
}

function walkAllFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const ent of entries) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(currentDir, ent.name);
    const relPosix = toPosixRel(path.relative(rootDir, full));
    if (shouldSkipRelPath(relPosix)) continue;
    if (ent.isDirectory()) {
      walkAllFiles(rootDir, full, out);
    } else if (ent.isFile()) {
      const item = readPushFile(rootDir, relPosix, 'modified');
      if (item) out.push(item);
    }
  }
  return out;
}

function tryGitInfo(dir) {
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (inside !== 'true') return null;
  } catch {
    return null;
  }

  let branch = '';
  let baseCommit = '';
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    branch = '';
  }
  try {
    baseCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    baseCommit = '';
  }

  const rawStatus = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });

  const tokens = rawStatus.split('\0');
  const fileMap = new Map();
  const deletedSet = new Set();

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (!filePath) continue;

    const x = xy[0];
    const y = xy[1];

    if (x === 'R' || x === 'C') {
      const origPath = tokens[i + 1] || '';
      i += 1;
      const newRel = toPosixRel(filePath);
      if (x === 'R' && origPath) {
        const oldRel = toPosixRel(origPath);
        if (!shouldSkipRelPath(oldRel)) {
          deletedSet.add(oldRel);
          fileMap.delete(oldRel);
        }
      }
      if (!shouldSkipRelPath(newRel)) {
        const item = readPushFile(dir, newRel, 'modified');
        if (item) {
          fileMap.set(newRel, item);
          deletedSet.delete(newRel);
        }
      }
      continue;
    }

    const relPosix = toPosixRel(filePath);
    if (shouldSkipRelPath(relPosix)) continue;

    if (y === 'D' || (x === 'D' && !fs.existsSync(path.join(dir, filePath)))) {
      deletedSet.add(relPosix);
      fileMap.delete(relPosix);
    } else {
      const kind = xy === '??' || x === 'A' ? 'added' : 'modified';
      const item = readPushFile(dir, relPosix, kind);
      if (item) {
        fileMap.set(relPosix, item);
        deletedSet.delete(relPosix);
      }
    }
  }

  return {
    branch,
    baseCommit,
    files: [...fileMap.values()],
    deletedPaths: [...deletedSet],
  };
}

function ensureSafeChildPath(rootDir, relPath) {
  if (!relPath || relPath.includes('\0') || relPath.startsWith('/') || relPath.includes('\\')) {
    throw new Error(`Refusing unsafe relative path: ${relPath}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, ...relPath.split('/'));
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error(`Refusing path traversal outside target dir: ${relPath}`);
  }
  return resolvedTarget;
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

  if (cmd === 'push') {
    const wsId = typeof flags.workspace === 'string' ? flags.workspace.trim() : '';
    if (!wsId) throw new Error('--workspace <id> is required');
    const targetDir = path.resolve(
      typeof flags.path === 'string' ? flags.path : process.cwd(),
    );
    const pushAll = Boolean(flags.all);
    const message = typeof flags.message === 'string' ? flags.message : '';

    let files = [];
    let deletedPaths = [];
    let branch;
    let baseCommit;
    let incremental = true;

    const gitInfo = !pushAll ? tryGitInfo(targetDir) : null;
    if (gitInfo) {
      files = gitInfo.files;
      deletedPaths = gitInfo.deletedPaths;
      branch = gitInfo.branch || undefined;
      baseCommit = gitInfo.baseCommit || undefined;
      incremental = true;
    } else {
      files = walkAllFiles(targetDir);
      incremental = false;
    }

    const res = await apiRequest(
      baseUrl,
      apiKey,
      `/api/workspaces/${encodeURIComponent(wsId)}/push`,
      {
        method: 'POST',
        body: JSON.stringify({
          machine_name:
            typeof flags.machine === 'string' ? flags.machine : os.hostname(),
          branch,
          base_commit: baseCommit,
          message,
          incremental,
          files,
          deleted_paths: deletedPaths,
        }),
      },
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'pull') {
    const wsId = typeof flags.workspace === 'string' ? flags.workspace.trim() : '';
    if (!wsId) throw new Error('--workspace <id> is required');
    const targetDir = path.resolve(
      typeof flags.path === 'string' ? flags.path : process.cwd(),
    );
    const fromWs =
      typeof flags['from-workspace'] === 'string' ? flags['from-workspace'].trim() : '';
    const doSync = Boolean(flags.sync);
    const dryRun = Boolean(flags['dry-run']);

    if (doSync && fromWs && !dryRun) {
      await apiRequest(
        baseUrl,
        apiKey,
        `/api/workspaces/${encodeURIComponent(wsId)}/sync-from/${encodeURIComponent(fromWs)}`,
        { method: 'POST' },
      );
    }

    const qs = new URLSearchParams();
    if (fromWs && !(doSync && !dryRun)) {
      qs.set('source_workspace_id', fromWs);
    }
    if (typeof flags.snapshot === 'string' && flags.snapshot.trim()) {
      qs.set('snapshot_id', flags.snapshot.trim());
    }
    if (typeof flags.since === 'string' && flags.since.trim()) {
      qs.set('since_snapshot_id', flags.since.trim());
    }
    if (typeof flags.prefix === 'string' && flags.prefix.trim()) {
      qs.set('path_prefix', flags.prefix.trim());
    }
    const qStr = qs.toString() ? `?${qs.toString()}` : '';
    const pullRes = await apiRequest(
      baseUrl,
      apiKey,
      `/api/workspaces/${encodeURIComponent(wsId)}/pull${qStr}`,
    );

    const written = [];
    const deleted = [];
    if (!dryRun) {
      fs.mkdirSync(targetDir, { recursive: true });
      for (const file of pullRes.files || []) {
        if (file.is_deleted) continue;
        const abs = ensureSafeChildPath(targetDir, file.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, file.content ?? '', 'utf8');
        written.push(file.path);
      }
      for (const delPath of pullRes.deleted_paths || []) {
        const abs = ensureSafeChildPath(targetDir, delPath);
        if (fs.existsSync(abs)) {
          fs.rmSync(abs, { force: true });
          deleted.push(delPath);
        }
      }
    }

    console.log(
      JSON.stringify(
        {
          workspace_id: wsId,
          source_workspace_id: pullRes.source_workspace_id,
          snapshot_id: pullRes.snapshot?.id || null,
          dry_run: dryRun,
          files_pulled: (pullRes.files || []).length,
          files_written: written.length,
          files_deleted: deleted.length,
        },
        null,
        2,
      ),
    );
    return;
  }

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
