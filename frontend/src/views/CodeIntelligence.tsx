import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowRight, Braces, ChevronRight, Download, FileCode2, FileText,
  GitBranch, GitFork, GitPullRequest, Loader2, Network, Route, ScanSearch, Search, X,
} from 'lucide-react';
import { api } from '../lib/api';
import type { WorkspaceSnapshotDto } from '../types/api';
import { GraphTools } from '../components/projects/GraphTools';
import type { AnalysisMode, AnalysisQuery, CodeAnalysis, CodeEdge, CodeNode } from '../types/intelligence';
import { CodeMap, communityColor } from '../components/projects/CodeMap';
import './code-intelligence.css';

interface Props {
  workspaceId: string;
  path?: string;
  nodeId?: string;
  snapshotId?: string;
  initialBaseId?: string;
  initialMode?: 'changes';
  onChanged?: () => void;
  onOpenFile: (path: string, line?: number) => void;
}

type Hit = Pick<CodeNode, 'id' | 'name' | 'path' | 'line'>;

const actions = [
  { mode: 'context', label: 'Context', icon: ScanSearch },
  { mode: 'impact', label: 'Impact', icon: GitFork },
  { mode: 'dependencies', label: 'Dependencies', icon: Network },
  { mode: 'trace', label: 'Trace', icon: Route },
  { mode: 'flows', label: 'Call flows', icon: GitBranch },
] as const;

const headings: Record<AnalysisMode, string> = {
  context: 'Direct relationships',
  impact: 'Upstream impact',
  dependencies: 'Downstream dependencies',
  trace: 'Shortest directed path',
  overview: 'Workspace map',
  changes: 'Snapshot impact',
  flows: 'Call flows',
};

function FileSearch({ workspaceId, onPick, target = false }: {
  workspaceId: string;
  onPick: (hit: Hit) => void;
  target?: boolean;
}) {
  const [text, setText] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(false);
  const query = text.trim();

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api.analyzeCode(workspaceId, { mode: 'context', query, limit: 20 }, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        setHits(result.matches);
        setStatus(result.matches.length ? '' : 'No indexed files, symbols or sources match.');
      }).catch(() => { if (!controller.signal.aborted) setStatus('Search failed. Try again.'); });
    }, 300);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [query, workspaceId]);

  const choose = (node: Hit) => {
    setOpen(false);
    setText('');
    onPick(node);
  };
  const label = target ? 'Trace to a file or symbol' : 'Find a file or symbol';
  return <div className="ci-search" onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }} onKeyDown={e => {
    if (e.key === 'Escape') setOpen(false);
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement && open && query && hits[0]) choose(hits[0]);
  }}>
    <Search size={15}/>
    <input autoFocus={target} placeholder={target ? label : 'Search files, symbols and sources'} aria-label={label} className="ui-input" value={text}
      onChange={e => {
        if (query !== e.target.value.trim()) { setHits([]); setStatus('Searching…'); }
        setText(e.target.value); setOpen(true);
      }} onFocus={() => setOpen(true)} />
    {open && query && <div className="ci-results ui-card">
      {status && <p role="status">{status}</p>}
      {hits.map(hit => <button key={hit.id} onClick={() => choose(hit)}>
        {hit.line ? <Braces size={15}/> : <FileText size={15}/>}
        <span><strong>{hit.name}</strong><small>{hit.path}{hit.line ? `:${hit.line}` : ''}</small></span>
      </button>)}
    </div>}
  </div>;
}

function NodeRow({ node, onClick, detail, badge }: {
  node: CodeNode;
  onClick: (node: CodeNode) => void;
  detail?: string;
  badge?: string;
}) {
  return <button className="ci-row" onClick={() => onClick(node)} title={node.path}>
    <i style={{ background: node.change === 'deleted' ? 'var(--danger)' : communityColor(node.community) }}/>
    <span><strong>{node.name}</strong><small>{detail ?? node.path}</small></span>
    {badge && <b>{badge}</b>}
    <ChevronRight size={14}/>
  </button>;
}

function Evidence({ node, data, onSelect, onOpenFile, onSource }: {
  node: CodeNode;
  data: CodeAnalysis;
  onSelect: (node: CodeNode) => void;
  onOpenFile: Props['onOpenFile'];
  onSource: (id: string) => void;
}) {
  const related = data.edges.filter(e => e.source === node.id || e.target === node.id);
  const nodes = new Map(data.nodes.map(n => [n.id, n]));
  function link(edge: CodeEdge) {
    const outgoing = edge.source === node.id;
    const other = nodes.get(outgoing ? edge.target : edge.source)!;
    const from = nodes.get(edge.source)!;
    const reverse: Record<string, string> = {
      imports: 'Imported by', calls: 'Called by', references: 'Referenced by',
      contains: 'Member of', defines: 'Defined in',
      mentions: 'Mentioned by', describes: 'Described by', uses: 'Used by', implements: 'Implemented by',
      requires: 'Required by', depends_on: 'Dependency of', extends: 'Extended by', processes: 'Processed by',
    };
    const relationship = outgoing ? edge.relation.replaceAll('_', ' ') : reverse[edge.relation] ?? '← ' + edge.relation.replaceAll('_', ' ');
    return <div key={edge.source + edge.target + edge.relation} className="ci-evidence">
      <NodeRow node={other} onClick={onSelect}
        detail={`${relationship} · ${edge.confidence}`}/>
      {edge.document ? <button title={edge.evidence} onClick={() => {
        const doc = edge.document!;
        if (doc.media) onSource(doc.id);
        else onOpenFile(doc.path, edge.line ?? undefined);
      }}><FileText size={13}/><span>{edge.document.path}{edge.line ? `:${edge.line}` : ''} · {edge.evidence}</span></button>
      : from.media || from.change === 'deleted' ? <p>{edge.line ? `L${edge.line} · ` : ''}{edge.evidence}</p> :
      <button onClick={() => onOpenFile(from.path, edge.line ?? from.line ?? undefined)} title={`Open ${from.path}`}>
        <FileCode2 size={13}/><span>{edge.line ? `L${edge.line} · ` : ''}{edge.evidence}</span>
      </button>}
    </div>;
  }
  return <>
    <h4>Relationships in view · {related.length}</h4>
    {related.length ? related.map(link) : <p>No visible links for this node.</p>}
  </>;
}

function exportResult(data: CodeAnalysis) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `graph-${data.mode}-${data.snapshot_id?.slice(0, 8) ?? 'empty'}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function CodeIntelligence(props: Props) {
  return <Explorer key={`${props.workspaceId}:${props.nodeId ?? props.path ?? ''}:${props.initialMode}:${props.initialBaseId}`} {...props}/>;
}

function Explorer({ workspaceId, path, nodeId, snapshotId, onOpenFile, initialBaseId, initialMode, onChanged }: Props) {
  const [query, setQuery] = useState<AnalysisQuery>(initialMode ? {mode: initialMode, base_id: initialBaseId} : nodeId || path ? { mode: 'context', node_id: nodeId, file_path: path || undefined } : { mode: 'overview' });
  const [snapshots, setSnapshots] = useState<WorkspaceSnapshotDto[]>([]);
  useEffect(() => {
    if (query.mode !== 'changes') return;
    let alive = true;
    void api.snapshotHistory(workspaceId).then(res => {
      if (alive) setSnapshots(res.snapshots.filter(s => s.id !== snapshotId));
    }).catch(() => { if (alive) setSnapshots([]); });
    return () => { alive = false; };
  }, [workspaceId, snapshotId, query.mode]);
  const [history, setHistory] = useState<AnalysisQuery[]>([]);
  const [data, setData] = useState<CodeAnalysis>();
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string>();
  const [traceFrom, setTraceFrom] = useState<CodeNode>();
  const sidebar = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setData(undefined);
    setSelected(undefined);
    setTraceFrom(undefined);
    api.analyzeCode(workspaceId, query, controller.signal)
      .then(d => {
        if (!controller.signal.aborted) setData(d);
      }).catch(e => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load the code graph.');
      });
    return () => controller.abort();
  }, [workspaceId, snapshotId, query]);

  function navigate(next: AnalysisQuery) {
    setHistory(h => [...h.slice(-19), query]);
    setQuery({ depth: query.depth, ...next });
  }

  function inspect(node: CodeNode) {
    if (!data?.nodes.some(n => n.id === node.id)) {
      navigate({ mode: 'context', node_id: node.id });
      return;
    }
    setSelected(node.id);
    sidebar.current?.scrollTo(0, 0);
  }

  const focus = data?.nodes.find(n => n.id === data.focus);
  const node = data?.nodes.find(n => n.id === selected) ?? ((query.mode === 'context') ? focus : undefined);
  const overview = query.mode === 'overview';
  const depthEnabled = query.mode !== 'context' && !overview;
  const pick = (hit: Hit) => navigate({ mode: 'context', node_id: hit.id });
  const showStats = data && (data.stats.skipped_files > 0 || data.stats.ambiguous_calls > 0);

  return <section className="ci ui-card" aria-label="Code intelligence">
    <div className="ci-toolbar">
      <button className="ui-btn-ghost" disabled={!history.length} title="Previous analysis" aria-label="Previous analysis"
        onClick={() => { setQuery(history.at(-1)!); setHistory(h => h.slice(0, -1)); }}><ArrowLeft size={16}/></button>
      <FileSearch workspaceId={workspaceId} onPick={pick}/>
      <button className="ui-btn-ghost" aria-pressed={overview && !selected && query.community == null}
        onClick={() => navigate({ mode: 'overview' })}><Network size={15}/>Overview</button>
      <button className="ui-btn-ghost" aria-pressed={query.mode === 'flows'}
        onClick={() => navigate({ mode: 'flows' })}><GitBranch size={15}/>Flows</button>
      <button className="ui-btn-ghost" aria-pressed={query.mode === 'changes'}
        onClick={() => navigate({ mode: 'changes' })}><GitPullRequest size={15}/>Snapshot impact</button>
      {depthEnabled && <select aria-label="Maximum traversal depth" className="ui-select" value={query.depth ?? 3}
        onChange={e => setQuery({ ...query, depth: Number(e.target.value) })}>
        {[1,2,3,4,5,6,7,8,9,10,11,12].map(d => <option key={d} value={d}>{d} {d === 1 ? 'hop' : 'hops'}</option>)}
      </select>}
      <GraphTools workspaceId={workspaceId} node={node?.change === 'deleted' ? null : node ?? focus ?? null}
        onInspectNode={(id: string) => navigate({mode: 'context', node_id: id})}
        onChanged={() => { setHistory([]); setQuery({mode: 'overview'}); onChanged?.(); }}/>
      <button className="ui-btn-ghost" disabled={!data} title="Export this analysis as JSON" aria-label="Export this analysis as JSON"
        onClick={() => data && exportResult(data)}><Download size={16}/></button>
    </div>
    {query.mode === 'changes' && <label className="ci-toolbar ci-comparison">
      Compare latest with
      <select className="ui-select" value={query.base_id ?? ''} onChange={e => setQuery({ ...query, base_id: e.target.value || undefined })}>
        <option value="">Parent snapshot</option>
        {query.base_id && !snapshots.some(s => s.id === query.base_id) && <option value={query.base_id}>{query.base_id.slice(0, 8)}</option>}
        {snapshots.filter(s => s.id !== data?.snapshot_id).map(s => <option key={s.id} value={s.id}>
          {s.id.slice(0, 8)} · {s.message || new Date(s.created_at).toLocaleString()}
        </option>)}
      </select>
      {data?.base_snapshot_id && <span>{data.base_snapshot_id.slice(0, 8)} → {data.snapshot_id?.slice(0, 8)}</span>}
    </label>}
    {traceFrom && <div className="ci-toolbar ci-trace">
      <Route size={16}/><strong>{traceFrom.name}</strong><ArrowRight size={14}/>
      <FileSearch target workspaceId={workspaceId} onPick={hit => navigate({ mode: 'trace', node_id: traceFrom.id, target_id: hit.id })}/>
      <button className="ui-btn-ghost" onClick={() => setTraceFrom(undefined)} aria-label="Cancel trace"><X size={16}/></button>
    </div>}
    {error ? <div className="ci-empty" role="alert">{error}
      <button className="ui-btn-secondary" onClick={() => setQuery({ ...query })}>Retry</button>
    </div> : !data ? <div className="ci-empty" role="status"><Loader2 className="animate-spin" size={20}/>Analyzing workspace…</div>
    : !data.stats.files && !data.deleted_count && !data.stats.media_nodes ? <div className="ci-empty"><Network size={32}/>Push a workspace snapshot to index code relationships.</div>
    : <>
      {data.impact && <div className="ci-impact">
        <strong data-risk={data.impact.risk}>{data.impact.risk} risk</strong>
        <span><b>{data.impact.direct}</b> direct</span>
        <span><b>{data.impact.transitive}</b> indirect</span>
        <span><b>{data.impact.files}</b> affected {data.impact.files === 1 ? 'file' : 'files'}</span>
        <span><b>{data.impact.test_count}</b> test {data.impact.test_count === 1 ? 'file' : 'files'}</span>
        {data.impact.depth_limited && <span className="ci-warning">More beyond {data.depth} hops</span>}
        <details><summary>Why this rating?</summary>
          <p>{data.impact.reasons.join(' ')} {data.impact.inferred} {data.impact.inferred === 1 ? 'link was' : 'links were'} inferred on the shortest paths.
          {' '}High risk means a remaining reference to removed code, five direct dependents or ten affected files. This is a static estimate.</p>
        </details>
      </div>}
      <div className="ci-workspace">
        <div className="ci-visual">
          <div className="ci-caption">
            <h3>{query.community ? `Community ${query.community}` : headings[query.mode]}{focus ? ` · ${focus.name}` : ''}</h3>
            <span>{data.nodes.length}{data.truncated && ` of ${data.total}`} nodes · {data.edges.length} links</span>
            {data.truncated && data.nodes.length < 150 && data.total > data.nodes.length &&
              <button onClick={() => setQuery({ ...query, limit: 150 })}>Show more</button>}
          </div>
          {data.nodes.length === 0 ? <div className="ci-empty">{query.mode === 'changes' ? 'No files differ between these snapshots.' : query.mode === 'flows' ? 'No entry points with resolved calls in this workspace.' : 'This file is absent from the current index.'}</div>
            : <CodeMap data={data} selected={selected} select={inspect}/>}
        </div>
        <aside className="ci-panel" ref={sidebar}>
          {node ? <>
            <div className="ci-details">
              <div className="ci-mini">
                <span>{node.kind} · {node.language}</span>
                {selected && (node.id !== focus?.id || query.mode !== 'context') &&
                  <button className="ui-btn-ghost" aria-label="Close inspection" onClick={() => setSelected(undefined)}><X size={14}/></button>}
              </div>
              <h3>{node.name}</h3>
              {node.media || node.change === 'deleted' ? <p className="ci-location">{node.path}{node.change === 'deleted' && ' · removed'}</p>
              : <button onClick={() => onOpenFile(node.path, node.line ?? undefined)} className="ci-path">
                <FileCode2 size={14}/>{node.path}{node.line && `:${node.line}`}
              </button>}
              {node.signature && <code>{node.signature}</code>}
              {node.change !== 'deleted' && <div className="ci-actions">
                {actions.filter(a => a.mode !== 'flows' || (!node.media && ['file','function','method'].includes(node.kind))).map(({ mode, label, icon: Icon }) => <button className="ui-btn-secondary" key={mode}
                  aria-pressed={node.id === focus?.id && query.mode === mode}
                  onClick={() => mode === 'trace' ? setTraceFrom(node) : navigate({ mode, node_id: node.id })}>
                  <Icon size={14}/>{label}
                </button>)}
              </div>}
            </div>
            <Evidence node={node} data={data} onSelect={inspect} onOpenFile={onOpenFile}
              onSource={id => navigate({mode: 'context', node_id: id})}/>
          </> : overview ? <>
            <h4>{query.community ? 'Files in this group' : data.hubs.length ? 'Most connected files' : 'Indexed files'}</h4>
            {(query.community || !data.hubs.length ? data.nodes : data.hubs.slice(0, 6)).map(n =>
              <NodeRow node={n} key={n.id} onClick={pick} badge={`${n.degree} links`}/>)}
            {!query.community && data.sources.length > 0 && <>
              <h4>Media sources</h4>
              {data.sources.map(n => <NodeRow key={n.id} node={n} onClick={pick} badge={n.kind}/>)}
            </>}
            {!query.community && data.communities.length > 0 && <>
              <h4>Communities</h4>
              <p>Explore groups of files linked by calls, imports and references.</p>
              {data.communities.map(c => <NodeRow key={c.hub.id} node={c.hub}
                onClick={hub => navigate({ mode: 'overview', community: hub.community })}
                badge={`${c.size} files`} detail={`Community ${c.hub.community}`}/>)}
            </>}
          </> : <>
            <h4>{headings[query.mode]}</h4>
            {query.mode === 'flows' && <>
              <p>Static paths from {focus ? 'the selected source' : 'likely entry points'}. Select a step to inspect the call site.</p>
              {!data.flows.length && <p>No outgoing calls resolved.</p>}
              {data.flows.map((flow, i) => <div className="ci-flow" key={i}>
                {flow.steps.map((id, index) => {
                  const step = data.nodes.find(n => n.id === id)!;
                  return <button key={id} title={step.path} onClick={() => inspect(step)}>
                    {index > 0 && <ArrowRight size={12}/>}{step.name}
                  </button>;
                })}
                {flow.terminal !== 'leaf' && <small>{flow.terminal === 'depth' ? 'Depth reached' : 'Cycle or merge'}</small>}
              </div>)}
              {data.truncated && <p>Partial list. Start from a specific symbol to narrow the paths.</p>}
            </>}
            {query.mode === 'trace' && <p>{data.trace_found ? `${data.edges.length} ${data.edges.length === 1 ? 'hop' : 'hops'} along indexed relationships.` : `No directed path within ${data.depth} hops. Try a larger depth or swap the endpoints.`}</p>}
            {query.mode === 'changes' && <p>{data.base_snapshot_id
              ? `${data.stats.changed} active ${data.stats.changed === 1 ? 'file' : 'files'} changed · ${data.deleted_count} removed. Tracing dependents.`
              : 'First snapshot. All active files count as additions.'}</p>}
            {data.impact && <>
              {data.impact.tests.length > 0 && <details className="ci-list">
                <summary>Affected tests · {data.impact.test_count}</summary>
                <p>Identified by file or symbol name. No tests were run.</p>
                {data.impact.tests.map(test => <NodeRow key={test.id} node={test}
                  onClick={t => onOpenFile(t.path, t.line ?? undefined)} badge="Open"/>)}
              </details>}
              {data.impact.entry_points.length > 0 && <details className="ci-list">
                <summary>Upstream entry points · {data.impact.entry_points.length}</summary>
                {data.impact.entry_points.map(({node: entry}) => <NodeRow key={entry.id} node={entry}
                  onClick={inspect} badge={`${entry.depth} ${entry.depth === 1 ? 'hop' : 'hops'}`}/>)}
              </details>}
              {data.symbol_change_count > 0 && <details className="ci-list">
                <summary>Changed symbols · {data.symbol_change_count}</summary>
                {data.symbol_changes.map((c, i) => <button key={i} className="ci-row"
                  disabled={!c.line} onClick={() => onOpenFile(c.path, c.line ?? undefined)}>
                  <span><strong>{c.name}</strong><small>{c.path}:{c.line ?? c.before_line}</small></span>
                  <b>{c.kind}</b>
                </button>)}
                {data.symbol_changes.length < data.symbol_change_count && <p>Showing the first 150 symbol edits.</p>}
              </details>}
              {data.skipped_diffs > 0 && <p className="ci-warning">{data.skipped_diffs} source comparisons exceeded the scan limit.</p>}
            </>}
            {query.mode !== 'flows' && data.nodes.map((n, i) => <NodeRow key={n.id} node={n} onClick={inspect}
              badge={query.mode === 'trace' && !data.trace_found ? i ? 'Target' : 'Start'
                : n.depth ? `${n.depth} ${n.depth === 1 ? 'hop' : 'hops'}`
                  : query.mode === 'changes' ? n.change ?? 'Changed' : 'Start'}/>)}
            {query.mode === 'changes' && data.deleted_count > 0 && <>
              <h4>Removed · {data.deleted_count}</h4>
              <p>References to removed files come from imports and inferred calls in the current snapshot.</p>
            </>}
          </>}
        </aside>
      </div>
      <footer>
        <span>{data.stats.files.toLocaleString()} files</span>
        <span>{data.stats.symbols.toLocaleString()} symbols</span>
        {data.stats.media_nodes > 0 && <span>{data.stats.media_nodes} media or concept {data.stats.media_nodes === 1 ? 'node' : 'nodes'}</span>}
        <span>{data.stats.edges.toLocaleString()} relationships</span>
        <span>{data.stats.communities.toLocaleString()} communities</span>
        {showStats && <span className="ci-warning">Skipped {data.stats.ambiguous_calls} ambiguous calls
          {data.stats.skipped_files > 0 && ` and ${data.stats.skipped_files} legacy or Markdown files over the scan limit`}</span>}
      </footer>
    </>}
  </section>;
}
