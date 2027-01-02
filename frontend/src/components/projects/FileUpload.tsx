import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertTriangle, FileUp, Loader2, Upload, X } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { WorkspaceDto, WorkspaceFileDto } from '../../types/api';
import { fileSize } from '../FileBlob';

interface UploadProps {
  workspace: WorkspaceDto;
  folder: string;
  files?: WorkspaceFileDto[];
  loadError?: string;
  onClose: () => void;
  onRefresh: () => void;
  onUploaded: (path: string) => void;
}

const maxSize = 64 * 1024 * 1024;

function pathError(path: string, files?: WorkspaceFileDto[]) {
  if (!path || /^[a-z]:/i.test(path) || /[\\\0]/.test(path) ||
      path.split('/').some(part => !part || part === '..' || part === '.')) {
    return 'Enter a relative file path using forward slashes, such as assets/logo.png.';
  }
  if (files?.some(f => f.file_path.startsWith(`${path}/`) || path.startsWith(`${f.file_path}/`))) {
    return 'A folder or file blocks this path. Choose another destination.';
  }
  return '';
}

export function FileUpload({ workspace, folder, files, loadError, onClose, onRefresh, onUploaded }: UploadProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [file, setFile] = useState<File>();
  const [value, setValue] = useState('');
  const [confirmed, setConfirmed] = useState('');
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = value.trim();
  const existing = files?.find(item => item.file_path === path);
  const revision = `${workspace.last_snapshot_id}:${existing?.blob_hash}`;
  const problem = !file ? '' : file.size > maxSize
    ? 'This file exceeds the 64 MiB upload limit.'
    : pathError(path, files);
  const disabled = busy || !file || !files || !!problem || (!!existing && confirmed !== revision);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  function choose(selected: FileList | null) {
    if (!selected?.length || busy) return;
    setConfirmed('');
    setError('');
    if (selected.length !== 1) {
      setFile(undefined);
      setError('Choose one file per upload.');
      return;
    }
    const next = selected[0];
    const prefix = folder ? folder + '/' : '';
    if (!value.trim() || value === prefix + file?.name) setValue(prefix + next.name);
    else if (value.endsWith('/')) setValue(value + next.name);
    setFile(next);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || !file) return;
    setBusy(true);
    setError('');
    try {
      await api.uploadWorkspaceFile(workspace.id, path, file, workspace.last_snapshot_id);
      onUploaded(path);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConfirmed('');
        setError('The workspace changed. Review the refreshed destination before retrying.');
        onRefresh();
      } else {
        setError(err instanceof Error ? err.message : 'Could not upload this file.');
      }
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="project-dialog ui-card" aria-labelledby="upload-file-heading"
    onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <form className="space-y-4" onSubmit={submit}>
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="upload-file-heading" className="font-semibold text-lg">Upload file</h2>
          <p className="text-xs text-[var(--text-secondary)] mt-1 break-words">
            {workspace.name} · {workspace.machine_name} · {workspace.branch}
          </p>
        </div>
        <button className="ui-btn-ghost" type="button" disabled={busy} aria-label="Close" onClick={onClose}><X size={16} /></button>
      </header>
      <label className="project-file-drop" data-dragging={dragging}
        onDragOver={e => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); choose(e.dataTransfer.files); }}>
        <input type="file" className="sr-only" aria-label="Choose file" data-testid="workspace-upload-input"
          disabled={busy} onChange={e => choose(e.target.files)} />
        <FileUp size={24} />
        <strong>{file ? file.name : 'Choose a file or drop it here'}</strong>
        <span>{file ? `${fileSize(file.size)} · Choose a different file` : 'Any file type · Up to 64 MiB'}</span>
      </label>
      <label>Workspace path
        <input data-testid="workspace-upload-path" className="ui-input font-mono" required disabled={busy}
          value={value} placeholder={folder ? `${folder}/filename` : 'folder/filename'} spellCheck={false}
          onChange={e => { setValue(e.target.value); setConfirmed(''); setError(''); }} />
      </label>
      {existing && !problem && file ? <div className="project-replace-warning">
        <div className="flex items-start gap-2">
          <AlertTriangle size={16} />
          <p>Uploading replaces <strong>{path}</strong> ({fileSize(existing.byte_size)}) in this workspace.
            The previous version stays in snapshot history.</p>
        </div>
        <label><input type="checkbox" disabled={busy} checked={confirmed === revision}
          onChange={e => setConfirmed(e.target.checked ? revision : '')} /> Replace the existing file</label>
      </div> : <p className="text-xs text-[var(--text-secondary)]">
        Creates a new snapshot in Brain. Local checkouts stay unchanged.
      </p>}
      {(problem || loadError || error) && <p role="alert" className="text-sm text-[var(--danger)]">
        {problem || loadError || error}
      </p>}
      <footer className="flex justify-end gap-2">
        <button className="ui-btn-secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="ui-btn-primary" disabled={disabled} type="submit">
          {busy ? <Loader2 size={15} className="animate-spin" /> : <Upload size={15} />}
          {busy ? 'Uploading…' : existing ? 'Replace file' : 'Upload file'}
        </button>
      </footer>
    </form>
  </dialog>;
}
