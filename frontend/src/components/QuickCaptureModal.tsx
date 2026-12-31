import { useState, type FormEvent } from 'react';
import { X, Sparkles, Lock, Pin, Loader2 } from 'lucide-react';
import { api } from '../lib/api';
import { KNOWN_AGENTS, todayIsoDate } from '../lib/agents';
import type { StoreTurnResult } from '../types/api';

export interface QuickCaptureModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (result: StoreTurnResult) => void;
}

export function QuickCaptureModal({ open, onClose, onCreated }: QuickCaptureModalProps) {
  const [topic, setTopic] = useState('general');
  const [title, setTitle] = useState('');
  const [sourceAgent, setSourceAgent] = useState<string>('antigravity');
  const [role, setRole] = useState<string>('note');
  const [model, setModel] = useState('');
  const [dateBucket, setDateBucket] = useState(todayIsoDate());
  const [content, setContent] = useState('');
  const [summary, setSummary] = useState('');
  const [tagsRaw, setTagsRaw] = useState('');
  const [pinned, setPinned] = useState(false);
  const [isPrivate, setIsPrivate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!content.trim()) {
      setError('Note or memory content is required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const tags = tagsRaw
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const result = await api.createMemory({
        topic: topic.trim() || 'general',
        thread_title: title.trim() || undefined,
        date: dateBucket || todayIsoDate(),
        role,
        content: content.trim(),
        summary: summary.trim() || undefined,
        source_agent: sourceAgent,
        model: model.trim() || undefined,
        tags,
        pinned,
        is_private: isPrivate,
      });
      setContent('');
      setSummary('');
      setTitle('');
      setTagsRaw('');
      setPinned(false);
      setIsPrivate(false);
      onCreated(result);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to store memory');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 dark:bg-black/65 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl ui-card overflow-hidden"
        style={{ boxShadow: 'var(--shadow-float)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b ui-divider">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] flex items-center justify-center">
              <Sparkles className="h-4 w-4 text-[var(--accent)]" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                New Note / Quick Capture
              </h2>
              <p className="text-xs text-[var(--text-muted)]">
                Instantly indexed for semantic search and cross-agent handoff
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="ui-btn-ghost !p-1.5"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="ui-label">Topic</label>
              <input
                type="text"
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder="e.g. architecture, product, research"
                className="ui-input"
              />
            </div>
            <div>
              <label className="ui-label">Conversation Title (optional)</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Auto-titled if left blank"
                className="ui-input"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className="ui-label">Source Agent</label>
              <select
                value={sourceAgent}
                onChange={(e) => setSourceAgent(e.target.value)}
                className="ui-select"
              >
                {KNOWN_AGENTS.map((ag) => (
                  <option key={ag} value={ag}>
                    {ag}
                  </option>
                ))}
                <option value="unknown">unknown</option>
              </select>
            </div>
            <div>
              <label className="ui-label">Kind</label>
              <select
                value={role}
                onChange={(e) => setRole(e.target.value)}
                className="ui-select"
              >
                <option value="note">note</option>
                <option value="decision">decision</option>
                <option value="user">user</option>
                <option value="assistant">assistant</option>
              </select>
            </div>
            <div>
              <label className="ui-label">Model (opt)</label>
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="e.g. claude-3-7"
                className="ui-input"
              />
            </div>
            <div>
              <label className="ui-label">Date</label>
              <input
                type="date"
                value={dateBucket}
                onChange={(e) => setDateBucket(e.target.value)}
                className="ui-input"
              />
            </div>
          </div>

          <div>
            <label className="ui-label">Content</label>
            <textarea
              rows={5}
              autoFocus
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Write a note, key decision, action item, or conversation turn..."
              className="ui-textarea leading-relaxed resize-y"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="ui-label">One-line Summary (optional)</label>
              <input
                type="text"
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="Short headline for quick scanning"
                className="ui-input"
              />
            </div>
            <div>
              <label className="ui-label">Tags (comma separated)</label>
              <input
                type="text"
                value={tagsRaw}
                onChange={(e) => setTagsRaw(e.target.value)}
                placeholder="decision, roadmap, handoff"
                className="ui-input"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 pt-1">
            <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="rounded border-[var(--border-strong)] text-[var(--accent)] focus:ring-[var(--accent)]"
              />
              <Pin className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
              <span>Pin to top</span>
            </label>

            <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={isPrivate}
                onChange={(e) => setIsPrivate(e.target.checked)}
                className="rounded border-[var(--border-strong)] text-rose-500 focus:ring-rose-500"
              />
              <Lock className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
              <span>Private (off default recall & exports)</span>
            </label>
          </div>

          {error && (
            <div className="rounded-lg bg-[var(--danger-soft)] border border-[var(--danger-border)] px-3 py-2 text-xs text-[var(--danger)]">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-3 border-t ui-divider">
            <button
              type="button"
              onClick={onClose}
              className="ui-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="ui-btn-primary"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>Save Memory</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
