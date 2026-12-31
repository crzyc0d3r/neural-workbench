#!/usr/bin/env node
/**
 * Brain Tailscale Multi-Machine Conversation Importer
 *
 * 1. Harvests local conversations on this host (Antigravity, Claude Code, Codex, Gemini CLI).
 * 2. Discovers all Tailscale peers belonging to the SAME Tailscale user (never touches other users' hosts).
 * 3. For every online SSH-reachable peer, streams `scripts/harvest-local.mjs` over SSH
 *    (`node - --url <tailscale-brain-url>`) so nothing needs to be pre-installed on remote hosts.
 * 4. For any peers without SSH (e.g. Windows/macOS laptops), prints exact one-liner push commands.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HARVESTER_PATH = path.join(__dirname, 'harvest-local.mjs');

function parseArgs(argv) {
  const opts = {
    localUrl: process.env.BRAIN_URL || 'http://127.0.0.1:8787',
    remoteUrl: '',
    apiKey: process.env.BRAIN_API_KEY || '',
    full: false,
    dryRun: false,
    includeSubagents: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.localUrl = argv[++i];
    else if (a === '--remote-url' && argv[i + 1]) opts.remoteUrl = argv[++i];
    else if (a === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a === '--full') opts.full = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--include-subagents') opts.includeSubagents = true;
  }
  return opts;
}

function getTailscaleStatus() {
  try {
    const raw = execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 8000 });
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[sync-tailscale] Could not query tailscale status: ${err.message}`);
    return null;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const harvesterSource = fs.readFileSync(HARVESTER_PATH, 'utf8');
  const ts = getTailscaleStatus();

  const selfDns = ts?.Self?.DNSName ? ts.Self.DNSName.replace(/\.$/, '') : '';
  const selfIp = ts?.Self?.TailscaleIPs?.[0] || '';
  const selfUserId = ts?.Self?.UserID;
  const selfHost = ts?.Self?.HostName || 'local';

  const remoteBrainUrl = opts.remoteUrl || (selfDns ? `http://${selfDns}:8787` : selfIp ? `http://${selfIp}:8787` : opts.localUrl);

  const report = {
    brain_remote_url: remoteBrainUrl,
    synced: [],
    needs_manual_push: [],
    offline: [],
  };

  // 1. Run locally on this host
  console.error(`[sync-tailscale] Harvesting local host (${selfHost}) -> ${opts.localUrl}...`);
  const localArgs = [HARVESTER_PATH, '--url', opts.localUrl];
  if (opts.apiKey) localArgs.push('--api-key', opts.apiKey);
  if (opts.full) localArgs.push('--full');
  if (opts.dryRun) localArgs.push('--dry-run');
  if (opts.includeSubagents) localArgs.push('--include-subagents');

  const localRes = spawnSync(process.execPath, localArgs, { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
  if (localRes.status === 0) {
    try {
      report.synced.push(JSON.parse(localRes.stdout));
    } catch {
      report.synced.push({ host: selfHost, raw: localRes.stdout });
    }
  } else {
    console.error(`[sync-tailscale] Local harvest failed: ${localRes.stderr}`);
  }

  // 2. Discover peers owned by the same Tailscale user
  if (ts?.Peer) {
    for (const peer of Object.values(ts.Peer)) {
      if (selfUserId && peer.UserID !== selfUserId) continue;
      const rawHost = peer.HostName || (peer.DNSName || '').split('.')[0];
      const host = rawHost.replace(/\.local$/i, '');
      const sshTarget = (peer.DNSName || '').replace(/\.$/, '') || peer.TailscaleIPs?.[0] || rawHost;
      if (!sshTarget) continue;

      if (!peer.Online) {
        report.offline.push({ host, os: peer.OS, last_seen: peer.LastSeen });
        continue;
      }

      console.error(`[sync-tailscale] Trying SSH sync on online peer ${host} (${peer.OS})...`);
      const remoteFlags = [`--url`, remoteBrainUrl, `--host`, host];
      if (opts.apiKey) remoteFlags.push('--api-key', opts.apiKey);
      if (opts.full) remoteFlags.push('--full');
      if (opts.dryRun) remoteFlags.push('--dry-run');
      if (opts.includeSubagents) remoteFlags.push('--include-subagents');

      // Quote flags safely for remote shell
      const escapedFlags = remoteFlags.map((f) => `'${String(f).replace(/'/g, `'\\''`)}'`).join(' ');
      const remoteCmd = `node --input-type=module - ${escapedFlags}`;

      const sshRes = spawnSync(
        'ssh',
        ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new', sshTarget, remoteCmd],
        {
          input: harvesterSource,
          encoding: 'utf8',
          timeout: 180000,
          maxBuffer: 50 * 1024 * 1024,
        }
      );

      if (sshRes.status === 0 && sshRes.stdout.trim()) {
        try {
          report.synced.push(JSON.parse(sshRes.stdout));
          console.error(`[sync-tailscale] Synced ${host} successfully.`);
        } catch {
          report.synced.push({ host, raw: sshRes.stdout });
        }
      } else {
        const reason = (sshRes.stderr || 'SSH unreachable').trim().split('\n')[0];
        console.error(`[sync-tailscale] Skipping SSH for ${host}: ${reason}`);
        report.needs_manual_push.push({ host, os: peer.OS, ip: peer.TailscaleIPs?.[0], reason });
      }
    }
  }

  console.log(JSON.stringify(report, null, 2));
}

main();
