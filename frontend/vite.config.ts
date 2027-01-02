import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const archiveName = 'brain-agents.zip';
const repository = realpathSync(fileURLToPath(new URL('../', import.meta.url)));

// This asset is public. Keep paths explicit so new templates, credentials,
// client configurations or machine-local files cannot ride along.
const agentFiles = [
  'integrations/agent-instructions.md',
  'integrations/antigravity/SKILL.md',
  'integrations/antigravity/always-on-rule.md',
  'integrations/chatgpt/custom-instructions.md',
  'integrations/chatgpt/mcp-connector-guide.md',
  'integrations/claude-code/CLAUDE.md',
  'integrations/claude-code/SKILL.md',
  'integrations/claude-code/hooks/stop-reminder.mjs',
  'integrations/claude-code/hooks/stop-reminder.sh',
  'integrations/claude-code/hooks/user-prompt-submit.mjs',
  'integrations/claude-code/hooks/user-prompt-submit.sh',
  'integrations/claude-desktop/project-instructions.md',
  'integrations/cline/SKILL.md',
  'integrations/codex/AGENTS.md',
  'integrations/codex/SKILL.md',
  'integrations/continue/SKILL.md',
  'integrations/copilot/SKILL.md',
  'integrations/copilot/copilot-instructions.md',
  'integrations/cursor/SKILL.md',
  'integrations/cursor/brain-memory.mdc',
  'integrations/gemini-cli/GEMINI.md',
  'integrations/gemini-cli/SKILL.md',
  'integrations/grok/SKILL.md',
  'integrations/grok/always-on-rule.md',
  'integrations/grok/custom-instructions.md',
  'integrations/grok/mcp-connector-guide.md',
  'integrations/opencode/AGENTS.md',
  'integrations/opencode/SKILL.md',
  'integrations/sync-templates.mjs',
  'integrations/universal-skill.md',
  'integrations/windsurf/SKILL.md',
  'integrations/windsurf/global_rules.md',
  'scripts/brain-connect.mjs',
  'scripts/brain-mcp-stdio.mjs',
  'scripts/brain-sync.mjs',
  'scripts/check-brain.mjs',
  'scripts/connect-agent.sh',
  'scripts/harvest-local.mjs',
  'scripts/refresh-brain-windows.ps1',
];

function buildAgentArchive() {
  const files: Zippable = {};
  for (const name of agentFiles) {
    const file = join(repository, name);
    if (realpathSync(file) !== file || !lstatSync(file).isFile()) {
      throw new Error(`Agent archive requires a regular file at ${name}`);
    }
    const mode = /\.(sh|mjs)$/.test(name) ? 0o100755 : 0o100644;
    const contents = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    files[name] = [strToU8(contents), { os: 3, attrs: mode << 16 }];
  }
  // ZIP dates use local time. Avoid dependency on source mtimes or host time zone.
  return zipSync(files, { mtime: new Date(2000, 0, 1), level: 9 });
}

function agentArchive(): Plugin {
  return {
    name: 'brain-agent-archive',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: archiveName, source: buildAgentArchive() });
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (
          request.url?.split('?')[0] !== `/${archiveName}` ||
          (request.method !== 'GET' && request.method !== 'HEAD')
        ) return next();

        const archive = buildAgentArchive();
        response.setHeader('Content-Type', 'application/zip');
        response.setHeader('Content-Disposition', `attachment; filename="${archiveName}"`);
        response.setHeader('Content-Length', archive.byteLength);
        response.setHeader('Cache-Control', 'no-store');
        response.end(request.method === 'HEAD' ? undefined : archive);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), agentArchive()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
      '/mcp': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:8787',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
