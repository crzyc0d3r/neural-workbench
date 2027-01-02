import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle, ArrowRight, CheckCircle2, History, Loader2, Pause, Play, RefreshCw, ScanText, X,
} from 'lucide-react';
import { formatDateTime } from '../../lib/agents';
import { api } from '../../lib/api';
import type { IngestionConnectorDto, SyncJob, SyncJobRequest, SyncMode } from '../../types/api';

const modes = {
  full: {
    name: 'Full history',
    icon: History,
    detail: 'Backfill available history in batches, including older records. Skip duplicates.',
  },
  incremental: {
    name: 'Incremental',
    icon: RefreshCw,
    detail: 'Check for new and changed records. Sources without a change feed may require a rescan to detect duplicates.',
  },
  reindex: {
    name: 'Reindex',
    icon: ScanText,
    detail: 'Re-read existing records and queue fresh embeddings without deleting memories. This can use model capacity.',
  },
} satisfies Record<SyncMode, object>;

export function historyActive(job?: SyncJob) {
  return !!job && ['queued', 'running', 'retrying', 'paused'].includes(job.status);
}

export function connectorBatchSize(c: IngestionConnectorDto) {
  const limit = Number(c.config?.max_messages ?? c.config?.max_items);
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
}

const fmt = (n: number) => n.toLocaleString();
function range(since?: string | null, until?: string | null) {
  if (since && until) return since === until ? since : `${since} – ${until}`;
  if (since) return `From ${since}`;
  return until ? `Through ${until}` : 'All dates';
}

function JobState({ job }: { job: SyncJob }) {
  const done = job.status === 'completed';
  const waiting = job.status === 'paused' || job.status === 'retrying';
  const color = done ? 'success' : waiting ? 'warning' : job.status === 'failed' ? 'danger'
    : job.status === 'cancelled' ? 'text-secondary' : 'accent';
  const Icon = done ? CheckCircle2 : job.status === 'paused' ? Pause
    : job.status === 'failed' ? AlertCircle : job.status === 'cancelled' ? X : Loader2;
  return (
    <span className="inline-flex items-center gap-1.5 font-medium capitalize" style={{ color: `var(--${color})` }}>
      <Icon size={14} className={Icon === Loader2 ? 'motion-safe:animate-spin' : ''} aria-hidden="true" />
      {job.status}
    </span>
  );
}

export function HistorySummary({ job, onOpen }: { job: SyncJob; onOpen: () => void }) {
  return (
    <button type="button" className="flex items-center text-left w-full flex-wrap gap-x-3 gap-y-1 text-xs px-4 py-2.5 bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] cursor-pointer"
      onClick={onOpen} aria-haspopup="dialog">
      <span className="font-medium">{modes[job.mode].name}</span>
      <JobState job={job} />
      {job.follow_updates && job.status === 'completed' && <span>Following updates</span>}
      <span className="text-[var(--text-secondary)] tabular-nums">
        {fmt(job.scanned)}{job.available == null ? '' : ` of ${fmt(job.available)}`} scanned · {fmt(job.created)} new · {fmt(job.updated)} updated
      </span>
      <span className="ml-auto inline-flex items-center gap-1 font-medium text-[var(--accent)]">
        {historyActive(job) || job.status === 'failed' ? 'Manage' : 'View results'} <ArrowRight size={13} />
      </span>
    </button>
  );
}

function JobProgress({ job }: { job: SyncJob }) {
  const target = job.available == null ? null : Math.min(job.available, job.max_items ?? job.available);
  const remaining = target == null ? null : Math.max(0, target - job.scanned);
  const stats = [
    ['Scanned', job.scanned], ['Processed', job.processed], ['Created', job.created],
    ['Updated', job.updated], ['Skipped', job.skipped], ['Deferred', job.deferred],
  ] as const;
  return (
    <div className="space-y-4" data-testid="history-progress">
      <div>
        <div className="flex items-center justify-between gap-2 flex-wrap font-semibold text-sm" role="status">
          {modes[job.mode].name} <JobState job={job} />
        </div>
        <p className="mt-1 text-xs text-[var(--text-secondary)]">
          {range(job.since, job.until)} · {job.batch_size} per batch · {job.max_items == null ? 'No scan limit' : `Scan limit ${fmt(job.max_items)}`}
        </p>
      </div>
      <dl className="ui-subtle grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-4 p-4">
        {stats.map(([name, count]) => (
          <div key={name}>
            <dt className="text-xs text-[var(--text-secondary)]">{name}</dt>
            <dd className="font-semibold tabular-nums text-lg break-words">{fmt(count)}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-1.5 text-xs text-[var(--text-secondary)]">
        <div className="flex justify-between flex-wrap gap-2 tabular-nums">
          <span>{job.available == null ? 'Source total unknown' : `${fmt(job.available)} available`}</span>
          {remaining != null && <span>{fmt(remaining)} remaining in scope</span>}
        </div>
        {target != null && target > 0 && (
          <div role="progressbar" aria-label="History scan" aria-valuemin={0} aria-valuemax={target}
            aria-valuenow={Math.min(job.scanned, target)} className="overflow-hidden rounded-full h-1.5 bg-[var(--border)]">
            <div className="h-full bg-[var(--accent)] transition-[width]" style={{ width: `${Math.min(100, job.scanned * 100 / target)}%` }} />
          </div>
        )}
        {job.processed > job.scanned && <p>Processed includes work already saved in the current batch. Scanned advances when that batch finishes.</p>}
        {job.available != null && (job.since || job.until) && <p>Listing totals can include records outside the date range.</p>}
      </div>
      {job.max_items != null && job.scanned >= job.max_items && (
        <p className="text-[var(--warning)]">Scan limit reached. There may be more history at the source.</p>
      )}
      {(job.last_error || job.failed > 0 || job.next_retry_at) && (
        <div className={job.last_error ? 'rounded-lg bg-[var(--warning-soft)] text-[var(--warning)] p-3 space-y-1' : 'text-xs text-[var(--text-secondary)]'}>
          {job.failed > 0 && <p>{fmt(job.failed)} {job.last_error ? 'failed' : 'earlier failed'} {job.failed === 1 ? 'attempt' : 'attempts'}</p>}
          {job.last_error && <p className="break-words">{job.last_error}</p>}
          {job.status === 'retrying' && job.next_retry_at && <p>Next retry · {formatDateTime(job.next_retry_at)}</p>}
        </div>
      )}
      <p className="text-xs text-[var(--text-secondary)]">
        {job.finished_at ? 'Finished' : 'Last update'} · {formatDateTime(job.finished_at ?? job.updated_at)}
      </p>
    </div>
  );
}

interface Props {
  connector: IngestionConnectorDto;
  job?: SyncJob;
  refreshError: boolean;
  onRefresh: (job?: SyncJob) => void;
  onClose: () => void;
}

export function ConnectorHistory({ connector, job, refreshError, onRefresh, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [step, setStep] = useState<'configure' | 'review' | 'progress' | 'cancel'>(job ? 'progress' : 'configure');
  const [mode, setMode] = useState<SyncMode>('full');
  const [batch, setBatch] = useState(String(connectorBatchSize(connector)));
  const [cap, setCap] = useState('');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [follow, setFollow] = useState(false);
  const restricted = Boolean(cap || since || until);
  const followUpdates = follow && !restricted;
  const following = job?.status === 'completed' && job.follow_updates;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const active = historyActive(job);
  const canResume = job?.status === 'failed' || job?.status === 'paused';
  const invalidRange = !!since && !!until && since > until;
  const mcp = connector.connector_type === 'mcp_source';

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  // Do not let a stale review or cancellation target a replacement job from another client.
  useEffect(() => {
    if (job?.id) {
      setError('');
      setStep('progress');
    }
  }, [job?.id]);

  useEffect(() => {
    heading.current?.focus();
    dialog.current?.scrollTo(0, 0);
  }, [step]);

  function review(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!invalidRange && !active) setStep('review');
  }

  async function submit(request: SyncJobRequest) {
    if (sending) return;
    setSending(true);
    setError('');
    try {
      const result = await api.connectorHistory(connector.id, request);
      onRefresh(result);
      setStep('progress');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update this job. Check its status before retrying.');
      onRefresh();
    } finally {
      setSending(false);
    }
  }

  const viewing = !!job && (active || step === 'progress' || step === 'cancel');
  const cancelling = step === 'cancel' && active;
  const title = cancelling ? 'Cancel this job?' : viewing ? 'History progress' : step === 'review' ? 'Review sync' : 'Sync history';
  return (
    <dialog ref={dialog} aria-labelledby="history-title" className="ui-card m-auto w-[min(35rem,94vw)] max-h-[92dvh] overflow-y-auto scroll-pb-20 backdrop:bg-slate-950/55"
      onCancel={(e) => { e.preventDefault(); if (!sending) onClose(); }}>
      <header className="px-5 py-4 border-b ui-divider flex items-center gap-3">
        <span className="rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] shrink-0 p-2"><History size={18} /></span>
        <div className="flex-1 min-w-0">
          <h2 className="text-base font-semibold outline-none" id="history-title" ref={heading} tabIndex={-1}>{title}</h2>
          <p className="text-xs text-[var(--text-secondary)] mt-0.5 truncate" title={connector.name}>{connector.name} · {connector.topic_slug}</p>
        </div>
        <button className="ui-btn-ghost !p-2" aria-label="Close history" disabled={sending} onClick={onClose}><X size={16} /></button>
      </header>
      <div className="text-[13px] px-5 py-4 space-y-4">
        {viewing && job ? (
          <>
            <JobProgress job={job} />
            {job.follow_updates && (
              <div className="rounded-lg p-3 text-xs leading-relaxed bg-[var(--accent-soft)]">
                {following ? 'Following updates.' : 'After a successful run, Brain will follow updates.'}{' '}
                {connector.enabled ? 'Scheduled syncs will check for new and changed records.' :
                  'Automatic sync is paused. Resume auto-sync to start scheduled checks.'}
                {following && (
                  <div className="flex flex-wrap items-center gap-2 mt-2">
                    <button className="ui-btn-secondary" disabled={sending}
                      onClick={() => void submit({ action: 'unfollow', id: job.id })}>Stop following</button>
                    <span className="text-[var(--text-secondary)]">Returns scheduling to one batch per sync.</span>
                  </div>
                )}
              </div>
            )}
            {cancelling ? (
              <p>The current batch may finish. Saved work stays in Brain. Cancelled jobs cannot be resumed.</p>
            ) : active ? (
              <p className="text-[var(--text-secondary)]">
                {job.status === 'paused' ? 'Wait for the current batch to finish before resuming from the saved position.' :
                  'You can close this window. Pause and cancel take effect by the end of the current batch.'}
              </p>
            ) : job.status === 'failed' ? (
              <p>Resume if the connector settings are unchanged. Otherwise start a new job.</p>
            ) : job.mode === 'reindex' && job.status === 'completed' ? (
              <p>Embedding work runs separately. Check Analytics for the remaining queue.</p>
            ) : null}
          </>
        ) : step === 'review' ? (
          <>
            <h3 className="font-semibold">{modes[mode].name}</h3>
            <p>{modes[mode].detail}</p>
            <dl className="ui-subtle p-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 [&_dt]:text-[var(--text-secondary)]">
              <dt>Date range</dt><dd>{range(since, until)}</dd>
              <dt>Batch size</dt><dd>{batch}</dd>
              <dt>Total scan limit</dt><dd>{cap ? fmt(Number(cap)) : 'Unlimited'}</dd>
              <dt>After completion</dt>
              <dd>{followUpdates ? 'Follow updates' : 'One batch per scheduled sync'}{!connector.enabled && ' · Auto-sync paused'}</dd>
            </dl>
            {following && !followUpdates && <p className="text-[var(--warning)]">Starting this job replaces the previous job and stops following updates.</p>}
            <p className="text-[var(--text-secondary)]">
              {cap ? 'The scan limit counts records checked, including skipped items.' :
                'This job can scan the entire available source. Large imports can take time and use storage and model capacity.'}
              {' '}You can pause or cancel it from History.
            </p>
          </>
        ) : (
          <form id="history-form" onSubmit={review} className="space-y-4">
            <p className="text-[var(--text-secondary)]">
              <b>Sync</b> runs one batch. History runs multiple batches in the background and leaves automatic sync {connector.enabled ? 'enabled' : 'paused'}.
            </p>
            <fieldset className="space-y-2">
              <legend className="sr-only">Sync mode</legend>
              {(Object.keys(modes) as SyncMode[]).map((key) => {
                const { name, icon: Icon, detail } = modes[key];
                return (
                  <label key={key} className={`flex items-start gap-3 cursor-pointer border rounded-lg p-3 ${mode === key
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]' : 'ui-divider hover:bg-[var(--bg-subtle)]'}`}>
                    <Icon size={16} className="text-[var(--accent)] shrink-0 mt-0.5" />
                    <span className="flex-1"><span className="font-semibold">{name}</span>
                      <span className="block text-xs text-[var(--text-secondary)] mt-0.5 leading-relaxed">{detail}</span>
                    </span>
                    <input type="radio" name="mode" checked={mode === key} value={key} onChange={() => setMode(key)}
                      aria-label={name} className="mt-1 accent-[var(--accent)]" />
                  </label>
                );
              })}
            </fieldset>
            {mcp && <p className="text-xs text-[var(--text-secondary)]">MCP history reads resources only. Use Sync for a one-time tool call.</p>}
            <div className="grid gap-3 min-[410px]:grid-cols-2">
              <label className="min-w-0">
                <span className="ui-label">From</span>
                <input type="date" className="ui-input" value={since} onChange={(e) => setSince(e.target.value)} max={until || undefined} />
              </label>
              <label className="min-w-0">
                <span className="ui-label">Through</span>
                <input type="date" className="ui-input" value={until} onChange={(e) => setUntil(e.target.value)} min={since || undefined} />
              </label>
              <p className="text-xs text-[var(--text-secondary)] min-[410px]:col-span-2">
                {invalidRange ? <span role="alert" className="text-[var(--danger)]">The end date must be on or after the start date.</span> :
                  'Both dates are inclusive. Leave blank for all dates. Date filters skip records with unknown dates.'}
              </p>
              <label className="min-w-0">
                <span className="ui-label">Batch size</span>
                <input className="ui-input" type="number" min={1} max={200} required step={1} value={batch} onChange={(e) => setBatch(e.target.value)} />
                <span className="block text-xs mt-1 text-[var(--text-secondary)]">1–200 records per batch</span>
              </label>
              <label className="min-w-0">
                <span className="ui-label">Total scan limit</span>
                <input className="ui-input" type="number" min={1} step={1} max={Number.MAX_SAFE_INTEGER} value={cap} placeholder="Unlimited" onChange={(e) => setCap(e.target.value)} />
                <span className="block text-xs mt-1 text-[var(--text-secondary)]">Across all batches, including skips</span>
              </label>
            </div>
            <label className={`flex items-start gap-2.5 ${restricted ? 'text-[var(--text-muted)]' : 'cursor-pointer'}`}>
              <input type="checkbox" className="mt-1 accent-[var(--accent)]" checked={followUpdates} disabled={restricted}
                onChange={e => setFollow(e.target.checked)} aria-label="Keep up to date automatically" />
              <span>
                <span className="font-medium">Keep up to date automatically</span>
                <span className="block text-xs text-[var(--text-secondary)] mt-1">
                  {restricted ? 'Clear both dates and the total scan limit to follow updates.' :
                    'After success, scheduled syncs use incremental checks. Without a change feed, each check can scan the entire source.'}
                  {!connector.enabled && ' Scheduled checks stay paused until you resume auto-sync.'}
                </span>
              </span>
            </label>
          </form>
        )}
        {refreshError && <p role="alert" className="text-[var(--warning)]">Could not refresh. Displayed progress may be out of date.</p>}
        {error && <p role="alert" className="text-[var(--danger)] break-words">{error}</p>}
      </div>
      <footer className="sticky bottom-0 bg-[var(--bg-surface)] flex justify-end gap-2 flex-wrap px-5 py-4 border-t ui-divider">
        {sending ? <span role="status" className="text-[13px] inline-flex items-center gap-2 py-2"><Loader2 size={15} className="animate-spin" />Updating…</span>
          : viewing && job ? cancelling ? (
            <>
              <button type="button" className="ui-btn-secondary" onClick={() => setStep('progress')}>Keep job</button>
              <button type="button" className="ui-btn-danger" onClick={() => void submit({ action: 'cancel', id: job.id })}>Confirm cancellation</button>
            </>
          ) : (
            <>
              {active && <button type="button" className="ui-btn-danger mr-auto" onClick={() => setStep('cancel')}>Cancel job</button>}
              {!active && <button type="button" className="ui-btn-secondary" onClick={onClose}>Close</button>}
              {canResume && <button type="button" className="ui-btn-primary" onClick={() => void submit({ action: 'resume', id: job.id })}><Play size={14} />Resume job</button>}
              {active && !canResume && <button type="button" className="ui-btn-secondary" onClick={() => void submit({ action: 'pause', id: job.id })}><Pause size={14} />Pause job</button>}
              {!active && <button type="button" className={canResume ? 'ui-btn-secondary' : 'ui-btn-primary'} onClick={() => { setError(''); setStep('configure'); }}>New sync</button>}
            </>
          ) : step === 'review' ? (
            <>
              <button type="button" className="ui-btn-secondary" onClick={() => { setError(''); setStep('configure'); }}>Back</button>
              <button type="button" className="ui-btn-primary" disabled={refreshError} onClick={() => void submit({
                action: 'start', mode, batch_size: Number(batch), max_items: cap ? Number(cap) : null,
                since: since || undefined, until: until || undefined, follow_updates: followUpdates,
              })}><Play size={14} />Start {modes[mode].name.toLowerCase()}</button>
            </>
          ) : (
            <>
              <button type="button" className="ui-btn-secondary" onClick={onClose}>Cancel</button>
              <button type="submit" form="history-form" className="ui-btn-primary" disabled={invalidRange || refreshError}>Review sync <ArrowRight size={14} /></button>
            </>
          )}
      </footer>
    </dialog>
  );
}
