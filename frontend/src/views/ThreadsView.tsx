import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Search,
  Lock,
  Unlock,
  GitMerge,
  Sparkles,
  Copy,
  Check,
  Pencil,
  Trash2,
  Pin,
  Plus,
  Send,
  RefreshCw,
  ArrowRightLeft,
  Save,
  X,
  Loader2,
  CheckCircle2,
  Circle,
  Target,
  Tag,
  ChevronLeft,
} from 'lucide-react';
import { api } from '../lib/api';
import { KNOWN_AGENTS, formatDateTime, formatRelativeTime } from '../lib/agents';
import type { MemoryDto, ThreadDetailResponse, ThreadDto, TopicDto } from '../types/api';
import { AgentBadge, AgentTrail, NodeTypeBadge } from '../components/AgentBadge';
import { CopyButton } from '../components/CopyButton';
import { AttachmentRows, ConversationFiles, MemoryFileButton } from '../components/ConversationFiles';

export interface ThreadsViewProps {
  refreshSignal: number;
  selectedThreadId: string | null;
  onSelectThread: (id: string | null) => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
}

export function ThreadsView({
  refreshSignal,
  selectedThreadId,
  onSelectThread,
  onNotify,
  onDataMutated,
}: ThreadsViewProps) {
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [topics, setTopics] = useState<TopicDto[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  // Filters
  const [searchQ, setSearchQ] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [topicFilter, setTopicFilter] = useState('');
  const [memoryTypeFilter, setMemoryTypeFilter] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [showPrivate, setShowPrivate] = useState(false);

  // Multi-select merge
  const [mergeMode, setMergeMode] = useState(false);
  const [selectedForMerge, setSelectedForMerge] = useState<Set<string>>(new Set());
  const [merging, setMerging] = useState(false);

  // Active thread detail
  const [loadedDetail, setDetail] = useState<ThreadDetailResponse | null>(null);
  const [attachmentRefresh, setAttachmentRefresh] = useState(0);
  const detail = loadedDetail?.thread.id === selectedThreadId ? loadedDetail : null;
  const visibleMemories = detail?.memories.filter(m => showPrivate || !m.is_private) ?? [];
  const [detailLoading, setDetailLoading] = useState(false);

  // Inline Handoff Card edit state
  const [editingHandoff, setEditingHandoff] = useState(false);
  const [editGoal, setEditGoal] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editDecisions, setEditDecisions] = useState<string[]>([]);
  const [editNextSteps, setEditNextSteps] = useState<string[]>([]);
  const [newDecision, setNewDecision] = useState('');
  const [newStep, setNewStep] = useState('');
  const [savingHandoff, setSavingHandoff] = useState(false);

  // Copy Handoff Prompt & Switch Agent helper
  const [targetAgent, setTargetAgent] = useState<string>('antigravity');
  const [generatingPrompt, setGeneratingPrompt] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [switchModalPrompt, setSwitchModalPrompt] = useState<string | null>(null);

  // Edit memory modal
  const [editingMemory, setEditingMemory] = useState<MemoryDto | null>(null);
  const [editMemContent, setEditMemContent] = useState('');
  const [editMemSummary, setEditMemSummary] = useState('');
  const [editMemTags, setEditMemTags] = useState('');
  const [savingMem, setSavingMem] = useState(false);

  // Append manual turn form
  const [appendAgent, setAppendAgent] = useState<string>('antigravity');
  const [appendRole, setAppendRole] = useState<string>('user');
  const [appendModel, setAppendModel] = useState('');
  const [appendContent, setAppendContent] = useState('');
  const [appendTags, setAppendTags] = useState('');
  const [appendPrivate, setAppendPrivate] = useState(false);
  const [appending, setAppending] = useState(false);

  // Delete thread confirmation state
  const [confirmDeleteThread, setConfirmDeleteThread] = useState(false);
  const [deletingThread, setDeletingThread] = useState(false);

  const selectedThreadIdRef = useRef<string | null>(selectedThreadId);
  selectedThreadIdRef.current = selectedThreadId;

  const fetchThreads = useCallback(async () => {
    setListLoading(true);
    try {
      const [list, topicList] = await Promise.all([
        api.listThreads({
          q: searchQ.trim() || undefined,
          agent: agentFilter || undefined,
          topic: topicFilter || undefined,
          memory_type: memoryTypeFilter || undefined,
          date: dateFilter || undefined,
          include_private: showPrivate || undefined,
          limit: 100,
        }),
        api.listTopics().catch(() => [] as TopicDto[]),
      ]);
      setThreads(list);
      setTopics(topicList);
      if (!selectedThreadIdRef.current && list.length > 0) {
        onSelectThread(list[0].id);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load threads');
    } finally {
      setListLoading(false);
    }
  }, [
    searchQ,
    agentFilter,
    topicFilter,
    memoryTypeFilter,
    dateFilter,
    showPrivate,
    onSelectThread,
    onNotify,
  ]);

  useEffect(() => {
    void fetchThreads();
  }, [fetchThreads, refreshSignal]);

  const fetchDetail = useCallback(
    async (id: string) => {
      setDetailLoading(true);
      try {
        const res = await api.getThread(id);
        if (selectedThreadIdRef.current !== id) return;
        setDetail(res);
        setEditGoal(res.thread.current_goal || '');
        setEditSummary(res.thread.summary || '');
        setEditDecisions(res.thread.key_decisions || []);
        setEditNextSteps(res.thread.open_next_steps || []);
        setEditingHandoff(false);
      } catch (err) {
        onNotify('error', err instanceof Error ? err.message : 'Failed to load thread detail');
      } finally {
        if (selectedThreadIdRef.current === id) setDetailLoading(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    setConfirmDeleteThread(false);
    if (selectedThreadId) {
      void fetchDetail(selectedThreadId);
    } else {
      setDetail(null);
    }
  }, [selectedThreadId, fetchDetail, refreshSignal]);

  const handleDeleteThread = async () => {
    if (!detail) return;
    setDeletingThread(true);
    try {
      const deletedId = detail.thread.id;
      const deletedTitle = detail.thread.title;
      await api.deleteThread(deletedId);
      setConfirmDeleteThread(false);
      setDetail(null);
      onSelectThread(null);
      setMobileDetailOpen(false);
      setThreads((prev) => prev.filter((t) => t.id !== deletedId));
      onNotify('info', `Deleted thread "${deletedTitle}".`);
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete thread');
    } finally {
      setDeletingThread(false);
    }
  };

  const handleSaveHandoff = async () => {
    if (!detail) return;
    setSavingHandoff(true);
    try {
      const updated = await api.updateThread(detail.thread.id, {
        current_goal: editGoal.trim(),
        summary: editSummary.trim(),
        key_decisions: editDecisions.filter((d) => d.trim().length > 0),
        open_next_steps: editNextSteps.filter((s) => s.trim().length > 0),
      });
      setDetail((prev) => (prev ? { ...prev, thread: updated } : prev));
      setEditingHandoff(false);
      onNotify('success', 'Rolling handoff state updated.');
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update handoff');
    } finally {
      setSavingHandoff(false);
    }
  };

  const handleToggleThreadPrivate = async () => {
    if (!detail) return;
    try {
      const updated = await api.updateThread(detail.thread.id, {
        is_private: !detail.thread.is_private,
      });
      setDetail((prev) => (prev ? { ...prev, thread: updated } : prev));
      onNotify('info', updated.is_private ? 'Thread marked private.' : 'Thread is now shared.');
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update thread privacy');
    }
  };

  const handleCopyHandoffPrompt = async (openModal = false) => {
    if (!detail) return;
    setGeneratingPrompt(true);
    try {
      const promptText = await api.generateHandoffPrompt(detail.thread.id, {
        target_agent: targetAgent,
      });
      try {
        await navigator.clipboard.writeText(promptText);
      } catch {
        // fallback handled by modal
      }
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 2000);
      if (openModal) {
        setSwitchModalPrompt(promptText);
      } else {
        onNotify('success', `Copied handoff prompt tailored for ${targetAgent}.`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to generate handoff prompt');
    } finally {
      setGeneratingPrompt(false);
    }
  };

  const handleMergeThreads = async () => {
    const ids = Array.from(selectedForMerge);
    if (ids.length < 2) return;
    const [targetId, ...sourceIds] = ids;
    setMerging(true);
    try {
      const merged = await api.mergeThreads({
        target_thread_id: targetId,
        source_thread_ids: sourceIds,
      });
      setSelectedForMerge(new Set());
      setMergeMode(false);
      onSelectThread(merged.id || targetId);
      onNotify('success', `Merged ${ids.length} threads into "${merged.title}".`);
      onDataMutated();
      await fetchThreads();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to merge threads');
    } finally {
      setMerging(false);
    }
  };

  const handleToggleMemoryPin = async (mem: MemoryDto) => {
    try {
      const updated = await api.updateMemory(mem.id, { pinned: !mem.pinned });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.map((m) => (m.id === mem.id ? { ...m, ...updated } : m)),
            }
          : prev,
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to toggle pin');
    }
  };

  const handleToggleMemoryPrivate = async (mem: MemoryDto) => {
    try {
      const updated = await api.updateMemory(mem.id, { is_private: !mem.is_private });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.map((m) => (m.id === mem.id ? { ...m, ...updated } : m)),
            }
          : prev,
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to toggle privacy');
    }
  };

  const handleDeleteMemory = async (memId: string) => {
    if (!window.confirm('Delete this memory and its attachments? This cannot be undone.')) return;
    try {
      await api.deleteMemory(memId);
      setDetail((prev) =>
        prev ? { ...prev, memories: prev.memories.filter((m) => m.id !== memId) } : prev,
      );
      onNotify('info', 'Memory deleted.');
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete memory');
    }
  };

  const handleSaveMemoryEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingMemory) return;
    setSavingMem(true);
    try {
      const tags = editMemTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const updated = await api.updateMemory(editingMemory.id, {
        content: editMemContent,
        summary: editMemSummary,
        tags,
      });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.map((m) =>
                m.id === editingMemory.id ? { ...m, ...updated } : m,
              ),
            }
          : prev,
      );
      setEditingMemory(null);
      onNotify('success', 'Memory updated.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update memory');
    } finally {
      setSavingMem(false);
    }
  };

  const handleAppendTurn = async (e: FormEvent) => {
    e.preventDefault();
    if (!detail || !appendContent.trim()) return;
    setAppending(true);
    try {
      const tags = appendTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      await api.createMemory({
        thread_id: detail.thread.id,
        topic: detail.topic?.slug || detail.thread.topic_slug || undefined,
        role: appendRole,
        content: appendContent.trim(),
        source_agent: appendAgent,
        model: appendModel.trim() || undefined,
        tags,
        is_private: appendPrivate,
      });
      setAppendContent('');
      setAppendTags('');
      setAppendPrivate(false);
      onNotify('success', 'Turn appended & queued for embedding.');
      onDataMutated();
      await fetchDetail(detail.thread.id);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to append turn');
    } finally {
      setAppending(false);
    }
  };

  return (
    <div className="flex h-full overflow-hidden ui-canvas">
      {/* Left Master Thread List */}
      <section
        className={`${
          mobileDetailOpen && selectedThreadId ? 'hidden md:flex' : 'flex'
        } w-full md:w-80 xl:w-[350px] shrink-0 border-r ui-divider bg-[var(--bg-surface)] flex-col overflow-hidden`}
      >
        <div className="p-4 border-b ui-divider space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h1 className="text-lg tracking-tight font-semibold text-[var(--text-primary)]">Conversations</h1>
              <p className="text-xs text-[var(--text-muted)]">{threads.length} {threads.length === 1 ? 'thread' : 'threads'}</p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setMergeMode((m) => !m);
                  setSelectedForMerge(new Set());
                }}
                className={
                  mergeMode
                    ? 'ui-btn-primary !py-1 !px-2.5 !text-xs'
                    : 'ui-btn-secondary !py-1 !px-2.5 !text-xs'
                }
                title="Select multiple threads to merge"
              >
                <GitMerge className="h-3.5 w-3.5" />
                <span>Merge</span>
              </button>
              <button
                type="button"
                onClick={() => { void fetchThreads(); setAttachmentRefresh(n => n + 1); }}
                className="ui-btn-secondary !p-1.5"
                title="Refresh conversations"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${listLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* Search input */}
          <div className="relative">
            <Search className="h-4 w-4 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              placeholder="Filter conversations..."
              className="ui-input !pl-9 !py-1.5 !text-xs"
            />
          </div>

          {/* Compact Filters */}
          <div className="grid grid-cols-3 gap-1.5">
            <select
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value)}
              className="ui-select !py-1.5 !px-2 !text-xs"
            >
              <option value="">All Agents</option>
              {KNOWN_AGENTS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            <select
              value={topicFilter}
              onChange={(e) => setTopicFilter(e.target.value)}
              className="ui-select !py-1.5 !px-2 !text-xs"
            >
              <option value="">All Topics</option>
              {topics.map((t) => (
                <option key={t.id} value={t.slug || t.name}>
                  {t.name}
                </option>
              ))}
            </select>
            <select
              value={memoryTypeFilter}
              onChange={(e) => setMemoryTypeFilter(e.target.value)}
              className="ui-select !py-1.5 !px-2 !text-xs"
            >
              <option value="">All Kinds</option>
              <option value="conversation">Chats</option>
              <option value="email">Emails</option>
              <option value="plaud">Plaud</option>
              <option value="mcp">MCP</option>
              <option value="note">Notes</option>
              <option value="agent_run">Agent runs</option>
              <option value="code">Code</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-2">
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              className="ui-input flex-1 !py-1 !px-2.5 !text-xs"
            />
            <label className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)] cursor-pointer select-none shrink-0">
              <input
                type="checkbox"
                checked={showPrivate}
                onChange={(e) => {
                  setShowPrivate(e.target.checked);
                  setEditingMemory(null);
                  setSwitchModalPrompt(null);
                }}
                className="rounded border-[var(--border-strong)] text-rose-500"
              />
              <Lock className="h-3 w-3 text-rose-500" />
              <span>Private</span>
            </label>
          </div>

          {mergeMode && (
            <div className="rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] p-2.5 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--accent)]">
                {selectedForMerge.size} selected (first is target)
              </span>
              <button
                type="button"
                disabled={selectedForMerge.size < 2 || merging}
                onClick={handleMergeThreads}
                className="ui-btn-primary !py-1 !px-2.5 !text-xs"
              >
                {merging && <Loader2 className="h-3 w-3 animate-spin" />}
                <span>Merge ({selectedForMerge.size})</span>
              </button>
            </div>
          )}
        </div>

        {/* Thread List */}
        <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-subtle)]">
          {listLoading && threads.length === 0 ? (
            <div className="flex items-center justify-center py-12 text-xs text-[var(--text-muted)] gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
              <span>Loading conversations...</span>
            </div>
          ) : threads.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--text-muted)]">
              No conversations match the current filter.
            </div>
          ) : (
            threads.filter(t => showPrivate || !t.is_private).map((t) => {
              const active = selectedThreadId === t.id;
              const checked = selectedForMerge.has(t.id);
              return (
                <div
                  key={t.id}
                  onClick={() => {
                    if (mergeMode) {
                      setSelectedForMerge((prev) => {
                        const next = new Set(prev);
                        if (next.has(t.id)) next.delete(t.id);
                        else next.add(t.id);
                        return next;
                      });
                    } else {
                      onSelectThread(t.id);
                      setMobileDetailOpen(true);
                    }
                  }}
                  className={`p-3.5 cursor-pointer transition-colors ${
                    active && !mergeMode
                      ? 'bg-[var(--accent-soft)] border-l-2 border-l-[var(--accent)]'
                      : checked
                        ? 'bg-[var(--accent-soft)] border-l-2 border-l-[var(--accent)]'
                        : 'hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    {mergeMode && (
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {}}
                        className="mt-1 rounded border-[var(--border-strong)] text-[var(--accent)]"
                      />
                    )}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate flex items-center gap-1.5">
                          {t.is_private && (
                            <Lock className="h-3 w-3 text-rose-500 shrink-0" />
                          )}
                          {t.title}
                        </span>
                        <span className="text-[11px] font-mono text-[var(--text-muted)] shrink-0">
                          {t.date_bucket?.slice(0, 10)}
                        </span>
                      </div>
                      {(t.current_goal || t.summary) && (
                        <p className="text-xs text-[var(--text-secondary)] line-clamp-2 leading-relaxed">
                          {t.current_goal || t.summary}
                        </p>
                      )}
                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <AgentTrail
                          agents={t.active_agents?.length ? t.active_agents : [t.last_agent]}
                          size="xs"
                          maxVisible={3}
                        />
                        {t.memory_count !== undefined && (
                          <span className="text-[11px] text-[var(--text-muted)]">
                            {t.memory_count} {t.memory_count === 1 ? 'turn' : 'turns'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Right Detail Workspace */}
      <section
        className={`${
          !mobileDetailOpen && selectedThreadId ? 'hidden md:flex' : 'flex'
        } flex-1 flex-col overflow-hidden ui-canvas`}
      >
        {!selectedThreadId ? (
          <div className="flex-1 flex items-center justify-center p-6 text-center">
            <div>
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Select a conversation to inspect
              </p>
              <p className="text-xs text-[var(--text-muted)] mt-1">
                View rolling handoffs, copy cross-agent continuation prompts, or append new turns.
              </p>
            </div>
          </div>
        ) : detailLoading && !detail ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
            <span>Loading conversation detail...</span>
          </div>
        ) : detail?.thread.is_private && !showPrivate ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm">
            <Lock size={18} />
            This conversation is private.
            <button type="button" className="ui-btn-secondary" onClick={() => setShowPrivate(true)}>Show private conversations</button>
            <button type="button" className="ui-btn-ghost md:hidden" onClick={() => setMobileDetailOpen(false)}>All Conversations</button>
          </div>
        ) : detail ? (
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5 max-w-5xl w-full mx-auto">
            {/* Mobile Back to Thread List */}
            <button
              type="button"
              onClick={() => setMobileDetailOpen(false)}
              className="md:hidden ui-btn-ghost !px-2 !py-1 -ml-1"
            >
              <ChevronLeft className="h-4 w-4" />
              <span>All Conversations</span>
            </button>

            {/* Thread Header & Handoff Actions */}
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1.5 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-semibold text-[var(--text-primary)] tracking-tight">
                    {detail.thread.title}
                  </h2>
                  {detail.topic && (
                    <span
                      className="ui-badge !text-xs"
                      style={{ borderColor: `${detail.topic.color}66` }}
                    >
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: detail.topic.color }}
                      />
                      {detail.topic.name}
                    </span>
                  )}
                  <span className="text-xs font-mono text-[var(--text-muted)]">
                    {detail.thread.date_bucket?.slice(0, 10)}
                  </span>
                </div>
                <AgentTrail
                  agents={
                    detail.thread.active_agents?.length
                      ? detail.thread.active_agents
                      : [detail.thread.last_agent]
                  }
                  size="sm"
                />
              </div>

              {/* Handoff Prompt + Switch Agent + Delete controls */}
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={targetAgent}
                  onChange={(e) => setTargetAgent(e.target.value)}
                  className="ui-select !w-auto !py-1.5 !px-3 !text-xs"
                  title="Target agent for handoff"
                >
                  {KNOWN_AGENTS.map((a) => (
                    <option key={a} value={a}>
                      Target: {a}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  disabled={generatingPrompt}
                  onClick={() => void handleCopyHandoffPrompt(false)}
                  className="ui-btn-primary !py-1.5"
                >
                  {generatingPrompt ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : copiedPrompt ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>{copiedPrompt ? 'Copied Prompt!' : 'Copy Handoff Prompt'}</span>
                </button>

                <button
                  type="button"
                  disabled={generatingPrompt}
                  onClick={() => void handleCopyHandoffPrompt(true)}
                  className="ui-btn-secondary !py-1.5"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>Switch Agent</span>
                </button>

                {confirmDeleteThread ? (
                  <div className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--danger-soft)] border border-[var(--danger-border)] px-2.5 py-1">
                    <span className="text-xs text-[var(--danger)] font-medium">Delete thread, memories and attachments?</span>
                    <button
                      type="button"
                      disabled={deletingThread}
                      onClick={() => void handleDeleteThread()}
                      className="inline-flex items-center gap-1 rounded-md bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white text-xs font-medium px-2 py-0.5 cursor-pointer"
                    >
                      {deletingThread && <Loader2 className="h-3 w-3 animate-spin" />}
                      <span>Confirm</span>
                    </button>
                    <button
                      type="button"
                      disabled={deletingThread}
                      onClick={() => setConfirmDeleteThread(false)}
                      className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] px-1 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteThread(true)}
                    className="ui-btn-secondary !py-1.5 hover:!border-[var(--danger-border)] hover:!text-[var(--danger)]"
                    title="Delete this thread and all its memories"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            </div>

            <ConversationFiles key={`${detail.thread.id}:${showPrivate}`}
              thread={detail.thread} memories={visibleMemories} includePrivate={showPrivate}
              refreshSignal={refreshSignal + attachmentRefresh}>
            {/* Rolling Handoff Card */}
            <div className="ui-card p-5 space-y-4 border-[var(--accent-border)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--accent)]">
                    Rolling Handoff State
                  </h3>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleToggleThreadPrivate}
                    className={
                      detail.thread.is_private
                        ? 'ui-btn-danger !py-1 !px-2.5 !text-xs'
                        : 'ui-btn-secondary !py-1 !px-2.5 !text-xs'
                    }
                  >
                    {detail.thread.is_private ? (
                      <>
                        <Lock className="h-3 w-3" />
                        <span>Private Thread</span>
                      </>
                    ) : (
                      <>
                        <Unlock className="h-3 w-3" />
                        <span>Shared Thread</span>
                      </>
                    )}
                  </button>

                  {!editingHandoff ? (
                    <button
                      type="button"
                      onClick={() => setEditingHandoff(true)}
                      className="ui-btn-secondary !py-1 !px-2.5 !text-xs"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>Edit Handoff</span>
                    </button>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingHandoff(false)}
                        className="ui-btn-ghost !py-1 !px-2.5 !text-xs"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={savingHandoff}
                        onClick={handleSaveHandoff}
                        className="ui-btn-primary !py-1 !px-3 !text-xs"
                      >
                        {savingHandoff ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Save className="h-3 w-3" />
                        )}
                        <span>Save</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {editingHandoff ? (
                <div className="space-y-4">
                  <div>
                    <label className="ui-label">Current Goal</label>
                    <input
                      type="text"
                      value={editGoal}
                      onChange={(e) => setEditGoal(e.target.value)}
                      className="ui-input"
                    />
                  </div>
                  <div>
                    <label className="ui-label">Summary</label>
                    <textarea
                      rows={2}
                      value={editSummary}
                      onChange={(e) => setEditSummary(e.target.value)}
                      className="ui-textarea"
                    />
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {/* Key decisions editor */}
                    <div className="space-y-2">
                      <label className="ui-label">Key Decisions</label>
                      {editDecisions.map((d, idx) => (
                        <div key={idx} className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={d}
                            onChange={(e) =>
                              setEditDecisions((prev) =>
                                prev.map((item, i) => (i === idx ? e.target.value : item)),
                              )
                            }
                            className="ui-input !py-1.5 !text-xs flex-1"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setEditDecisions((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="ui-btn-ghost !p-1.5 hover:!text-[var(--danger)]"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={newDecision}
                          onChange={(e) => setNewDecision(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newDecision.trim()) {
                              e.preventDefault();
                              setEditDecisions((prev) => [...prev, newDecision.trim()]);
                              setNewDecision('');
                            }
                          }}
                          placeholder="Add decision..."
                          className="ui-input !py-1.5 !text-xs flex-1"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (newDecision.trim()) {
                              setEditDecisions((prev) => [...prev, newDecision.trim()]);
                              setNewDecision('');
                            }
                          }}
                          className="ui-btn-secondary !p-1.5"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Open next steps editor */}
                    <div className="space-y-2">
                      <label className="ui-label">Open Next Steps</label>
                      {editNextSteps.map((s, idx) => (
                        <div key={idx} className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={s}
                            onChange={(e) =>
                              setEditNextSteps((prev) =>
                                prev.map((item, i) => (i === idx ? e.target.value : item)),
                              )
                            }
                            className="ui-input !py-1.5 !text-xs flex-1"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setEditNextSteps((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="ui-btn-ghost !p-1.5 hover:!text-[var(--danger)]"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={newStep}
                          onChange={(e) => setNewStep(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newStep.trim()) {
                              e.preventDefault();
                              setEditNextSteps((prev) => [...prev, newStep.trim()]);
                              setNewStep('');
                            }
                          }}
                          placeholder="Add next step..."
                          className="ui-input !py-1.5 !text-xs flex-1"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (newStep.trim()) {
                              setEditNextSteps((prev) => [...prev, newStep.trim()]);
                              setNewStep('');
                            }
                          }}
                          className="ui-btn-secondary !p-1.5"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-start gap-2.5">
                    <Target className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    <div>
                      <div className="ui-section-title">Current Goal</div>
                      <p className="text-sm text-[var(--text-primary)] mt-0.5 leading-relaxed font-medium">
                        {detail.thread.current_goal || (
                          <span className="text-[var(--text-muted)] italic font-normal">
                            No goal set yet — click Edit Handoff
                          </span>
                        )}
                      </p>
                    </div>
                  </div>

                  {detail.thread.summary && (
                    <p className="text-[13px] text-[var(--text-secondary)] leading-relaxed ui-subtle px-3.5 py-2.5">
                      {detail.thread.summary}
                    </p>
                  )}

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div className="ui-subtle p-3.5">
                      <div className="ui-section-title mb-2">
                        Key Decisions ({detail.thread.key_decisions.length})
                      </div>
                      {detail.thread.key_decisions.length === 0 ? (
                        <p className="text-xs text-[var(--text-muted)] italic">None recorded yet.</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {detail.thread.key_decisions.map((dec, idx) => (
                            <li
                              key={idx}
                              className="flex items-start gap-2 text-[13px] text-[var(--text-primary)] leading-relaxed"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-1" />
                              <span>{dec}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="ui-subtle p-3.5">
                      <div className="ui-section-title mb-2">
                        Open Next Steps ({detail.thread.open_next_steps.length})
                      </div>
                      {detail.thread.open_next_steps.length === 0 ? (
                        <p className="text-xs text-[var(--text-muted)] italic">
                          No open next steps.
                        </p>
                      ) : (
                        <ul className="space-y-1.5">
                          {detail.thread.open_next_steps.map((step, idx) => (
                            <li
                              key={idx}
                              className="flex items-start gap-2 text-[13px] text-[var(--text-primary)] leading-relaxed"
                            >
                              <Circle className="h-3.5 w-3.5 text-[var(--accent)] shrink-0 mt-1" />
                              <span>{step}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Linked Graph Nodes */}
              {visibleMemories.length === detail.memories.length && detail.linked_nodes.length > 0 && (
                <div className="pt-3 border-t ui-divider flex flex-wrap items-center gap-1.5">
                  <span className="ui-section-title mr-1">Linked Entities:</span>
                  {detail.linked_nodes.slice(0, 12).map((n) => (
                    <span
                      key={n.id}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--text-primary)]"
                    >
                      <NodeTypeBadge nodeType={n.node_type} />
                      <span>{n.name}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Chronological Turn Stream */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="ui-section-title">
                  Chronological Turn Stream ({visibleMemories.length})
                </h3>
              </div>

              {visibleMemories.length === 0 ? (
                <div className="ui-card p-8 text-center text-xs text-[var(--text-muted)]">
                  {detail.memories.length ? 'No shared turns. Enable Private to see hidden memories.' : 'No turns in this thread yet. Append one below.'}
                </div>
              ) : (
                <div className="space-y-3">
                  {visibleMemories.map((mem) => (
                    <article
                      key={mem.id}
                      className={`ui-card p-4 space-y-3 transition-colors ${
                        mem.pinned
                          ? '!border-amber-400/70 dark:!border-amber-500/45'
                          : mem.is_private
                            ? '!border-rose-300 dark:!border-rose-500/35'
                            : ''
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <AgentBadge agent={mem.source_agent} size="sm" />
                          <span className="text-[10.5px] font-mono uppercase px-2 py-0.5 rounded-md bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-secondary)]">
                            {mem.role}
                          </span>
                          {mem.model && (
                            <span className="text-xs font-mono text-[var(--text-muted)]">
                              {mem.model}
                            </span>
                          )}
                          <span
                            className="text-xs text-[var(--text-muted)]"
                            title={formatDateTime(mem.created_at)}
                          >
                            {formatRelativeTime(mem.created_at)}
                          </span>
                          <span
                            className={`text-[10.5px] px-2 py-0.5 rounded-full border font-medium ${
                              mem.embedding_status === 'ready'
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/12 dark:border-emerald-500/25 dark:text-emerald-300'
                                : mem.embedding_status === 'failed'
                                  ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/12 dark:border-rose-500/25 dark:text-rose-300'
                                  : 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/12 dark:border-amber-500/25 dark:text-amber-300'
                            }`}
                          >
                            {mem.embedding_status || 'pending'}
                          </span>
                        </div>

                        <div className="flex items-center gap-1">
                          <MemoryFileButton memoryId={mem.id} />
                          <button
                            type="button"
                            onClick={() => void handleToggleMemoryPin(mem)}
                            className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                              mem.pinned
                                ? 'text-amber-600 dark:text-amber-300 bg-amber-500/15'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
                            }`}
                            title={mem.pinned ? 'Unpin memory' : 'Pin memory'}
                          >
                            <Pin className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleToggleMemoryPrivate(mem)}
                            className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                              mem.is_private
                                ? 'text-rose-600 dark:text-rose-300 bg-rose-500/15'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
                            }`}
                            title={mem.is_private ? 'Make shared' : 'Mark private'}
                          >
                            {mem.is_private ? (
                              <Lock className="h-3.5 w-3.5" />
                            ) : (
                              <Unlock className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMemory(mem);
                              setEditMemContent(mem.content);
                              setEditMemSummary(mem.summary || '');
                              setEditMemTags((mem.tags || []).join(', '));
                            }}
                            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
                            title="Edit memory"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteMemory(mem.id)}
                            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] transition-colors cursor-pointer"
                            title="Delete memory"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {mem.summary && (
                        <div className="text-xs font-medium text-[var(--accent)] bg-[var(--accent-soft)] border border-[var(--accent-border)] rounded-lg px-3 py-1.5">
                          {mem.summary}
                        </div>
                      )}

                      <div className="text-[13.5px] text-[var(--text-primary)] leading-relaxed whitespace-pre-wrap break-words">
                        {mem.content}
                      </div>

                      <AttachmentRows memoryId={mem.id} />
                      {mem.tags && mem.tags.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <Tag className="h-3 w-3 text-[var(--text-muted)]" />
                          {mem.tags.map((tag) => (
                            <span key={tag} className="ui-badge !text-[11px]">
                              #{tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </div>

            </ConversationFiles>

            {/* Append Manual Turn Form */}
            <form onSubmit={handleAppendTurn} className="ui-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                  Append Manual Turn
                </h4>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={appendAgent}
                    onChange={(e) => setAppendAgent(e.target.value)}
                    className="ui-select !w-auto !py-1 !px-2.5 !text-xs"
                  >
                    {KNOWN_AGENTS.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                  <select
                    value={appendRole}
                    onChange={(e) => setAppendRole(e.target.value)}
                    className="ui-select !w-auto !py-1 !px-2.5 !text-xs"
                  >
                    <option value="user">user</option>
                    <option value="assistant">assistant</option>
                    <option value="note">note</option>
                    <option value="decision">decision</option>
                  </select>
                  <input
                    type="text"
                    value={appendModel}
                    onChange={(e) => setAppendModel(e.target.value)}
                    placeholder="model (opt)"
                    className="ui-input !w-28 !py-1 !px-2.5 !text-xs"
                  />
                </div>
              </div>

              <textarea
                rows={3}
                value={appendContent}
                onChange={(e) => setAppendContent(e.target.value)}
                placeholder="Add a note, decision, or cross-agent turn to this thread..."
                className="ui-textarea leading-relaxed"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="text"
                    value={appendTags}
                    onChange={(e) => setAppendTags(e.target.value)}
                    placeholder="tags (comma separated)"
                    className="ui-input !w-48 !py-1 !px-2.5 !text-xs"
                  />
                  <label className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={appendPrivate}
                      onChange={(e) => setAppendPrivate(e.target.checked)}
                      className="rounded border-[var(--border-strong)] text-rose-500"
                    />
                    <span>Private</span>
                  </label>
                </div>

                <button
                  type="submit"
                  disabled={appending || !appendContent.trim()}
                  className="ui-btn-primary"
                >
                  {appending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  <span>Append Turn</span>
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </section>

      {/* Switch Agent Handoff Modal */}
      {switchModalPrompt !== null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 dark:bg-black/65 backdrop-blur-xs p-4"
          onClick={() => setSwitchModalPrompt(null)}
        >
          <div
            className="w-full max-w-2xl ui-card overflow-hidden flex flex-col max-h-[85vh]"
            style={{ boxShadow: 'var(--shadow-float)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-3.5 border-b ui-divider">
              <div className="flex items-center gap-2.5">
                <ArrowRightLeft className="h-4 w-4 text-[var(--accent)]" />
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Switch Agent Handoff Brief
                  </h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    Paste this into{' '}
                    <span className="text-[var(--accent)] font-medium">{targetAgent}</span> to
                    continue seamlessly (or invoke{' '}
                    <code className="font-mono text-[var(--text-primary)]">memory_resume</code>).
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSwitchModalPrompt(null)}
                className="ui-btn-ghost !p-1.5"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto flex-1">
              <pre className="ui-subtle p-4 text-xs text-[var(--text-primary)] font-mono whitespace-pre-wrap leading-relaxed">
                {switchModalPrompt}
              </pre>
            </div>
            <div className="px-5 py-3 border-t ui-divider flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSwitchModalPrompt(null)}
                className="ui-btn-secondary"
              >
                Close
              </button>
              <CopyButton text={switchModalPrompt} label="Copy Full Brief" variant="primary" />
            </div>
          </div>
        </div>
      )}

      {/* Inline Memory Edit Modal */}
      {editingMemory && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 dark:bg-black/65 backdrop-blur-xs p-4"
          onClick={() => setEditingMemory(null)}
        >
          <div
            className="w-full max-w-xl ui-card overflow-hidden"
            style={{ boxShadow: 'var(--shadow-float)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-3.5 border-b ui-divider">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">Edit Memory</h3>
              <button
                type="button"
                onClick={() => setEditingMemory(null)}
                className="ui-btn-ghost !p-1.5"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleSaveMemoryEdit} className="p-5 space-y-3.5">
              <div>
                <label className="ui-label">Summary</label>
                <input
                  type="text"
                  value={editMemSummary}
                  onChange={(e) => setEditMemSummary(e.target.value)}
                  className="ui-input"
                />
              </div>
              <div>
                <label className="ui-label">Content</label>
                <textarea
                  rows={6}
                  value={editMemContent}
                  onChange={(e) => setEditMemContent(e.target.value)}
                  className="ui-textarea leading-relaxed"
                />
              </div>
              <div>
                <label className="ui-label">Tags (comma separated)</label>
                <input
                  type="text"
                  value={editMemTags}
                  onChange={(e) => setEditMemTags(e.target.value)}
                  className="ui-input"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingMemory(null)}
                  className="ui-btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" disabled={savingMem} className="ui-btn-primary">
                  {savingMem && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Save Changes</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
