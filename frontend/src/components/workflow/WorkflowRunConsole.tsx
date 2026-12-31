import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  CircleStop,
  ClipboardCopy,
  FileJson,
  History,
  ScrollText,
  Sparkles,
  TerminalSquare,
} from 'lucide-react';
import type { TaskRunDetailResponse, TaskRunDto, TaskRunNodeDto, WorkflowNodeSpec } from '../../types/api';
import {
  BTN_GHOST,
  OutputView,
  STATUS_STYLES,
  StatusBadge,
  StepTypeIcon,
  formatDuration,
  parseTime,
  runNodeDurationMs,
  safeStringify,
  statusTone,
  stepColor,
  tint,
} from './WorkflowStepInspector';

export interface WorkflowRunConsoleProps {
  workflowId: string | null;
  nodes: WorkflowNodeSpec[];
  activeRunDetail: TaskRunDetailResponse | null;
  recentRuns: TaskRunDto[];
  running: boolean;
  onCancelRun: (runId: string) => Promise<void> | void;
  onSelectRun: (runId: string) => Promise<void> | void;
  onFocusNode: (key: string) => void;
  focusedNodeKey?: string | null;
}

const LS_OPEN = 'brain_wf_console_open';
const LS_H = 'brain_wf_console_h';
const MIN_H = 160;
const BAR_H = 36;

type Tab = 'output' | 'json' | 'logs';

function relTime(v?: string | null): string {
  const t = parseTime(v);
  if (t === null) return '';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
}

export function WorkflowRunConsole({
  nodes,
  activeRunDetail,
  recentRuns,
  running,
  onCancelRun,
  onSelectRun,
  onFocusNode,
  focusedNodeKey,
}: WorkflowRunConsoleProps) {
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(LS_OPEN) === 'true';
    } catch {
      return false;
    }
  });
  const [height, setHeight] = useState<number>(() => {
    try {
      return Math.max(MIN_H, Number(window.localStorage.getItem(LS_H)) || 280);
    } catch {
      return 280;
    }
  });
  const [tab, setTab] = useState<Tab>('output');
  const [selKey, setSelKey] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const resizeRef = useRef<{ sy: number; sh: number } | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(LS_OPEN, String(open));
      window.localStorage.setItem(LS_H, String(height));
    } catch {
      // ignore
    }
  }, [open, height]);

  const run = activeRunDetail?.run ?? null;
  const runNodes = activeRunDetail?.nodes ?? [];
  const runActive = running || run?.status === 'running' || run?.status === 'queued';

  // Auto-open when a run starts.
  const prevActive = useRef(runActive);
  useEffect(() => {
    if (runActive && !prevActive.current) {
      setOpen(true);
      setSelKey(null);
    }
    prevActive.current = runActive;
  }, [runActive]);

  useEffect(() => {
    if (!runActive) return;
    const t = window.setInterval(() => setTick((v) => v + 1), 1000);
    return () => window.clearInterval(t);
  }, [runActive]);

  // Follow canvas selection when it matches a run node.
  useEffect(() => {
    if (focusedNodeKey && runNodes.some((n) => n.node_key === focusedNodeKey)) setSelKey(focusedNodeKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedNodeKey]);

  const orderIndex = useMemo(() => new Map(nodes.map((n, i) => [n.key, i])), [nodes]);
  const ordered = useMemo(() => {
    return [...runNodes].sort((a, b) => {
      const sa = parseTime(a.started_at);
      const sb = parseTime(b.started_at);
      if (sa !== null && sb !== null && sa !== sb) return sa - sb;
      if (sa !== null && sb === null) return -1;
      if (sa === null && sb !== null) return 1;
      return (orderIndex.get(a.node_key) ?? 999) - (orderIndex.get(b.node_key) ?? 999);
    });
  }, [runNodes, orderIndex]);

  const autoNode: TaskRunNodeDto | null =
    ordered.find((n) => n.status === 'running') ??
    ordered.find((n) => n.status === 'failed') ??
    [...ordered].reverse().find((n) => n.status === 'completed') ??
    null;
  const selected = (selKey ? ordered.find((n) => n.node_key === selKey) : null) ?? null;
  const shown = selected ?? (selKey === '__run__' ? null : autoNode);

  const done = runNodes.filter((n) => ['completed', 'failed', 'skipped'].includes(n.status)).length;
  const total = runNodes.length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const runDur = run ? runNodeDurationMs({ started_at: run.started_at, finished_at: run.finished_at, status: run.status }) : null;
  const tone = statusTone(run?.status);

  const onResizeDown = (e: ReactPointerEvent) => {
    e.preventDefault();
    resizeRef.current = { sy: e.clientY, sh: height };
    const move = (ev: PointerEvent) => {
      const r = resizeRef.current;
      if (!r) return;
      const max = Math.max(MIN_H, window.innerHeight * 0.7);
      setHeight(Math.min(max, Math.max(MIN_H, r.sh + (r.sy - ev.clientY))));
    };
    const up = () => {
      resizeRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const titleFor = (key: string) => nodes.find((n) => n.key === key)?.title || key;

  // ------------------------------------------------------------------ status bar (always visible)
  const bar = (
    <div className="flex h-9 shrink-0 items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[11.5px]" style={{ height: BAR_H }}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => setOpen((v) => !v)} title={open ? 'Collapse run console' : 'Expand run console'}>
        <TerminalSquare className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
        <span className="shrink-0 font-semibold text-[var(--text-primary)]">Run Console</span>
        {run ? (
          <>
            <StatusBadge status={run.status} />
            <span className="hidden md:inline truncate text-[var(--text-muted)]">{run.title || run.id.slice(0, 8)}</span>
            {total > 0 && (
              <span className="flex shrink-0 items-center gap-1.5">
                <span className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                  <span className="block h-full rounded-full transition-all duration-500" style={{ width: `${pct}%`, backgroundColor: STATUS_STYLES[tone === 'pending' ? 'running' : tone].fg }} />
                </span>
                <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                  {done}/{total}
                </span>
              </span>
            )}
            <span className="hidden sm:inline shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">{formatDuration(runDur)}</span>
          </>
        ) : (
          <span className="truncate text-[var(--text-muted)]">No run selected — click Run Workflow to execute the graph.</span>
        )}
      </button>
      {run && runActive && (
        <button
          type="button"
          onClick={() => void onCancelRun(run.id)}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--danger)]"
        >
          <CircleStop className="h-3.5 w-3.5" /> Cancel Run
        </button>
      )}
      <button type="button" className={`${BTN_GHOST} !p-1`} onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
      </button>
    </div>
  );

  if (!open) return bar;

  const runOutput = run?.output && Object.keys(run.output).length > 0 ? (run.output as Record<string, unknown>) : null;

  return (
    <div className="relative flex shrink-0 flex-col bg-[var(--bg-surface)]" style={{ height }}>
      <div onPointerDown={onResizeDown} className="group absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize" title="Drag to resize">
        <div className="mx-auto mt-[3px] h-[3px] w-12 rounded-full bg-[var(--border-strong)] opacity-0 transition-opacity group-hover:opacity-100" />
      </div>
      {bar}
      <div className="flex flex-1 min-h-0 border-t border-[var(--border-subtle)]">
        {/* Left: runs + timeline */}
        <div className="flex w-[300px] max-w-[45%] shrink-0 flex-col border-r border-[var(--border-subtle)] min-h-0">
          <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
            <History className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <select
              className="min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              value={run?.id ?? ''}
              onChange={(e) => {
                if (e.target.value) {
                  setSelKey(null);
                  void onSelectRun(e.target.value);
                }
              }}
            >
              {!run && <option value="">Select a recent run…</option>}
              {run && !recentRuns.some((r) => r.id === run.id) && <option value={run.id}>{run.title || run.id.slice(0, 8)} · {run.status}</option>}
              {recentRuns.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.status === 'completed' ? '✓' : r.status === 'failed' ? '✗' : r.status === 'running' ? '●' : '○'} {relTime(r.created_at)} · {r.status}
                  {r.title ? ` · ${r.title}` : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto p-1.5">
            {run && (
              <button
                type="button"
                onClick={() => setSelKey('__run__')}
                className={`mb-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left ${selKey === '__run__' ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'}`}
              >
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span className="flex-1 text-[11.5px] font-semibold text-[var(--text-primary)]">Run summary</span>
                <span className="font-mono text-[10px] text-[var(--text-muted)]">{formatDuration(runDur)}</span>
              </button>
            )}
            {ordered.length === 0 && (
              <p className="px-2 py-4 text-center text-[11px] text-[var(--text-muted)]">{run ? 'Waiting for steps to be scheduled…' : 'Runs of this workflow appear here.'}</p>
            )}
            <ol className="relative">
              {ordered.map((n, i) => {
                const t = statusTone(n.status);
                const st = STATUS_STYLES[t];
                const isSel = shown?.node_key === n.node_key && selKey !== '__run__';
                const color = stepColor(n.node_type);
                return (
                  <li key={n.id || n.node_key} className="relative">
                    {i < ordered.length - 1 && <span className="absolute left-[17px] top-7 bottom-[-4px] w-px bg-[var(--border-subtle)]" />}
                    <button
                      type="button"
                      onClick={() => {
                        setSelKey(n.node_key);
                        onFocusNode(n.node_key);
                      }}
                      className={`relative flex w-full items-start gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors ${isSel ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'}`}
                    >
                      <span className="relative mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md" style={{ backgroundColor: tint(color, 16), color }}>
                        <StepTypeIcon nodeType={n.node_type} className="h-3 w-3" />
                        <span className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full border border-[var(--bg-surface)] ${t === 'running' ? 'animate-pulse' : ''}`} style={{ backgroundColor: st.fg }} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[11.5px] font-semibold text-[var(--text-primary)]">{n.title || titleFor(n.node_key)}</span>
                        <span className="flex items-center gap-1.5 text-[10px]">
                          <span style={{ color: st.fg }} className="font-semibold">
                            {st.label}
                          </span>
                          <span className="font-mono text-[var(--text-muted)]">{formatDuration(runNodeDurationMs(n))}</span>
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>

        {/* Right: detail viewer */}
        <div className="flex min-w-0 flex-1 flex-col min-h-0">
          <div className="flex items-center gap-1 border-b border-[var(--border-subtle)] px-2.5 py-1">
            {(
              [
                { id: 'output', label: 'Formatted Output', icon: Activity },
                { id: 'json', label: 'Raw JSON Input/Output', icon: FileJson },
                { id: 'logs', label: 'Execution Logs', icon: ScrollText },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-semibold transition-colors ${
                  tab === t.id ? 'bg-[var(--bg-subtle)] text-[var(--text-primary)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <t.icon className="h-3 w-3" />
                <span className="hidden sm:inline">{t.label}</span>
              </button>
            ))}
            <div className="flex-1" />
            {shown && <span className="hidden md:inline truncate font-mono text-[10.5px] text-[var(--text-muted)]">{shown.node_key}</span>}
            <button
              type="button"
              className={`${BTN_GHOST} !p-1`}
              title="Copy"
              onClick={() => {
                const payload =
                  tab === 'logs'
                    ? shown?.logs || run?.logs || ''
                    : tab === 'json'
                      ? safeStringify(shown ? { input: shown.input_data, output: shown.output_data } : run?.output ?? {})
                      : safeStringify(shown ? shown.output_data : runOutput ?? run?.result_summary ?? '');
                void navigator.clipboard?.writeText(payload);
              }}
            >
              <ClipboardCopy className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-auto p-3">
            {!run && <p className="text-[11.5px] text-[var(--text-muted)]">Select a run from the list or start a new run.</p>}
            {run && tab === 'output' && (
              <div className="space-y-2">
                {shown ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">{shown.title || titleFor(shown.node_key)}</span>
                      <StatusBadge status={shown.status} />
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)]">{formatDuration(runNodeDurationMs(shown))}</span>
                    </div>
                    {shown.error && (
                      <div className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-2 text-[11.5px] text-[var(--danger)] whitespace-pre-wrap break-words">{shown.error}</div>
                    )}
                    {shown.status === 'running' && (!shown.output_data || Object.keys(shown.output_data).length === 0) ? (
                      <p className="text-[11.5px] text-[var(--text-muted)]">Executing… output will stream in when the step completes.</p>
                    ) : (
                      <OutputView output={shown.output_data} />
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">{run.title || 'Workflow run'}</span>
                      <StatusBadge status={run.status} />
                    </div>
                    {run.error && <div className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-2 text-[11.5px] text-[var(--danger)] whitespace-pre-wrap break-words">{run.error}</div>}
                    {run.result_summary && (
                      <pre className="whitespace-pre-wrap break-words rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5 font-mono text-[11.5px] text-[var(--text-primary)]">{run.result_summary}</pre>
                    )}
                    {runOutput && <OutputView output={runOutput} compact />}
                    {!run.result_summary && !runOutput && !run.error && <p className="text-[11.5px] text-[var(--text-muted)]">{runActive ? 'Run in progress…' : 'No run-level output.'}</p>}
                  </>
                )}
              </div>
            )}
            {run && tab === 'json' && (
              <div className="grid gap-3 lg:grid-cols-2">
                <div className="min-w-0">
                  <div className="mb-1 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">{shown ? 'Input data' : 'Run prompt'}</div>
                  <pre className="max-h-[60vh] overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">
                    {shown ? safeStringify(shown.input_data ?? {}) : run.prompt || '—'}
                  </pre>
                  {shown?.config && (
                    <>
                      <div className="mb-1 mt-2 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">Resolved config</div>
                      <pre className="max-h-[40vh] overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">{safeStringify(shown.config)}</pre>
                    </>
                  )}
                </div>
                <div className="min-w-0">
                  <div className="mb-1 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">Output data</div>
                  <pre className="max-h-[60vh] overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">
                    {safeStringify(shown ? shown.output_data ?? {} : run.output ?? {})}
                  </pre>
                </div>
              </div>
            )}
            {run && tab === 'logs' && (
              <pre className="min-h-full whitespace-pre-wrap break-words rounded-md border border-[var(--border-subtle)] bg-[#0b0d12] p-2.5 font-mono text-[10.5px] leading-relaxed text-slate-300">
                {(shown ? shown.logs : run.logs) || (shown ? `[${shown.node_key}] no logs captured` : 'No run logs.')}
              </pre>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default WorkflowRunConsole;
