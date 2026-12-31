import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Search,
  Sparkles,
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

interface SearchViewProps {
  onOpenThread: (threadId: string) => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

const MODES: Array<{ id: SearchMode; label: string; desc: string }> = [
  { id: 'hybrid', label: 'Hybrid RRF', desc: 'DiskANN + FTS + Graph' },
  { id: 'vector', label: 'Vector DiskANN', desc: '384-dim cosine' },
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
      <div className="flex items-center justify-between text-[10px]">
        <span className="text-slate-400">{label}</span>
        <span className="font-mono text-slate-300">{safeVal.toFixed(3)}</span>
      </div>
      <div className="h-1.5 rounded-full bg-slate-800/90 overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ${colorClass}`}
          style={{ width: `${Math.max(pct, safeVal > 0 ? 4 : 0)}%` }}
        />
      </div>
    </div>
  );
}

export function SearchView({ onOpenThread, onNotify }: SearchViewProps) {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<SearchMode>('hybrid');
  const [agent, setAgent] = useState('');
  const [topic, setTopic] = useState('');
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
    [query, mode, agent, topic, dateFrom, dateTo, pinnedOnly, includePrivate, onNotify],
  );

  // Re-run search smoothly when mode or filters change after initial search
  useEffect(() => {
    if (hasSearched && query.trim()) {
      const timer = window.setTimeout(() => {
        void executeSearch();
      }, 150);
      return () => window.clearTimeout(timer);
    }
  }, [mode, agent, topic, dateFrom, dateTo, pinnedOnly, includePrivate]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void executeSearch();
  };

  // Normalize bar scale across current result batch so small RRF scores (~0.03) still render vividly
  const maxVector = Math.max(1, ...results.map((r) => r.vector_score || 0));
  const maxFts = Math.max(0.1, ...results.map((r) => r.fts_score || 0));
  const maxGraph = Math.max(0.1, ...results.map((r) => r.graph_score || 0));
  const maxCombined = Math.max(0.05, ...results.map((r) => r.combined_score || 0));

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Search Header */}
      <header className="shrink-0 border-b border-slate-800/80 bg-[#0c111d]/95 px-4 lg:px-6 py-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pl-10 lg:pl-0">
          <div>
            <h1 className="text-sm font-semibold text-slate-100">Hybrid Neural Search</h1>
            <p className="text-[11px] text-slate-400">
              Reciprocal Rank Fusion over pgvectorscale DiskANN, Postgres FTS, and Knowledge Graph
            </p>
          </div>
          {elapsedMs !== null && hasSearched && (
            <span className="text-[11px] font-mono text-cyan-300 bg-cyan-500/10 border border-cyan-500/25 px-2.5 py-1 rounded-lg">
              {results.length} results · {elapsedMs}ms
            </span>
          )}
        </div>

        {/* Search Input + Mode Pills */}
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="h-4 w-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Ask a conceptual question, recall a decision, or search exact symbols..."
                className="w-full rounded-xl bg-[#090d16] border border-slate-700/90 focus:border-cyan-400/70 focus:outline-none focus:ring-2 focus:ring-cyan-500/20 pl-10 pr-4 py-2.5 text-sm text-slate-100 placeholder:text-slate-500"
              />
            </div>
            <button
              type="submit"
              disabled={loading || !query.trim()}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-slate-950 font-semibold text-xs px-5 py-2.5 transition-colors cursor-pointer shrink-0"
            >
              {loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
              <span>Search</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Mode toggle */}
            <div className="inline-flex items-center rounded-xl bg-[#090d16] border border-slate-800 p-1">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMode(m.id)}
                  title={m.desc}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer ${
                    mode === m.id
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/35'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <select
              value={agent}
              onChange={(e) => setAgent(e.target.value)}
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200"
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
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200"
            >
              <option value="">All Topics</option>
              {topics.map((t) => (
                <option key={t.id} value={t.slug || t.name}>
                  {t.name}
                </option>
              ))}
            </select>

            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              title="From date"
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-xs text-slate-200"
            />
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              title="To date"
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-xs text-slate-200"
            />

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer ml-1">
              <input
                type="checkbox"
                checked={pinnedOnly}
                onChange={(e) => setPinnedOnly(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 text-amber-400"
              />
              <Pin className="h-3 w-3 text-amber-400" />
              <span>Pinned</span>
            </label>

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={includePrivate}
                onChange={(e) => setIncludePrivate(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 text-rose-400"
              />
              <Lock className="h-3 w-3 text-rose-400" />
              <span>Private</span>
            </label>
          </div>
        </form>
      </header>

      {/* Body: Results + Matched Graph Entities Sidebar */}
      <div className="flex-1 flex overflow-hidden">
        <div className="flex-1 overflow-y-auto p-4 lg:p-6 space-y-3">
          {!hasSearched ? (
            <div className="rounded-2xl bg-[#111827] border border-slate-800/80 p-10 text-center max-w-xl mx-auto mt-8 space-y-3">
              <Search className="h-8 w-8 text-cyan-400/70 mx-auto" />
              <h2 className="text-sm font-semibold text-slate-100">
                Search Across Every Agent Conversation
              </h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                Query semantic meaning with DiskANN vectors even when you don&apos;t remember exact
                keywords, or combine full-text search and knowledge graph entity boosts.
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
                      className="text-[11px] px-3 py-1.5 rounded-full bg-slate-800/80 hover:bg-slate-700/80 border border-slate-700 text-slate-300 cursor-pointer"
                    >
                      Try &ldquo;{sample}&rdquo;
                    </button>
                  ),
                )}
              </div>
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center py-16 gap-2 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
              <span>Running {mode} retrieval...</span>
            </div>
          ) : results.length === 0 ? (
            <div className="rounded-2xl bg-[#111827] border border-slate-800/80 p-10 text-center text-xs text-slate-400">
              No matching memories found for <span className="text-slate-100">&ldquo;{query}&rdquo;</span>.
            </div>
          ) : (
            results.map((item) => {
              const snippet = item.memory.content.slice(0, 420);
              const pieces = highlightSnippet(snippet, query);
              return (
                <article
                  key={item.memory.id}
                  className="rounded-2xl bg-[#111827] border border-slate-800/90 hover:border-cyan-500/35 p-4 transition-colors space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <AgentBadge agent={item.memory.source_agent} size="sm" />
                        <span className="text-xs font-semibold text-slate-100 truncate">
                          {item.thread_title || 'Untitled Thread'}
                        </span>
                        {item.topic_name && (
                          <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-400/30 text-indigo-200">
                            <Folder className="h-2.5 w-2.5" />
                            {item.topic_name}
                          </span>
                        )}
                        <span className="inline-flex items-center gap-1 text-[10px] font-mono text-slate-400">
                          <Calendar className="h-2.5 w-2.5" />
                          {item.memory.date_bucket?.slice(0, 10)}
                        </span>
                        <span className="text-[10px] text-slate-500">
                          {formatRelativeTime(item.memory.created_at)}
                        </span>
                      </div>
                    </div>

                    {item.memory.thread_id && (
                      <button
                        type="button"
                        onClick={() => onOpenThread(item.memory.thread_id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/30 text-cyan-200 text-[11px] font-medium cursor-pointer shrink-0"
                      >
                        <span>Open Thread</span>
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    )}
                  </div>

                  {item.memory.summary && (
                    <div className="text-xs font-medium text-cyan-200/90">
                      {item.memory.summary}
                    </div>
                  )}

                  <p className="text-xs text-slate-300 leading-relaxed whitespace-pre-wrap">
                    {pieces.map((p, i) =>
                      p.hit ? (
                        <mark
                          key={i}
                          className="bg-cyan-500/25 text-cyan-100 rounded px-0.5 font-medium"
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
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-800/80">
                    <ScoreBar
                      label="Vector DiskANN"
                      value={item.vector_score}
                      maxRef={maxVector}
                      colorClass="bg-cyan-400"
                    />
                    <ScoreBar
                      label="FTS Keyword"
                      value={item.fts_score}
                      maxRef={maxFts}
                      colorClass="bg-emerald-400"
                    />
                    <ScoreBar
                      label="Graph"
                      value={item.graph_score}
                      maxRef={maxGraph}
                      colorClass="bg-violet-400"
                    />
                    <ScoreBar
                      label="Combined"
                      value={item.combined_score}
                      maxRef={maxCombined}
                      colorClass="bg-amber-400"
                    />
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* Matched Graph Entities Sidebar */}
        <aside className="hidden xl:flex flex-col w-80 shrink-0 border-l border-slate-800/80 bg-[#0b101b] overflow-hidden">
          <div className="px-4 py-3.5 border-b border-slate-800/80 flex items-center gap-2">
            <Network className="h-4 w-4 text-violet-400" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
              Matched Graph Entities ({matchedNodes.length})
            </h2>
          </div>
          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            {matchedNodes.length === 0 ? (
              <p className="text-xs text-slate-500 p-2">
                {hasSearched
                  ? 'No directly matched graph entities for this query.'
                  : 'Run a search to see related knowledge graph entities.'}
              </p>
            ) : (
              matchedNodes.map((node) => (
                <div
                  key={node.id}
                  className="rounded-xl bg-[#111827] border border-slate-800/80 p-3 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-100 truncate">
                      {node.name}
                    </span>
                    <NodeTypeBadge nodeType={node.node_type} />
                  </div>
                  {node.description && (
                    <p className="text-[11px] text-slate-400 leading-relaxed line-clamp-2">
                      {node.description}
                    </p>
                  )}
                  <div className="text-[10px] text-slate-500">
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
