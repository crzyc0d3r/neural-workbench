import { useRef, useState, type DragEvent } from 'react';
import {
  Upload,
  Download,
  FileJson,
  FileText,
  RotateCcw,
  CheckCircle2,
  Loader2,
  Sparkles,
  AlertCircle,
  Lock,
} from 'lucide-react';
import { api } from '../lib/api';
import { KNOWN_AGENTS } from '../lib/agents';
import type { ImportFormat, ImportResponse } from '../types/api';

interface ImportExportViewProps {
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
}

const FORMAT_OPTIONS: Array<{ id: ImportFormat; label: string; hint: string }> = [
  { id: 'chatgpt', label: 'ChatGPT', hint: 'conversations.json export' },
  { id: 'claude', label: 'Claude', hint: 'Claude export JSON' },
  { id: 'grok', label: 'Grok', hint: 'Grok export JSON' },
  { id: 'markdown', label: 'Markdown', hint: 'Notes, logs, transcripts (.md)' },
  { id: 'brain_json', label: 'Brain JSON', hint: 'Brain backup snapshot' },
];

function detectFormatFromContent(filename: string, raw: string): ImportFormat | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) {
    return 'markdown';
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object' && parsed[0]) {
      const first = parsed[0] as Record<string, unknown>;
      if ('mapping' in first) return 'chatgpt';
      if ('chat_messages' in first || 'uuid' in first) return 'claude';
      if ('responses' in first || 'conversation' in first) return 'grok';
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if ('threads' in obj && 'memories' in obj) return 'brain_json';
      if ('conversations' in obj) return 'grok';
    }
  } catch {
    return 'markdown';
  }
  return null;
}

export function ImportExportView({ onNotify, onDataMutated }: ImportExportViewProps) {
  const [format, setFormat] = useState<ImportFormat>('chatgpt');
  const [defaultTopic, setDefaultTopic] = useState('');
  const [sourceAgent, setSourceAgent] = useState('');
  const [rawContent, setRawContent] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ImportResponse | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const [exportingFormat, setExportingFormat] = useState<'json' | 'markdown' | null>(null);
  const [includePrivateExport, setIncludePrivateExport] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreResult, setRestoreResult] = useState<ImportResponse | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  const readFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      setRawContent(text);
      setFileName(file.name);
      setImportError(null);
      const detected = detectFormatFromContent(file.name, text);
      if (detected) setFormat(detected);
    };
    reader.onerror = () => {
      setImportError(`Could not read file "${file.name}".`);
    };
    reader.readAsText(file);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) readFile(file);
  };

  const handleImport = async () => {
    if (!rawContent.trim()) {
      setImportError('Drop a file or paste conversation data first.');
      return;
    }
    setImporting(true);
    setImportError(null);
    setImportResult(null);
    try {
      let payloadData: string | Record<string, unknown> | unknown[] = rawContent;
      if (format !== 'markdown') {
        try {
          payloadData = JSON.parse(rawContent) as Record<string, unknown> | unknown[];
        } catch {
          // Send raw string if backend parses string payloads too
          payloadData = rawContent;
        }
      }

      const res = await api.importData({
        format,
        data: payloadData,
        default_topic: defaultTopic.trim() || undefined,
        source_agent: sourceAgent || undefined,
      });
      setImportResult(res);
      onNotify(
        'success',
        `Imported ${res.memories_created} memories and ${res.threads_created} threads in ${res.duration_ms}ms.`,
      );
      onDataMutated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Import failed';
      setImportError(msg);
      onNotify('error', msg);
    } finally {
      setImporting(false);
    }
  };

  const handleExport = async (fmt: 'json' | 'markdown') => {
    setExportingFormat(fmt);
    try {
      const { content, filename, mime } = await api.exportData(fmt, {
        include_private: includePrivateExport,
      });
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      onNotify('success', `Downloaded ${filename}`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Export failed');
    } finally {
      setExportingFormat(null);
    }
  };

  const handleRestoreFile = async (file: File) => {
    setRestoring(true);
    setRestoreResult(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const res = await api.restoreSnapshot(parsed);
      setRestoreResult(res);
      onNotify(
        'success',
        `Restored snapshot: ${res.threads_created} threads, ${res.memories_created} memories.`,
      );
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Restore failed (ensure valid Brain JSON)');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <header className="shrink-0 border-b border-slate-800/80 bg-[#0c111d]/90 px-4 lg:px-6 py-3.5">
        <div className="pl-10 lg:pl-0">
          <h1 className="text-sm font-semibold text-slate-100">Import, Export & Backup</h1>
          <p className="text-[11px] text-slate-400">
            Ingest ChatGPT, Claude, Grok, or Markdown archives and manage full Brain snapshots
          </p>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="max-w-5xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left: Importer */}
          <section className="lg:col-span-8 rounded-2xl bg-[#111827] border border-slate-800/90 p-5 space-y-5">
            <div>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                1. Import Conversations or Notes
              </h2>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Auto-parses conversation trees, preserves timestamps & agent provenance, and queues
                embeddings asynchronously.
              </p>
            </div>

            {/* Format Selector */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {FORMAT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFormat(opt.id)}
                  className={`rounded-xl border px-3 py-2 text-left transition-all cursor-pointer ${
                    format === opt.id
                      ? 'bg-cyan-500/15 border-cyan-400/45 text-cyan-100'
                      : 'bg-[#090d16] border-slate-800 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                  }`}
                >
                  <div className="text-xs font-semibold">{opt.label}</div>
                  <div className="text-[10px] text-slate-500 truncate mt-0.5">{opt.hint}</div>
                </button>
              ))}
            </div>

            {/* Drag and Drop Zone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              className={`rounded-2xl border-2 border-dashed p-6 text-center transition-all cursor-pointer ${
                dragActive
                  ? 'border-cyan-400 bg-cyan-500/10'
                  : 'border-slate-700/80 hover:border-slate-600 bg-[#090d16]/70'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.md,.markdown,.txt"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) readFile(file);
                }}
              />
              <Upload className="h-7 w-7 text-cyan-400 mx-auto mb-2" />
              <div className="text-xs font-medium text-slate-200">
                {fileName ? (
                  <span className="text-cyan-300 font-mono">{fileName}</span>
                ) : (
                  'Drag & drop conversations.json, export JSON, or Markdown here'
                )}
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                or click to browse local files ({rawContent ? `${(rawContent.length / 1024).toFixed(1)} KB loaded` : 'JSON / MD / TXT'})
              </p>
            </div>

            {/* Paste Area */}
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1.5">
                Or Paste Raw Payload
              </label>
              <textarea
                rows={6}
                value={rawContent}
                onChange={(e) => {
                  setRawContent(e.target.value);
                  setFileName(null);
                }}
                placeholder={
                  format === 'markdown'
                    ? '# Meeting Notes\n\n- Decision: Move to pgvectorscale DiskANN...'
                    : 'Paste ChatGPT conversations.json, Claude JSON, Grok JSON, or Brain backup JSON...'
                }
                className="w-full rounded-xl bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-3 py-2.5 text-xs font-mono text-slate-200 leading-relaxed"
              />
            </div>

            {/* Optional overrides */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">
                  Default Topic (optional)
                </label>
                <input
                  type="text"
                  value={defaultTopic}
                  onChange={(e) => setDefaultTopic(e.target.value)}
                  placeholder="e.g. imported-chats"
                  className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-3 py-2 text-xs text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">
                  Override Source Agent (optional)
                </label>
                <select
                  value={sourceAgent}
                  onChange={(e) => setSourceAgent(e.target.value)}
                  className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-3 py-2 text-xs text-slate-100"
                >
                  <option value="">Auto from format</option>
                  {KNOWN_AGENTS.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {importError && (
              <div className="flex items-center gap-2 rounded-xl bg-rose-500/10 border border-rose-500/30 px-3.5 py-2.5 text-xs text-rose-300">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{importError}</span>
              </div>
            )}

            {importResult && (
              <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-4 space-y-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                  <CheckCircle2 className="h-4 w-4" />
                  <span>Import Completed in {importResult.duration_ms}ms</span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1">
                  <div className="rounded-lg bg-[#090d16]/70 px-3 py-2">
                    <div className="text-base font-bold text-slate-100">
                      {importResult.threads_created}
                    </div>
                    <div className="text-[10px] text-slate-400">Threads</div>
                  </div>
                  <div className="rounded-lg bg-[#090d16]/70 px-3 py-2">
                    <div className="text-base font-bold text-slate-100">
                      {importResult.memories_created}
                    </div>
                    <div className="text-[10px] text-slate-400">Memories</div>
                  </div>
                  <div className="rounded-lg bg-[#090d16]/70 px-3 py-2">
                    <div className="text-base font-bold text-slate-100">
                      {importResult.nodes_created}
                    </div>
                    <div className="text-[10px] text-slate-400">Graph Nodes</div>
                  </div>
                  <div className="rounded-lg bg-[#090d16]/70 px-3 py-2">
                    <div className="text-base font-bold text-slate-100">
                      {importResult.edges_created}
                    </div>
                    <div className="text-[10px] text-slate-400">Graph Edges</div>
                  </div>
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              {rawContent && (
                <button
                  type="button"
                  onClick={() => {
                    setRawContent('');
                    setFileName(null);
                    setImportResult(null);
                    setImportError(null);
                  }}
                  className="px-3 py-2 rounded-lg text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                disabled={importing || !rawContent.trim()}
                onClick={handleImport}
                className="inline-flex items-center gap-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-slate-950 font-semibold text-xs px-5 py-2.5 cursor-pointer"
              >
                {importing ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Importing...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-4 w-4" />
                    <span>Run Import ({format})</span>
                  </>
                )}
              </button>
            </div>
          </section>

          {/* Right: Full Backup & Restore */}
          <section className="lg:col-span-4 space-y-5">
            <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-5 space-y-4">
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  2. Full Backup Export
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Download a portable snapshot of all topics, threads, memories, and graph
                  knowledge.
                </p>
              </div>

              <label className="flex items-center gap-2 rounded-xl bg-[#090d16]/80 border border-slate-800/80 px-3 py-2 text-xs text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={includePrivateExport}
                  onChange={(e) => setIncludePrivateExport(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-900 text-rose-400 focus:ring-rose-500/30"
                />
                <Lock className="h-3.5 w-3.5 text-rose-400 shrink-0" />
                <span>Include private memories in export</span>
              </label>

              <div className="space-y-2.5">
                <button
                  type="button"
                  disabled={exportingFormat !== null}
                  onClick={() => void handleExport('json')}
                  className="w-full flex items-center justify-between gap-3 rounded-xl bg-[#090d16] hover:bg-slate-800/80 border border-slate-800 hover:border-cyan-500/35 p-3.5 transition-all cursor-pointer text-left"
                >
                  <div className="flex items-center gap-3">
                    <div className="h-9 w-9 rounded-lg bg-cyan-500/12 border border-cyan-400/30 flex items-center justify-center">
                      <FileJson className="h-4 w-4 text-cyan-300" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-slate-100">Export Brain JSON</div>
                      <div className="text-[10px] text-slate-500">
                        Lossless snapshot for Restore
                      </div>
                    </div>
                  </div>
                  {exportingFormat === 'json' ? (
                    <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
                  ) : (
                    <Download className="h-4 w-4 text-slate-400" />
                  )}
                </button>

                <button
                  type="button"
                  disabled={exportingFormat !== null}
                  onClick={() => void handleExport('markdown')}
                  className="w-full flex items-center justify-between gap-3 rounded-xl bg-[#090d16] hover:bg-slate-800/80 border border-slate-800 hover:border-indigo-500/35 p-3.5 transition-all cursor-pointer text-left"
                >
                  <div className="flex items-center gap-3">
                    <div className="h-9 w-9 rounded-lg bg-indigo-500/12 border border-indigo-400/30 flex items-center justify-center">
                      <FileText className="h-4 w-4 text-indigo-300" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-slate-100">Export Markdown</div>
                      <div className="text-[10px] text-slate-500">
                        Human-readable Obsidian/Docs archive
                      </div>
                    </div>
                  </div>
                  {exportingFormat === 'markdown' ? (
                    <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
                  ) : (
                    <Download className="h-4 w-4 text-slate-400" />
                  )}
                </button>
              </div>
            </div>

            <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-5 space-y-4">
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  3. Restore Snapshot
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Idempotently restores a Brain JSON backup without duplicating existing records.
                </p>
              </div>

              <input
                ref={restoreInputRef}
                type="file"
                accept=".json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleRestoreFile(file);
                  e.target.value = '';
                }}
              />

              <button
                type="button"
                disabled={restoring}
                onClick={() => restoreInputRef.current?.click()}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-semibold text-xs py-2.5 transition-colors cursor-pointer"
              >
                {restoring ? (
                  <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
                ) : (
                  <RotateCcw className="h-4 w-4 text-cyan-300" />
                )}
                <span>{restoring ? 'Restoring...' : 'Select Brain JSON Snapshot'}</span>
              </button>

              {restoreResult && (
                <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-3 text-[11px] text-emerald-200 space-y-1">
                  <div className="font-semibold">Restore Succeeded</div>
                  <div>
                    {restoreResult.threads_created} threads · {restoreResult.memories_created}{' '}
                    memories · {restoreResult.nodes_created} nodes
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
