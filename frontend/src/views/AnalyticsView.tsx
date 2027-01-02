import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity, ArrowUpRight, ChevronRight, CircleAlert, Clock3, Cpu, Database,
  FolderGit2, HardDrive, Layers, MessagesSquare, Network, Pause, Play,
  Plug, Radio, RefreshCw, Server, Workflow, type LucideIcon,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDateTime, formatNumber, getAgentMeta } from '../lib/agents';
import { trafficWindow } from '../lib/traffic';
import type { ActivityEventDto, AnalyticsResponse, OperationsSnapshot } from '../types/api';
import type { WsStatus } from '../hooks/useBrainSocket';
import './analytics.css';

interface Props {
  liveEvents: ActivityEventDto[];
  wsStatus: WsStatus;
}

const tabs = ['Overview', 'MCP traffic', 'Infrastructure', 'Memory'] as const;
type Tab = typeof tabs[number];
const num = (n?: number | null) => n == null ? '—' : n.toLocaleString();
const ms = (n: number) => n >= 1000 ? (n / 1000).toFixed(2) + ' s' : n.toFixed(1) + ' ms';
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour12: false });
const size = (n: number) => {
  const scale = Math.min(4, Math.floor(Math.log(Math.max(1, n)) / Math.log(1024)));
  return (n / 1024 ** scale).toFixed(scale ? 1 : 0) + [' B', ' KiB', ' MiB', ' GiB', ' TiB'][scale];
};
function uptime(seconds: number) {
  const mins = Math.floor(seconds / 60);
  if (mins < 1) return seconds + 's';
  if (mins < 60) return mins + 'm';
  if (mins < 1440) return Math.floor(mins / 60) + 'h ' + mins % 60 + 'm';
  return Math.floor(mins / 1440) + 'd ' + Math.floor(mins / 60) % 24 + 'h';
}

// Poll the inexpensive probe independently of memory and workspace aggregates.
// A failed refresh keeps the last sample visible, with its age and an explicit warning.
function useSample<T>(get: () => Promise<T>, interval: number, signal: number) {
  const [sample, setSample] = useState<T>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(true);
  const pending = useRef<Promise<T> | null>(null);
  useEffect(() => {
    let active = true;
    async function read() {
      setBusy(true);
      const flight = pending.current ??= get();
      try {
        const next = await flight;
        if (active) { setSample(next); setError(false); }
      } catch {
        if (active) setError(true);
      } finally {
        if (flight === pending.current) pending.current = null;
        if (active) setBusy(false);
      }
    }
    void read();
    const timer = window.setInterval(() => { if (!document.hidden && !pending.current) void read(); }, interval);
    const resume = () => { if (!document.hidden) void read(); };
    document.addEventListener('visibilitychange', resume);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [get, interval, signal]);
  return { sample, error, busy };
}

function Metric({ icon: Icon, label, value, detail, alert = false }: {
  icon: LucideIcon; label: string; value: ReactNode; detail: string; alert?: boolean;
}) {
  return <div className="metric">
    <span><Icon size={15} />{label}</span>
    <strong className={alert ? 'danger' : ''}>{value}</strong>
    <small>{detail}</small>
  </div>;
}

type Row = [string, ReactNode];
function Details({ rows }: { rows: Row[] }) {
  return <dl className="details">{rows.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>
  )}</dl>;
}

function Panel({ title, icon: Icon, children, action }: {
  title: string; icon?: LucideIcon; children: ReactNode; action?: ReactNode;
}) {
  return <section className="ui-card monitor-panel">
    <header><h2>{Icon && <Icon size={16} />}{title}</h2>{action}</header>
    {children}
  </section>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="monitor-empty">{children}</p>;
}

type Point = { label: string; value: number; errors?: number };
function Plot({ points, unit, empty, bars = false }: {
  points: Point[]; unit: string; empty: string; bars?: boolean;
}) {
  const id = useId();
  const [hover, setHover] = useState<number | null>(null);
  const high = Math.max(0, ...points.map(p => p.value));
  if (!high) return <div className="plot-empty"><Activity size={26} /><span>{empty}</span></div>;
  const step = Math.max(1, 10 ** Math.floor(Math.log10(high / 4)));
  const max = Math.ceil(high / step / 4) * step * 4;
  const x = (i: number) => (i + (bars ? .5 : 0)) * 600 / Math.max(1, points.length - (bars ? 0 : 1));
  const y = (v: number) => 160 - v * 160 / max;
  const line = points.map((p, i) => x(i) + ',' + y(p.value)).join(' ');
  const current = hover === null ? undefined : points[hover];
  const tickCount = Math.min(5, points.length);
  return <div className="plot" role="img" aria-label={unit + ' from ' + points[0].label + ' to ' + points.at(-1)?.label + ', peak ' + high}>
    {[0, 1, 2, 3, 4].map(t =>
      <div className="guide" key={t} style={{ bottom: t * 25 + '%' }}><span>{formatNumber(max * t / 4)}</span></div>
    )}
    <svg viewBox="0 0 600 160" preserveAspectRatio="none" aria-hidden>
      <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
        <stop offset="0%" stopColor="var(--accent)" stopOpacity=".26" />
        <stop offset="100%" stopColor="var(--accent)" stopOpacity=".02" />
      </linearGradient></defs>
      {bars ? points.map((p, i) => {
        const w = Math.min(42, 440 / points.length);
        return <rect key={i} x={x(i) - w / 2} y={y(p.value)} width={w} height={160 - y(p.value)}
          rx="2" fill="var(--accent)" opacity={hover === null || i === hover ? .92 : .5} />;
      }) : <>
        <polygon points={'0,160 ' + line + ' 600,160'} fill={'url(#' + id + ')'} />
        <polyline points={line} fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        {points.some(p => p.errors) && <polyline points={points.map((p, i) => x(i) + ',' + y(p.errors || 0)).join(' ')}
          fill="none" stroke="var(--danger)" strokeWidth="1.6" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
      </>}
    </svg>
    <div className="ticks">{Array.from({ length: tickCount }, (_, i) => {
      const j = Math.round(i * (points.length - 1) / Math.max(tickCount - 1, 1));
      return <span key={i} style={{ left: x(j) / 6 + '%' }}>{points[j].label}</span>;
    })}</div>
    <div className="plot-targets" onMouseLeave={() => setHover(null)}>
      {points.map((p, i) => <button key={i} aria-label={p.label + ', ' + num(p.value) + ' ' + unit}
        onFocus={() => setHover(i)} onBlur={() => setHover(null)} onMouseEnter={() => setHover(i)}
        onClick={() => setHover(i)} />)}
    </div>
    {current && hover !== null && <div className="plot-marker" style={{ left: x(hover) / 6 + '%' }}>
      <i style={{ top: y(current.value) / 1.6 + '%' }} />
      <div className={hover >= points.length / 2 ? 'flip' : ''}>
        <small>{current.label}</small>
        <b>{num(current.value)} {unit}</b>
        {current.errors !== undefined && <span>{current.errors} errors</span>}
      </div>
    </div>}
  </div>;
}

function DatabasePanel({ snapshot, stale, expand }: {
  snapshot: OperationsSnapshot; stale: boolean; expand?: () => void;
}) {
  const db = snapshot.database;
  const s = db.stats;
  const state = stale ? 'Stale' : !db.connected ? 'Unreachable' : !s ? 'Limited' : s.blocked > 0 ? 'Lock waits' : 'Connected';
  return <Panel title="Database health" icon={Database} action={
    <span className={'signal ' + (state === 'Connected' ? 'good' : !db.connected ? 'bad' : 'warn')}>{state}</span>}>
    <div className="monitor-pad">
      {s ? <>
        <div className="capacity"><span>Server connections</span><b>{s.server_connections} / {s.max_connections}</b></div>
        <progress max={s.max_connections} value={s.server_connections} aria-label="Server connections" />
        <Details rows={[
          ['PostgreSQL', s.version], ['Query latency', ms(db.latency_ms)],
          ['Database size', size(s.bytes)], ['Cache hit rate', s.cache_pct == null ? '—' : s.cache_pct + '%'],
          ...(!expand && s.blob_storage_bytes != null ? [['File storage', size(s.blob_storage_bytes)]] as Row[] : []),
          ...(!expand ? [['Database sessions', s.sessions], ['Waiting for locks', s.blocked], ['Database uptime', uptime(s.uptime)]] as Row[] : []),
        ]} />
      </> : <Empty>{db.connected ? 'The probe passed. Detailed statistics are unavailable.' : 'PostgreSQL did not respond to the health check. Retrying automatically.'}</Empty>}
      {expand && <button className="monitor-link" onClick={expand}>View infrastructure <ChevronRight size={14} /></button>}
    </div>
  </Panel>;
}

function Requests({ events, full = false, expand }: {
  events: ActivityEventDto[]; full?: boolean; expand?: () => void;
}) {
  const [frozen, setFrozen] = useState<ActivityEventDto[] | null>(null);
  const [filter, setFilter] = useState('');
  const [failures, setFailures] = useState(false);
  const rows = (frozen ?? events).filter(e => !full ||
    ((!failures || e.payload?.failed) && (e.summary + ' ' + e.agent).toLowerCase().includes(filter.trim().toLowerCase())));
  return <Panel title="Recent MCP requests" icon={Radio} action={<div className="flex items-center gap-2">
    <button className="ui-btn-ghost !text-xs !p-1.5" onClick={() => setFrozen(frozen ? null : events)}>
      {frozen ? <><Play size={13} /> Resume</> : <><Pause size={13} /> Pause</>}
    </button>
    {expand && <button className="monitor-link" onClick={expand}>View all <ArrowUpRight size={14} /></button>}
  </div>}>
    {full && <div className="monitor-filters">
      <input type="search" aria-label="Filter operations" placeholder="Filter by operation or client" value={filter} onChange={e => setFilter(e.target.value)} className="ui-input !text-[13px] !w-60 max-w-full" />
      <label><input type="checkbox" checked={failures} onChange={e => setFailures(e.target.checked)} /> Errors only</label>
      <small>Latest 120 requests · {rows.length} shown</small>
    </div>}
    {!rows.length ? <Empty>{events.length ? 'No matching requests.' : 'Waiting for MCP requests.'}</Empty> :
      <div className="monitor-scroll">
        <table><thead><tr><th>Time</th><th>Operation</th>{full && <th>Client</th>}<th>Result</th><th>Latency</th></tr></thead>
          <tbody>{rows.slice(0, full ? 120 : 6).map(e => {
            const http = Number(e.payload?.status);
            const failed = Boolean(e.payload?.failed);
            return <tr key={e.id}>
              <td title={formatDateTime(e.created_at)}>{time(e.created_at)}</td>
              <td><code>{e.summary}</code></td>
              {full && <td title="Reported by the client at initialization">{e.agent === 'mcp' ? '—' : getAgentMeta(e.agent).label}</td>}
              <td><span className={'outcome ' + (failed ? 'bad' : 'good')}>{failed ? http >= 400 ? 'HTTP ' + http : 'RPC error' : 'Success'}</span></td>
              <td>{ms(Number(e.payload?.duration_ms))}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
  </Panel>;
}

function Workload({ analytics, expanded = false }: { analytics: AnalyticsResponse; expanded?: boolean }) {
  const w = analytics.workload;
  const health = analytics.embedding_health;
  const failed = (n: number) => <span className={n ? 'danger' : ''}>{num(n)}</span>;
  if (!expanded) return <Panel title="System activity" icon={Server}>
    <div className="monitor-pad"><Details rows={[
      ['Embeddings ready', num(health?.ready)],
      ['Embedding queue', num(health?.pending)],
      ['Failed embeddings', failed(health?.failed ?? 0)],
      ['Graph nodes', num(analytics.totals.nodes)],
      ['Graph edges', num(analytics.totals.edges)],
      ...(w ? [['Active connectors', num(w.enabled) + ' / ' + num(w.connectors)],
        ['Workflow & agent runs · 24h', num(w.runs)], ['Failed runs · 24h', failed(w.failed_runs)]] as Row[] : []),
    ]} /></div>
  </Panel>;
  return <>
    <Panel title="Embedding engine" icon={Cpu}><div className="monitor-pad"><Details rows={[
      ['Provider', health?.provider], ['Model', health?.model], ['Device', health?.device?.toUpperCase()],
      ['Enrichment', analytics.enrichment], ['Ready memories', num(health?.ready)],
      ['Pending memories', num(health?.pending)], ['Failed memories', failed(health?.failed ?? 0)],
      ['Ready graph nodes', num(w?.ready_nodes)], ['Pending nodes', num(w?.pending_nodes)], ['Failed nodes', num(w?.failed_nodes)],
    ]} /></div></Panel>
    {w && <>
      <Panel title="Code index" icon={FolderGit2}><div className="monitor-pad"><Details rows={[
        ['Projects', num(w.projects)], ['Workspaces', num(w.workspaces)], ['Snapshots', num(w.snapshots)],
        ['Indexed files', num(w.files)], ['Symbols', num(w.symbols)],
      ]} /></div></Panel>
      <Panel title="Automations & connectors" icon={Workflow}><div className="monitor-pad"><Details rows={[
        ['Workflows', num(w.workflows)], ['Enabled schedules', num(w.schedules)], ['Queued or running', num(w.running)],
        ['Runs · 24h', num(w.runs)], ['Failed runs · 24h', failed(w.failed_runs)], ['Enabled connectors', w.enabled + ' / ' + w.connectors],
        ['Connector errors', failed(w.errors)], ['Memories ingested · 24h', num(w.ingested)],
      ]} /></div></Panel>
    </>}
  </>;
}

function Infrastructure({ snapshot: s, analytics, stale }: { snapshot?: OperationsSnapshot; analytics?: AnalyticsResponse; stale: boolean }) {
  const db = s?.database.stats;
  return <div className="monitor-cards">
    {s && <>
      <DatabasePanel snapshot={s} stale={stale} />
      <Panel title="Application server" icon={Server}>
        <div className="monitor-pad"><Details rows={[
          ['Brain version', s.version], ['Uptime', uptime(s.uptime)], ['WebSocket clients', num(s.listeners)],
          ['MCP requests in flight', num(s.active)], ['Pool connections', s.pool.size + ' / ' + s.pool.max],
          ['Idle connections', num(s.pool.idle)], ['CPU parallelism', num(s.parallelism)],
          ['Process threads', num(s.threads)], ['Resident memory', s.resident_bytes != null ? size(s.resident_bytes) : null],
          ['Last probe', time(s.sampled_at)],
        ]} /></div>
      </Panel>
    </>}
    {db && <Panel title="PostgreSQL statistics" icon={HardDrive}>
      <div className="monitor-pad"><Details rows={[
        ['Commits', num(db.commits)], ['Rollbacks', num(db.rollbacks)], ['Deadlocks', num(db.deadlocks)],
        ['Temporary files', size(db.temp_bytes)], ['Last statistics reset', formatDateTime(db.stats_reset)],
        ['pgvector', db.vector], ['pgvectorscale', db.vectorscale || 'Not installed'],
        ['Vector indexes', db.indexes?.map(i => <div key={i}>{i}</div>) ?? 'None detected'],
      ]} /></div>
    </Panel>}
    {analytics && <Workload analytics={analytics} expanded />}
  </div>;
}

function Memory({ data, events }: { data: AnalyticsResponse; events: ActivityEventDto[] }) {
  const [unit, setUnit] = useState<'turns' | 'tokens'>('turns');
  const t = data.totals;
  const sources = [...data.by_agent].sort((a, b) => b[unit] - a[unit]);
  const activity = [...new Map([...events, ...data.recent_activity]
    .filter(e => e.event_type !== 'mcp_request' && e.event_type !== 'ws_connected')
    .map(e => [e.id ?? e.created_at, e])).values()].slice(0, 40);
  return <>
    <div className="ui-card metrics">
      <Metric label="Memories" icon={Layers} value={num(t.memories)} detail={num(t.tokens) + ' estimated tokens'} />
      <Metric label="Conversations" icon={MessagesSquare} value={num(t.threads)} detail={num(t.topics) + ' topics'} />
      <Metric label="Graph nodes" icon={Network} value={num(t.nodes)} detail={num(t.edges) + ' edges'} />
      <Metric label="Embeddings ready" icon={Cpu} value={num(data.embedding_health?.ready)} detail={num(data.embedding_health?.pending) + ' pending'} />
    </div>
    <Panel title="Daily memory activity" action={<div className="segments">
      {(['turns', 'tokens'] as const).map(u => <button key={u} aria-pressed={u === unit} onClick={() => setUnit(u)}>{u}</button>)}
    </div>}>
      <p className="monitor-note">Most recent 60 active dates</p>
      <Plot bars points={data.by_date.map(d => ({ value: d[unit], label: d.date.slice(5) }))} unit={unit} empty="No stored activity for this metric." />
    </Panel>
    <div className="monitor-split">
      <Panel title="Sources" icon={Plug}>
        {!sources.length ? <Empty>No sources recorded.</Empty> : <div className="monitor-scroll">
          <table><thead><tr><th>Source</th><th>Turns</th><th>Tokens</th><th>Threads</th></tr></thead><tbody>
            {sources.map(row => {
              const meta = getAgentMeta(row.agent);
              return <tr key={row.agent}><td>{meta.label}<progress aria-label={meta.label + ' relative ' + unit}
                style={{ accentColor: meta.hex }} max={sources[0][unit] || 1} value={row[unit]} /></td>
                <td>{num(row.turns)}</td><td>{num(row.tokens)}</td><td>{num(row.threads)}</td></tr>;
            })}
          </tbody></table>
        </div>}
      </Panel>
      <Panel title="Top topics">
        {!data.top_topics.length ? <Empty>No topics recorded.</Empty> : <div className="monitor-scroll">
          <table><thead><tr><th>Topic</th><th>Turns</th><th>Threads</th></tr></thead><tbody>
            {data.top_topics.map(t => <tr key={t.topic_id || t.name}><td className="topic">{t.name}</td><td>{num(t.turns)}</td><td>{num(t.threads)}</td></tr>)}
          </tbody></table>
        </div>}
      </Panel>
    </div>
    <Panel title="Activity stream" icon={Activity}>
      {!activity.length ? <Empty>Waiting for activity.</Empty> : <div className="monitor-scroll">
        {activity.map(e => <div key={e.id ?? e.created_at} className="activity-line">
          <small>{formatDateTime(e.created_at)}</small><b>{getAgentMeta(e.agent).label}</b><span>{e.summary}</span>
        </div>)}
      </div>}
    </Panel>
  </>;
}

export function AnalyticsView({ liveEvents, wsStatus }: Props) {
  const [tab, setTab] = useState<Tab>('Overview');
  const [span, setSpan] = useState(15);
  const [refresh, setRefresh] = useState(0);
  const page = useRef<HTMLDivElement>(null);
  const [reconnect, setReconnect] = useState(0);
  const previousStatus = useRef(wsStatus);
  useEffect(() => {
    if (previousStatus.current !== 'connected' && wsStatus === 'connected') setReconnect(n => n + 1);
    previousStatus.current = wsStatus;
  }, [wsStatus]);
  const ops = useSample(api.getOperations, 10_000, refresh + reconnect);
  const history = useSample(api.getAnalytics, 60_000, refresh);
  const s = ops.sample;
  const data = history.sample;
  const traffic = useMemo(() => s && trafficWindow(s, liveEvents, span), [s, liveEvents, span]);
  const totals = traffic?.total;
  const hasCalls = !!totals?.requests;
  function navigate(next: Tab) {
    setTab(next);
    page.current?.scrollTo({ top: 0 });
  }
  const online = wsStatus === 'connected';
  const overview = tab === 'Overview';
  return <div ref={page} className="monitor h-full overflow-y-auto">
    <div className="page-heading">
      <h1>Analytics</h1>
      <div className="flex flex-wrap items-center gap-3">
        <span title={'WebSocket ' + wsStatus} className={'signal ' + (online ? 'good' : 'warn')}>{online ? 'Live' : 'Reconnecting'}</span>
        {s && <small className="hidden sm:inline">Last probe {time(s.sampled_at)}</small>}
        <button type="button" className="ui-btn-secondary" disabled={ops.busy || history.busy} onClick={() => setRefresh(r => r + 1)}>
          <RefreshCw size={14} className={ops.busy || history.busy ? 'animate-spin' : ''}/> Refresh
        </button>
      </div>
    </div>
    <div className="page-body monitor-stack">
      <nav aria-label="Analytics sections" className="monitor-tabs">
        {tabs.map(t => <button key={t} aria-current={tab === t ? 'page' : undefined} onClick={() => navigate(t)}>{t}</button>)}
      </nav>
      {(ops.error || history.error) && <div role="alert" className="monitor-error">
        <CircleAlert size={16} />
        {[ops.error && 'Live metrics', history.error && 'Memory statistics'].filter(Boolean).join(' and ')} unavailable. Any previous results may be stale. Retrying automatically.
      </div>}
      {((tab === 'Memory' ? !data && history.busy : !s && ops.busy)) && <Empty>Loading analytics…</Empty>}
      {(overview || tab === 'MCP traffic') && <>
        {traffic && totals && s && <>
          <div className="ui-card metrics">
            <Metric icon={Radio} label="MCP requests" value={num(totals.requests)} detail={'Last ' + span + ' minutes'} />
            <Metric icon={Clock3} label="Mean latency" value={hasCalls ? ms(totals.elapsed_ms / totals.requests) : '—'} detail={num(s.active) + ' in flight at last probe'} />
            <Metric icon={CircleAlert} label="Error rate" value={hasCalls ? (totals.errors / totals.requests * 100).toFixed(1) + '%' : '—'}
              detail={num(totals.errors) + ' failed requests'} alert={totals.errors > 0} />
            {overview && data ? <Metric icon={Layers} label="Memories" value={num(data.totals.memories)}
              detail={num(data.totals.threads) + ' conversations'} /> :
              <Metric icon={Server} label="Since restart" value={num(traffic.sequence)} detail={uptime(s.uptime) + ' uptime'} />}
          </div>
          <div className={overview ? 'monitor-split' : ''}>
            <Panel title="MCP traffic" action={<div className="segments">{[15, 30, 60].map(n =>
              <button key={n} aria-pressed={span === n} onClick={() => setSpan(n)}>{n}m</button>)}</div>}>
              <div className="legend"><span>Requests / min</span><span>Errors</span></div>
              <Plot points={traffic.minutes.map(m => ({
                label: new Date(m.minute * 60000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
                value: m.requests, errors: m.errors,
              }))} unit="requests" empty={'No MCP traffic in the last ' + span + ' minutes.'} />
            </Panel>
            {overview && <DatabasePanel snapshot={s} stale={ops.error} expand={() => navigate('Infrastructure')} />}
          </div>
          <div className={overview ? 'monitor-split items-start' : 'monitor-stack'}>
            <Requests key={tab} events={traffic.recent} full={!overview} expand={overview ? () => navigate('MCP traffic') : undefined} />
            {overview && data && <Workload analytics={data} />}
          </div>
          {!overview && <Panel title="Operations since restart" action={<small>Uptime {uptime(s.uptime)}</small>}>
            {!traffic.sequence ? <Empty>No operations recorded.</Empty> : <div className="monitor-scroll"><table>
              <thead><tr><th>Operation</th><th>Requests</th><th>Errors</th><th>Mean latency</th></tr></thead><tbody>
                {Object.entries(traffic.operations).sort((a,b) => b[1].requests - a[1].requests).map(([name, count]) =>
                  <tr key={name}><td><code>{name}</code></td><td>{num(count.requests)}</td><td>{num(count.errors)}</td><td>{ms(count.elapsed_ms / count.requests)}</td></tr>)}
              </tbody>
            </table></div>}
          </Panel>}
        </>}
        {overview && !s && data && <Workload analytics={data} expanded />}
      </>}
      {tab === 'Infrastructure' && <Infrastructure snapshot={s} analytics={data} stale={ops.error} />}
      {tab === 'Memory' && data && <Memory data={data} events={liveEvents} />}
      <small>Database checks every 10 seconds · Memory and workload totals every minute · MCP history resets on server restart</small>
    </div>
  </div>;
}
