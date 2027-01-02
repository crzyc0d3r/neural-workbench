import { useMemo, useState } from 'react';
import { structuredPatch } from 'diff';
import { ArrowRight, FileCode2, GitFork, History, Search } from 'lucide-react';
import { api } from '../../lib/api';
import { formatDateTime } from '../../lib/agents';
import type { SnapshotComparison, SnapshotFilePair, WorkspaceFileDto, WorkspaceSnapshotDto } from '../../types/api';
import { ScrollRows } from './FileBrowser';
import { FileDetails, FileDownload, fileSize } from '../FileBlob';
import { CopyButton } from '../CopyButton';
import { useProjectResource } from './useProjectResource';

interface ChangeProps {
  workspaceId: string;
  history: { snapshots: WorkspaceSnapshotDto[]; has_more: boolean };
  latest: { data?: SnapshotComparison; error?: string };
  files: WorkspaceFileDto[];
  initialPath: string;
  onOpenFile: (path: string) => void;
  onImpact: (baseId?: string) => void;
}

export function SnapshotChanges({ workspaceId, history, latest, files, initialPath, onOpenFile, onImpact }: ChangeProps) {
  const [snapshots, setSnapshots] = useState(history.snapshots);
  const [more, setMore] = useState(history.has_more);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [to, setTo] = useState(snapshots[0].id);
  const [from, setFrom] = useState('');
  const [active, setActive] = useState(initialPath);
  const [query, setQuery] = useState('');
  const target = snapshots.find(s => s.id === to)!;
  const isLatest = !from && to === snapshots[0].id;
  const result = useProjectResource(isLatest ? '' : `${to}:${from}`, () => api.snapshotChanges(workspaceId, to, from));
  const comparison = isLatest ? latest : result;
  const matches = comparison.data?.changes.filter(c => c.path.toLowerCase().includes(query.trim().toLowerCase()));
  const selected = matches?.find(c => c.path === active) ?? matches?.[0];
  const path = selected?.path;
  const pair = useProjectResource(path ? `${to}:${from}:${path}` : '', () => api.snapshotFile(workspaceId, to, path!, from));
  const counts = useMemo(() => {
    const map = { added: 0, deleted: 0, modified: 0 };
    comparison.data?.changes.forEach(c => { map[c.kind]++; });
    return map;
  }, [comparison.data]);

  async function older() {
    setLoading(true);
    setError('');
    try {
      const res = await api.snapshotHistory(workspaceId, snapshots.at(-1)?.id);
      setSnapshots(prev => [...prev, ...res.snapshots]);
      setMore(res.has_more);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load older snapshots.');
    } finally {
      setLoading(false);
    }
  }

  const options = snapshots.map(s => <option key={s.id} value={s.id}>
    {formatDateTime(s.created_at)} · {s.message || s.branch} · {s.id.slice(0, 7)}
  </option>);
  return (
    <div className="project-history ui-card">
      <div className="project-compare">
        <History size={17} />
        <label>From
          <select className="ui-select" value={from} onChange={e => { setFrom(e.target.value); setQuery(''); }}>
            <option value="">{target.parent_snapshot_id ? `Parent · ${target.parent_snapshot_id.slice(0, 7)}` : 'Empty workspace'}</option>
            {options}
          </select>
        </label>
        <ArrowRight size={16} />
        <label>To
          <select className="ui-select" value={to} onChange={e => { setTo(e.target.value); setQuery(''); }}>
            {options}
          </select>
        </label>
        {more && <button className="ui-btn-ghost" disabled={loading} onClick={older}>{loading ? 'Loading…' : 'Load older'}</button>}
        <button type="button" className="ui-btn-secondary" disabled={to !== snapshots[0].id || !comparison.data?.changes.length}
          title={to !== snapshots[0].id ? 'Choose the latest snapshot as the destination to analyze current dependencies.' : 'Find affected code and tests'}
          onClick={() => onImpact(from || undefined)}><GitFork size={15} /> Analyze impact</button>
      </div>
      {error && <p role="alert" className="px-4 pb-2 text-[var(--danger)]">{error}</p>}
      <div className="project-split">
        <aside className="project-rail">
          <div className="project-rail-header">
            <div className="flex items-center flex-wrap gap-x-3 text-xs">
              <span className="project-kind added">{counts.added} added</span>
              <span className="project-kind modified">{counts.modified} modified</span>
              <span className="project-kind deleted">{counts.deleted} deleted</span>
            </div>
            <div className="project-search">
              <Search size={14} />
              <input className="ui-input" aria-label="Filter changes" value={query}
                placeholder="Filter changes…" onChange={e => setQuery(e.target.value)} />
            </div>
          </div>
          {matches && <ScrollRows length={matches.length} height={31} className="project-tree" focusIndex={matches.findIndex(c => c.path === path)}>
            {i => {
              const change = matches[i];
              return (
                <button className="project-row" title={change.path} key={change.path} aria-current={change.path === path}
                  onClick={() => setActive(change.path)}>
                  <span title={change.kind} className={`project-kind ${change.kind}`}>{change.kind[0].toUpperCase()}</span>
                  <span>{change.path}</span>
                </button>
              );
            }}
          </ScrollRows>}
        </aside>
        <article className="project-preview">
          <div className="project-file-heading">
            <FileCode2 size={15} />
            <span className="project-path" title={path}>{path || 'Comparison'}</span>
            {path && files.some(f => f.file_path === path) && (
              <button className="ui-btn-ghost" onClick={() => onOpenFile(path)}>Open current file</button>
            )}
          </div>
          <div className="project-file-info">
            <span>{target.machine_name}</span><span>{target.branch}</span>
            <span className="truncate" title={target.message}>{target.message || 'Workspace snapshot'}</span>
          </div>
          {comparison.error || pair.error ? <p className="project-empty" role="alert">{comparison.error || pair.error}</p>
            : !comparison.data ? <p className="project-empty">Comparing snapshots…</p>
            : !path ? <p className="project-empty">{comparison.data.changes.length ? 'No matching paths.' : 'These snapshots have identical files.'}</p>
            : !pair.data ? <p className="project-empty">Loading diff…</p>
            : <Diff key={`${to}:${from}:${path}`} pair={pair.data} workspaceId={workspaceId}
                comparison={comparison.data} />}
        </article>
      </div>
    </div>
  );
}

function diffRows(pair: SnapshotFilePair) {
  const previous = pair.before?.content ?? '';
  const next = pair.after?.content ?? '';
  if (previous.length + next.length > 2_000_000) return null;
  const patch = structuredPatch(pair.path, pair.path, previous, next, '', '', { context: 4, timeout: 100 });
  if (!patch) return null;
  const rows: { old?: number; next?: number; content: string; kind: string }[] = [];
  let added = 0;
  let deleted = 0;
  for (const hunk of patch.hunks) {
    let left = hunk.oldStart;
    let right = hunk.newStart;
    rows.push({ content: `@@ -${left},${hunk.oldLines} +${right},${hunk.newLines} @@`, kind: 'hunk' });
    for (const content of hunk.lines) {
      const kind = content.startsWith('+') ? 'added' : content.startsWith('-') ? 'deleted' : '';
      if (kind === 'added') added++;
      if (kind === 'deleted') deleted++;
      const note = content.startsWith('\\');
      rows.push({
        old: kind === 'added' || note ? undefined : left++,
        next: kind === 'deleted' || note ? undefined : right++,
        content, kind,
      });
    }
  }
  return { rows, added, deleted };
}

function Diff({ pair, workspaceId, comparison }: {
  pair: SnapshotFilePair;
  workspaceId: string;
  comparison: SnapshotComparison;
}) {
  const omitted = [pair.before, pair.after].some(side => side?.is_binary || side?.content_omitted);
  const result = useMemo(() => omitted ? null : diffRows(pair), [pair, omitted]);
  const [version, setVersion] = useState<'diff' | 'before' | 'after'>(
    result ? 'diff' : pair.after ? 'after' : 'before',
  );
  const side = version === 'diff' ? null : pair[version];
  const snapshotId = version === 'before' ? comparison.base_id : comparison.snapshot_id;
  const hidden = side?.is_binary || side?.content_omitted;
  const content = hidden ? null : side?.content;
  const lines = useMemo(() => content ? content.replace(/\r?\n$/, '').split(/\r?\n/) : [], [content]);
  return (
    <>
      <div className="project-versions">
        {result && <button aria-pressed={version === 'diff'} onClick={() => setVersion('diff')}>Diff</button>}
        {pair.before && <button aria-pressed={version === 'before'} onClick={() => setVersion('before')}>Before</button>}
        {pair.after && <button aria-pressed={version === 'after'} onClick={() => setVersion('after')}>After</button>}
        {side && snapshotId && <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-[var(--text-secondary)]" title={snapshotId}>
            {fileSize(side.byte_size)} · {snapshotId.slice(0, 7)}
          </span>
          <FileDownload key={version} label={`Download ${version}`} workspaceId={workspaceId} path={pair.path} snapshotId={snapshotId} />
          {content != null && <CopyButton size="xs" text={content} />}
        </div>}
        {result && version === 'diff' && (
          <span className="ml-auto text-xs font-mono">
            <span className="project-kind added">+{result.added}</span>
            <span className="project-kind deleted ml-3">−{result.deleted}</span>
          </span>
        )}
      </div>
      {!result && !omitted && <p className="project-file-info">Large change. View individual versions above.</p>}
      {side && hidden && snapshotId ? (
        <FileDetails key={snapshotId} path={pair.path} workspaceId={workspaceId} snapshotId={snapshotId}
          bytes={side.byte_size} binary={side.is_binary} />
      ) : version === 'diff' && result?.rows.length
        ? <ScrollRows key="diff" length={result.rows.length} height={22} className="project-source">
            {i => {
              const row = result.rows[i];
              return (
                <div className={`project-line ${row.kind}`} key={i}>
                  <span>{row.old}</span><span>{row.next}</span><code>{row.content}</code>
                </div>
              );
            }}
          </ScrollRows>
        : lines.length
          ? <ScrollRows key={version} length={lines.length} height={22} className="project-source">
              {i => <div className="project-line" key={i}><span>{i + 1}</span><code>{lines[i]}</code></div>}
            </ScrollRows>
          : <p className="project-empty">Empty file.</p>}
    </>
  );
}
