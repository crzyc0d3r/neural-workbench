import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { File as FileIcon, Loader2, Paperclip, Trash2, X } from 'lucide-react';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/agents';
import type { AttachmentDto, MemoryDto, ThreadDto } from '../types/api';
import { FileDetails, FileDownload, fileSize } from './FileBlob';

interface Panel {
  memoryId: string | null;
  file?: AttachmentDto;
}

interface Library {
  byMemory: Map<string | null, AttachmentDto[]>;
  includePrivate: boolean;
  open: (panel: Panel) => void;
}

const Files = createContext<Library | null>(null);

interface Props {
  thread: ThreadDto;
  memories: MemoryDto[];
  includePrivate: boolean;
  refreshSignal: number;
  children: ReactNode;
}

// Mount one library per thread and privacy setting. Loading a conversation only
// requests attachment metadata. Original bytes are fetched on explicit action.
export function ConversationFiles({ thread, memories, includePrivate, refreshSignal, children }: Props) {
  const [items, setItems] = useState<AttachmentDto[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [panel, setPanel] = useState<Panel>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api.listAttachments(thread.id, includePrivate, controller.signal).then(data => {
      if (!controller.signal.aborted) setItems(data);
    }).catch(err => {
      if (controller.signal.aborted) return;
      setItems([]);
      setError(err instanceof Error ? err.message : 'Could not load files.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [thread.id, includePrivate, refreshSignal, revision]);

  const visible = useMemo(() => new Set(memories.map(memory => memory.id)), [memories]);
  const byMemory = useMemo(() => {
    const groups = new Map<string | null, AttachmentDto[]>();
    for (const file of items) {
      if (file.thread_id !== thread.id || (file.memory_id && !visible.has(file.memory_id))) continue;
      const files = groups.get(file.memory_id) ?? [];
      files.push(file);
      groups.set(file.memory_id, files);
    }
    return groups;
  }, [items, thread.id, visible]);
  const linked = panel?.memoryId ? memories.find(m => m.id === panel.memoryId) : undefined;
  const conversation = byMemory.get(null) ?? [];
  const memoryFiles = Array.from(byMemory.entries()).flatMap(([id, list]) => id ? list : []);

  return <Files.Provider value={{ byMemory, open: setPanel, includePrivate }}>
    <section className="ui-card px-4 py-3 space-y-2" aria-label="Conversation attachments">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
          <Paperclip size={15} className="text-[var(--accent)]" />
          <h3>Attachments{!loading && !error && ` (${conversation.length + memoryFiles.length})`}</h3>
          {loading && <Loader2 className="animate-spin" size={14} />}
          {memoryFiles.length > 0 && <button type="button" aria-expanded={showAll}
            className="font-normal text-xs cursor-pointer text-[var(--accent)] hover:underline" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Hide' : 'Show'} {memoryFiles.length} memory {memoryFiles.length === 1 ? 'file' : 'files'}
          </button>}
        </div>
        <button type="button" className="ui-btn-secondary !text-xs !py-1.5" data-testid="attach-thread-file"
          onClick={() => setPanel({ memoryId: null })}>
          <Paperclip size={14} /> Attach file
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-[var(--danger)]">
        {error} <button type="button" className="underline" onClick={() => setRevision(n => n + 1)}>Retry</button>
      </p>}
      <AttachmentRows memoryId={null} />
      {showAll && memoryFiles.length > 0 && <div className="border-t ui-divider pt-2 space-y-2">
        <p className="ui-section-title">Files on individual memories</p>
        <FileRows files={memoryFiles} />
      </div>}
    </section>
    {children}
    {panel && (!panel.memoryId || linked) && (
      <AttachmentDialog panel={panel} thread={thread} memory={linked} includePrivate={includePrivate}
        onClose={() => setPanel(undefined)} onChanged={() => { setPanel(undefined); setRevision(n => n + 1); }} />
    )}
  </Files.Provider>;
}

export function MemoryFileButton({ memoryId }: { memoryId: string }) {
  const { open } = useContext(Files)!;
  return <button type="button" aria-label="Attach file to memory" title="Attach file to memory"
    data-testid={`attach-memory-${memoryId}`} className="ui-btn-ghost !p-1.5" onClick={() => open({ memoryId })}>
    <Paperclip size={14} />
  </button>;
}

export function AttachmentRows({ memoryId }: { memoryId: string | null }) {
  const files = useContext(Files)!.byMemory.get(memoryId);
  return files?.length ? <FileRows files={files} /> : null;
}

function FileRows({ files }: { files: AttachmentDto[] }) {
  const { includePrivate, open } = useContext(Files)!;
  return <ul className="grid gap-1.5 max-h-60 overflow-y-auto">
    {files.map(file => <li key={file.id} className="ui-subtle flex gap-1 items-center min-w-0 px-2 py-1.5">
      <button type="button" className="min-w-0 flex flex-1 items-center gap-2 text-left text-xs cursor-pointer hover:text-[var(--accent)]"
        onClick={() => open({ memoryId: file.memory_id, file })} title={`Open ${file.name} · ${formatDateTime(file.created_at)}`}>
        <FileIcon size={15} className="shrink-0 text-[var(--accent)]" />
        <span className="truncate font-medium">{file.name}</span>
        {file.source_connector_id && <span className="ui-badge shrink-0">Connector</span>}
        <span className="shrink-0 text-[var(--text-secondary)]">{fileSize(file.byte_size)}</span>
      </button>
      <FileDownload attachmentId={file.id} path={file.name} includePrivate={includePrivate} label={`Download ${file.name}`} />
    </li>)}
  </ul>;
}

function AttachmentDialog({ panel, thread, memory, includePrivate, onClose, onChanged }: {
  panel: Panel;
  thread: ThreadDto;
  memory?: MemoryDto;
  includePrivate: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [upload, setUpload] = useState<File>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const file = panel.file;
  const owner = memory ? 'memory' : 'conversation';
  const oversized = upload && upload.size > 64 * 1024 * 1024;
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  async function save() {
    if (busy || oversized || (file ? !confirm : !upload)) return;
    setBusy(true);
    setError('');
    try {
      if (file) {
        const result = await api.deleteAttachment(file.id, includePrivate);
        if (!result.deleted) throw new Error('This attachment could not be removed.');
      } else if (upload) {
        await api.attachFile(thread.id, panel.memoryId, upload, includePrivate);
      }
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Attachment request failed.');
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="ui-card m-auto w-[min(34rem,92vw)] max-h-[90dvh] overflow-y-auto p-5 space-y-4 backdrop:bg-slate-950/55"
    aria-labelledby="thread-file-title" onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <header className="flex justify-between gap-3 items-start">
      <div className="min-w-0">
        <h2 id="thread-file-title" className="font-semibold text-base [overflow-wrap:anywhere]">
          {file ? file.name : `Attach file to ${owner}`}
        </h2>
        <p className="text-xs mt-1 truncate text-[var(--text-secondary)]">{thread.title}</p>
      </div>
      <button type="button" className="ui-btn-ghost !p-1.5" aria-label="Close" onClick={onClose} disabled={busy}><X size={16} /></button>
    </header>
    {memory && <p className="ui-subtle p-3 text-xs text-[var(--text-secondary)]">
      <strong>{memory.source_agent} · {memory.role}</strong>
      <span className="line-clamp-2 mt-1 [overflow-wrap:anywhere]">{memory.summary || memory.content}</span>
    </p>}
    {file ? <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
        <span>{file.source_connector_id ? 'Connector memory' : 'Attached'} · {formatDateTime(file.created_at)}</span>
        <FileDownload attachmentId={file.id} path={file.name} includePrivate={includePrivate} label={`Download ${file.name}`} />
      </div>
      <div className="[&_.project-blob]:p-0">
        <FileDetails attachmentId={file.id} includePrivate={includePrivate} path={file.name}
          binary={file.is_binary} bytes={file.byte_size} hash={file.blob_hash} />
      </div>
      {confirm && <p className="text-sm text-[var(--danger)]">Remove this attachment from the {owner}? This action cannot be undone.</p>}
    </> : <>
      <label className="block text-sm">
        Choose file
        <input type="file" data-testid="attachment-upload-input" disabled={busy} className="ui-input mt-1.5 file:cursor-pointer file:mr-3 file:text-[var(--accent)]"
          onChange={e => { setUpload(e.target.files?.[0]); setError(''); }} />
      </label>
      <p className="text-xs text-[var(--text-secondary)]">
        {upload ? `${fileSize(upload.size)} · ` : ''}Up to 64 MiB. This file follows the privacy of the {owner}.
        {(thread.is_private || memory?.is_private) && ' Private visibility is currently enabled.'}
      </p>
    </>}
    {(error || oversized) && <p role="alert" className="text-sm text-[var(--danger)]">
      {oversized ? 'This file exceeds the 64 MiB upload limit.' : error}
    </p>}
    <footer className="flex justify-end gap-2">
      <button type="button" className="ui-btn-secondary" onClick={() => confirm ? setConfirm(false) : onClose} disabled={busy}>
        {file && !confirm ? 'Close' : 'Cancel'}
      </button>
      {file && !confirm ? <button type="button" className="ui-btn-danger" title="Requires administrator access" onClick={() => setConfirm(true)}>
        <Trash2 size={14} /> Remove attachment
      </button> : <button type="button" className={file ? 'ui-btn-danger' : 'ui-btn-primary'}
        disabled={busy || (!file && (!upload || oversized))} onClick={save}>
        {busy && <Loader2 size={15} className="animate-spin" />}{file ? 'Confirm removal' : 'Attach file'}
      </button>}
    </footer>
  </dialog>;
}
