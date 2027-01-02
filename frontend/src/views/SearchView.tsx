import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Search,
  SlidersHorizontal,
  ExternalLink,
  Pin,
  Lock,
  Loader2,
  Calendar,
  Folder,
  Network,
} from 'lucide-react';
import { api } from '../lib/api';
import { KNOWN_AGENTS, formatRelativeTime } from '../lib/agents';
import type {
  GraphNodeDto,
  SearchMode,
  SearchResultItem,
  TopicDto,
} from '../types/api';
import { AgentBadge, NodeTypeBadge } from '../components/AgentBadge';

export interface SearchViewProps {
  onOpenThread: (threadId: string) => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

const MODES: Array<{ id: SearchMode; label: string; desc: string }> = [
  { id: 'hybrid', label: 'Hybrid RRF', desc: 'Semantic, keyword and graph matches' },
  { id: 'vector', label: 'Semantic Vector', desc: 'Vector similarity' },
  { id: 'keyword', label: 'Keyword FTS', desc: 'Postgres tsvector' },
  { id: 'graph', label: 'Graph', desc: 'Entity neighborhood' },
];

function highlightSnippet(text: string, query: string): Array<{ part: string; hit: boolean }> {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (terms.length === 0) return [{ part: text, hit: false }];

  const regex = new RegExp(`(${terms.join('|')})`, 'gi');
  const pieces = text.split(regex);
  const lowerTerms = new Set(terms.map((t) => t.toLowerCase()));
  return pieces
    .filter((p) => p.length > 0)
    .map((part) => ({
      part,
      hit: lowerTerms.has(part.toLowerCase()),
    }));
}

function ScoreBar({
  label,
  value,
  maxRef,
  colorClass,
}: {
  label: string;
  value: number;
  maxRef: number;
  colorClass: string;
}) {
  const safeVal = Number.isFinite(value) ? Math.max(0, value) : 0;
  const pct = maxRef > 0 ? Math.min(100, (safeVal / maxRef) * 100) : 0;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-[var(--text-muted)]">{label}</span>
        <span className="font-mono text-[var(--text-secondary)]">{safeVal.toFixed(3)}</span>
      </div>
      <div className="h-1.5 rounded-full bg-[var(--bg-subtle)] border border-[var(--border-subtle)] overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ${colorClass}`}
          style={{ width: `${Math.max(pct, safeVal > 0 ? 4 : 0)}%` }}
        />
      </div>
    </div>
  );
}

export function SearchView({ onOpenThread, onNotify }: SearchViewProps) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<SearchMode>('hybrid');
  const [agent, setAgent] = useState('');
  const [topic, setTopic] = useState('');
  const [memoryType, setMemoryType] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [includePrivate, setIncludePrivate] = useState(false);

  const [topics, setTopics] = useState<TopicDto[]>([]);
  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [matchedNodes, setMatchedNodes] = useState<GraphNodeDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

  useEffect(() => {
    api
      .listTopics()
      .then(setTopics)
      .catch(() => {});
  }, []);

  const executeSearch = useCallback(
    async (overrideQuery?: string) => {
      const q = (overrideQuery ?? query).trim();
      if (!q) return;
      setLoading(true);
      setHasSearched(true);
      const t0 = performance.now();
      try {
        const res = await api.search({
          query: q,
          mode,
          agent: agent || undefined,
          topic: topic || undefined,
          memory_type: memoryType || undefined,
          date_from: dateFrom || undefined,
          date_to: dateTo || undefined,
          pinned_only: pinnedOnly || undefined,
          include_private: includePrivate || undefined,
          limit: 25,
        });
        setResults(res.results);
        setMatchedNodes(res.matched_nodes);
        setElapsedMs(Math.round(performance.now() - t0));
      } catch (err) {
        onNotify('error', err instanceof Error ? err.message : 'Search failed');
      } finally {
        setLoading(false);
      }
    },
    [
      query,
      mode,
      agent,
      topic,
      memoryType,
      dateFrom,
      dateTo,
      pinnedOnly,
      includePrivate,
      onNotify,
    ],
  );

  // Re-run search smoothly when mode or filters change after initial search
  useEffect(() => {
    if (hasSearched && query.trim()) {
      const timer = window.setTimeout(() => {
        void executeSearch();
      }, 150);
      return () => window.clearTimeout(timer);
    }
  }, [mode, agent, topic, memoryType, dateFrom, dateTo, pinnedOnly, includePrivate]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void executeSearch();
  };

  const activeFilters = [agent, topic, memoryType, dateFrom, dateTo, pinnedOnly, includePrivate].filter(Boolean).length;
  const maxVector = Math.max(1, ...results.map((r) => r.vector_score || 0));
  const maxFts = Math.max(0.1, ...results.map((r) => r.fts_score || 0));
  const maxGraph = Math.max(0.1, ...results.map((r) => r.graph_score || 0));
  const maxCombined = Math.max(0.05, ...results.map((r) => r.combined_score || 0));

  return (
    <div className="flex flex-col h-full overflow-hidden ui-canvas">
      {/* Search Header */}
      <header className="page-heading !block space-y-4 max-h-[58%] overflow-auto">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-sm font-semibold text-[var(--text-primary)]">Search</h1>
            <p className="text-xs text-[var(--text-muted)]">
              Find memories by meaning, keywords or related entities.
            </p>
          </div>
          {elapsedMs !== null && hasSearched && (
            <span className="ui-badge font-mono !text-[var(--accent)] !border-[var(--accent-border)] !bg-[var(--accent-soft)]">
              {results.length} results · {elapsedMs}ms
            </span>
          )}
        </div>

        {/* Search Input + Mode Pills */}
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="flex gap-2.5">
            <div className="relative flex-1">
              <Search className="h-4 w-4 text-[var(--text-muted)] absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search memories…"
                className="ui-input !pl-10 !py-2.5"
              />
            </div>
            <button
              type="submit"
              disabled={loading || !query.trim()}
              aria-label="Run search" className="ui-btn-primary !px-4 !py-2.5 shrink-0"
            >
              {loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Search className="h-4 w-4" />
              )}
              <span className="hidden sm:inline">Search</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Mode toggle */}
            <div className="inline-flex items-center flex-wrap rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] p-0.5">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMode(m.id)}
                  title={m.desc}
                  className={`px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                    mode === m.id
                      ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs font-semibold'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <button type="button" className="ui-btn-secondary !text-xs !py-1.5" aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen(prev => !prev)}>
              <SlidersHorizontal size={14} /> Filters {activeFilters > 0 && <span>({activeFilters})</span>}
            </button>
            {activeFilters > 0 && <button type="button" className="ui-btn-ghost !text-xs" onClick={() => {
              setAgent(''); setTopic(''); setMemoryType(''); setDateFrom(''); setDateTo('');
              setPinnedOnly(false); setIncludePrivate(false);
            }}>Reset</button>}
          </div>
          <div className={filtersOpen ? 'flex flex-wrap items-center gap-2' : 'hidden'}>
            <select
              value={agent}
              onChange={(e) => setAgent(e.target.value)}
              className="ui-select !w-auto !py-1.5 !px-2.5 !text-xs"
            >
              <option value="">All Agents</option>
              {KNOWN_AGENTS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>

            <select
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              className="ui-select !w-auto !py-1.5 !px-2.5 !text-xs"
            >
              <option value="">All Topics</option>
              {topics.map((t) => (
                <option key={t.id} value={t.slug || t.name}>
                  {t.name}
                </option>
              ))}
            </select>

            <select
              value={memoryType}
              onChange={(e) => setMemoryType(e.target.value)}
              className="ui-select !w-auto !py-1.5 !px-2.5 !text-xs"
            >
              <option value="">All Kinds</option>
              <option value="conversation">Conversations</option>
              <option value="email">Emails</option>
              <option value="plaud">Plaud Voice</option>
              <option value="mcp">MCP Items</option>
              <option value="note">Notes</option>
              <option value="agent_run">Agent runs</option>
              <option value="code">Code</option>
            </select>

            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              title="From date"
              className="ui-input !w-auto !py-1 !px-2.5 !text-xs"
            />
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              title="To date"
              className="ui-input !w-auto !py-1 !px-2.5 !text-xs"
            />

            <label className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)] cursor-pointer ml-1 select-none">
              <input
                type="checkbox"
                checked={pinnedOnly}
                onChange={(e) => setPinnedOnly(e.target.checked)}
                className="rounded border-[var(--border-strong)] text-amber-500"
              />
              <Pin className="h-3 w-3 text-amber-500" />
              <span>Pinned</span>
            </label>

            <label className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includePrivate}
                onChange={(e) => setIncludePrivate(e.target.checked)}
                className="rounded border-[var(--border-strong)] text-rose-500"
              />
              <Lock className="h-3 w-3 text-rose-500" />
              <span>Private</span>
            </label>
          </div>
        </form>
      </header>

      {/* Body: Results + Matched Graph Entities Sidebar */}
      <div className="flex-1 flex flex-col xl:flex-row overflow-hidden">
        <div className="page-body flex-1 overflow-y-auto space-y-3.5">
          {!hasSearched ? (
            <div className="ui-card p-10 text-center max-w-xl mx-auto mt-8 space-y-3">
              <div className="h-11 w-11 rounded-xl bg-[var(--accent-soft)] border border-[var(--accent-border)] flex items-center justify-center mx-auto">
                <Search className="h-5 w-5 text-[var(--accent)]" />
              </div>
              <h2 className="text-base font-semibold text-[var(--text-primary)]">
                Search across sources
              </h2>
              <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                Try a question, a phrase or a project name. Use filters to narrow the results by source or date.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                {['DiskANN architecture', 'OAuth PKCE decisions', 'handoff next steps'].map(
                  (sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => {
                        setQuery(sample);
                        void executeSearch(sample);
                      }}
                      className="ui-btn-secondary !py-1.5 !px-3 !text-xs !rounded-full"
                    >
                      Try &ldquo;{sample}&rdquo;
                    </button>
                  ),
                )}
              </div>
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center py-16 gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
              <span>Running {mode} retrieval...</span>
            </div>
          ) : results.length === 0 ? (
            <div className="ui-card p-10 text-center text-xs text-[var(--text-muted)] max-w-xl mx-auto mt-6">
              No matching memories found for{' '}
              <span className="font-semibold text-[var(--text-primary)]">&ldquo;{query}&rdquo;</span>.
            </div>
          ) : (
            results.map((item) => {
              const snippet = item.memory.content.slice(0, 420);
              const pieces = highlightSnippet(snippet, query);
              return (
                <article
                  key={item.memory.id}
                  className="ui-card ui-card-hover hover:!border-[var(--accent-border)] p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <AgentBadge agent={item.memory.source_agent} size="sm" />
                        <span className="text-[13.5px] font-semibold text-[var(--text-primary)] truncate">
                          {item.thread_title || 'Untitled Thread'}
                        </span>
                        {item.topic_name && (
                          <span className="ui-badge !text-[11px]">
                            <Folder className="h-3 w-3 text-[var(--accent)]" />
                            {item.topic_name}
                          </span>
                        )}
                        <span className="inline-flex items-center gap-1 text-xs font-mono text-[var(--text-muted)]">
                          <Calendar className="h-3 w-3" />
                          {item.memory.date_bucket?.slice(0, 10)}
                        </span>
                        <span className="text-xs text-[var(--text-muted)]">
                          {formatRelativeTime(item.memory.created_at)}
                        </span>
                      </div>
                    </div>

                    {item.memory.thread_id && (
                      <button
                        type="button"
                        onClick={() => onOpenThread(item.memory.thread_id)}
                        className="ui-btn-secondary !py-1 !px-2.5 !text-xs shrink-0"
                      >
                        <span>Open Thread</span>
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    )}
                  </div>

                  {item.memory.summary && (
                    <div className="text-xs font-medium text-[var(--accent)]">
                      {item.memory.summary}
                    </div>
                  )}

                  <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed whitespace-pre-wrap">
                    {pieces.map((p, i) =>
                      p.hit ? (
                        <mark
                          key={i}
                          className="bg-amber-200/75 text-slate-900 dark:bg-indigo-500/30 dark:text-indigo-100 rounded px-0.5 font-medium"
                        >
                          {p.part}
                        </mark>
                      ) : (
                        <span key={i}>{p.part}</span>
                      ),
                    )}
                    {item.memory.content.length > 420 && '…'}
                  </p>

                  {/* Visual Score Breakdown Bars */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t ui-divider">
                    <ScoreBar
                      label="Vector DiskANN"
                      value={item.vector_score}
                      maxRef={maxVector}
                      colorClass="bg-indigo-500"
                    />
                    <ScoreBar
                      label="FTS Keyword"
                      value={item.fts_score}
                      maxRef={maxFts}
                      colorClass="bg-emerald-500"
                    />
                    <ScoreBar
                      label="Graph"
                      value={item.graph_score}
                      maxRef={maxGraph}
                      colorClass="bg-violet-500"
                    />
                    <ScoreBar
                      label="Combined"
                      value={item.combined_score}
                      maxRef={maxCombined}
                      colorClass="bg-amber-500"
                    />
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* Matched Graph Entities Sidebar */}
        <aside className="hidden xl:flex flex-col w-80 shrink-0 border-l ui-divider bg-[var(--bg-surface)] overflow-hidden">
          <div className="px-4 py-3.5 border-b ui-divider flex items-center gap-2">
            <Network className="h-4 w-4 text-[var(--accent)]" />
            <h2 className="ui-section-title">
              Matched Graph Entities ({matchedNodes.length})
            </h2>
          </div>
          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            {matchedNodes.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)] p-2">
                {hasSearched
                  ? 'No directly matched graph entities for this query.'
                  : 'Run a search to see related knowledge graph entities.'}
              </p>
            ) : (
              matchedNodes.map((node) => (
                <div key={node.id} className="ui-subtle p-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                      {node.name}
                    </span>
                    <NodeTypeBadge nodeType={node.node_type} />
                  </div>
                  {node.description && (
                    <p className="text-xs text-[var(--text-secondary)] leading-relaxed line-clamp-2">
                      {node.description}
                    </p>
                  )}
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {node.mention_count || 1} mentions
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
