import { useState, type FormEvent } from 'react';
import { X, Sparkles, Lock, Pin, Loader2 } from 'lucide-react';
import { api } from '../lib/api';
import { KNOWN_AGENTS, todayIsoDate } from '../lib/agents';
import type { StoreTurnResult } from '../types/api';

interface QuickCaptureModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (result: StoreTurnResult) => void;
}

export function QuickCaptureModal({ open, onClose, onCreated }: QuickCaptureModalProps) {
  const [topic, setTopic] = useState('general');
  const [title, setTitle] = useState('');
  const [sourceAgent, setSourceAgent] = useState<string>('antigravity');
  const [role, setRole] = useState<string>('user');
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
      setError('Memory content is required.');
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="w-full max-w-xl rounded-2xl bg-[#111827] border border-slate-800 shadow-2xl shadow-black/70 overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800/80">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-cyan-500/15 border border-cyan-400/30 flex items-center justify-center">
              <Sparkles className="h-4 w-4 text-cyan-300" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Quick Capture Memory</h2>
              <p className="text-[11px] text-slate-400">
                Sub-ms Postgres commit + async 384-dim DiskANN embedding
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Topic</label>
              <input
                type="text"
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder="e.g. architecture, research"
                className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-3 py-2 text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Thread Title (optional)</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Auto-titled if blank"
                className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-3 py-2 text-xs text-slate-100"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Source Agent</label>
              <select
                value={sourceAgent}
                onChange={(e) => setSourceAgent(e.target.value)}
                className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-2.5 py-2 text-xs text-slate-100"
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
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Role</label>
              <select
                value={role}
                onChange={(e) => setRole(e.target.value)}
                className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-2.5 py-2 text-xs text-slate-100"
              >
                <option value="user">user</option>
                <option value="assistant">assistant</option>
                <option value="note">note</option>
                <option value="decision">decision</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Model</label>
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="e.g. claude-3-7"
                className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-2.5 py-2 text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Date</label>
              <input
                type="date"
                value={dateBucket}
                onChange={(e) => setDateBucket(e.target.value)}
                className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-2.5 py-2 text-xs text-slate-100"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">Memory Content</label>
            <textarea
              rows={5}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Paste a decision, architecture note, or conversation turn..."
              className="w-full rounded-xl bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-3 py-2.5 text-xs text-slate-100 leading-relaxed resize-y"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Summary (optional)</label>
              <input
                type="text"
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="One-line gist for FTS weight A"
                className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-3 py-2 text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Tags (comma separated)</label>
              <input
                type="text"
                value={tagsRaw}
                onChange={(e) => setTagsRaw(e.target.value)}
                placeholder="decision, rust, handoff"
                className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-3 py-2 text-xs text-slate-100"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 text-cyan-400 focus:ring-cyan-500/30"
              />
              <Pin className="h-3.5 w-3.5 text-amber-400" />
              <span>Pin memory</span>
            </label>

            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={isPrivate}
                onChange={(e) => setIsPrivate(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 text-rose-400 focus:ring-rose-500/30"
              />
              <Lock className="h-3.5 w-3.5 text-rose-400" />
              <span>Private (excluded from default recall)</span>
            </label>
          </div>

          {error && (
            <div className="rounded-lg bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800/80">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-lg text-xs font-medium text-slate-300 hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-slate-950 font-semibold text-xs transition-colors cursor-pointer"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>Store Memory</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
