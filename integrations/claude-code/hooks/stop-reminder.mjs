#!/usr/bin/env node
// Cross-platform Claude Code Stop hook for Brain MCP (Windows, macOS, Linux)
import fs from 'node:fs';

let payload = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  payload += chunk;
});
process.stdin.on('end', () => {
  let obj = {};
  try {
    obj = JSON.parse(payload || '{}');
  } catch {
    // ignore malformed input
  }

  if (obj && obj.stop_hook_active === true) {
    process.exit(0);
  }

  const transcriptPath = obj && typeof obj.transcript_path === 'string' ? obj.transcript_path : '';
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const stat = fs.statSync(transcriptPath);
      const readLen = Math.min(stat.size, 64 * 1024);
      const fd = fs.openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, stat.size - readLen));
      fs.closeSync(fd);
      const tail = buf.toString('utf8').split('\n').slice(-30).join('\n');
      if (tail.includes('memory_store_turn')) {
        process.exit(0);
      }
      if (/off the record|\[private\]|don.?t store this|do not store/i.test(tail)) {
        process.exit(0);
      }
    } catch {
      // ignore read errors
    }
  }

  process.stdout.write(
    JSON.stringify({
      decision: 'approve',
      systemMessage:
        '[Brain Memory Check] If this turn contained substantive work (and was not off-the-record), ensure memory_store_turn was called with source_agent="claude-code", updated handoff state, and extracted entities/relations so other agents can resume seamlessly.',
    }) + '\n',
  );
});
