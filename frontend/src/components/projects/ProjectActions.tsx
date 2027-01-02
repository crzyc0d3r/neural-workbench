import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronsUpDown, Loader2, Plus, Search, Trash2, X, type LucideIcon } from 'lucide-react';
import { api } from '../../lib/api';
import type { ProjectDto, WorkspaceDto } from '../../types/api';

interface PickerItem {
  id: string;
  label: string;
  detail: string;
}

interface PickerProps {
  noun: string;
  items: PickerItem[];
  current: string;
  icon: LucideIcon;
  onSelect: (id: string) => void;
  onCreate: () => void;
}

export function Picker({ noun, items, current, icon: Icon, onSelect, onCreate }: PickerProps) {
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const label = items.find(item => item.id === current)?.label;
  const matches = items.filter(item =>
    `${item.label} ${item.detail}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  useEffect(() => {
    if (!open) return;
    function outside(e: Event) {
      if (!container.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div className="project-picker" ref={container} onKeyDown={e => { if (e.key === 'Escape') close(); }}>
      <button ref={trigger} className="ui-btn-secondary" aria-expanded={open} title={label}
        aria-label={`Select ${noun}, ${label || 'none'}`} onClick={() => { setQuery(''); setOpen(!open); }}>
        <Icon size={16} className="text-[var(--text-secondary)]" />
        <span className="truncate">{label || `Select ${noun}`}</span>
        <ChevronsUpDown size={14} className="ml-auto text-[var(--text-muted)]" />
      </button>
      {open && (
        <div className="project-options ui-card">
          <div className="project-search">
            <Search size={15} />
            <input autoFocus aria-label={`Find ${noun}`} className="ui-input" placeholder={`Find ${noun}…`}
              value={query} onChange={e => setQuery(e.target.value)} />
          </div>
          <div className="overflow-y-auto min-h-0">
            {matches.map(item => (
              <button className="project-row" key={item.id} aria-current={current === item.id}
                onClick={() => { close(); onSelect(item.id); }}>
                <span className="min-w-0">
                  <span className="block truncate font-medium">{item.label}</span>
                  <span className="block truncate text-xs text-[var(--text-muted)]">{item.detail}</span>
                </span>
                {item.id === current && <Check size={15} className="ml-auto text-[var(--accent)]" />}
              </button>
            ))}
            {!matches.length && <p className="p-3 text-xs">No matching {noun}s</p>}
          </div>
          <button className="project-row border-t ui-divider" onClick={() => { close(); onCreate(); }}>
            <Plus size={15} /> New {noun}
          </button>
        </div>
      )}
    </div>
  );
}

const actionNames = {
  project: 'New project',
  workspace: 'New workspace',
  push: 'Push file',
  sync: 'Sync workspace',
  settings: 'Project settings',
  deleteProject: 'Delete project',
  deleteWorkspace: 'Delete workspace',
};
export type Action = keyof typeof actionNames;

interface ActionProps {
  action: Action;
  project?: ProjectDto;
  workspace?: WorkspaceDto;
  peers: WorkspaceDto[];
  onClose: () => void;
  onAction: (a: Action) => void;
  onSaved: (message: string, projectId?: string, workspaceId?: string) => void;
}

export function ProjectActions({ action, project, workspace, peers, onClose, onAction, onSaved }: ActionProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deleting = action === 'deleteProject' || action === 'deleteWorkspace';

  useEffect(() => {
    const current = dialog.current!;
    current.showModal();
    return () => current.close();
  }, []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const get = (name: string) => String(form.get(name) || '').trim();
    setBusy(true);
    setError('');
    try {
      if (action === 'project') {
        const created = await api.createProject({
          name: get('name'), slug: get('slug') || undefined, description: get('description'),
          default_branch: get('branch') || 'main', repo_url: get('repo'),
        });
        onSaved(`Created ${created.name}`, created.id);
      } else if (action === 'workspace' && project) {
        const created = await api.createWorkspace(project.id, {
          name: get('name'), machine_name: get('machine'), local_path: get('path'), branch: get('branch'),
        });
        onSaved(`Created workspace ${created.name}`, project.id, created.id);
      } else if (action === 'sync' && workspace) {
        const res = await api.syncWorkspaceFrom(workspace.id, get('source'));
        onSaved(`Synced ${res.files_synced} files and indexed ${res.symbols_indexed} symbols.`);
      } else if (action === 'push' && workspace) {
        const res = await api.pushWorkspace(workspace.id, {
          machine_name: workspace.machine_name, branch: workspace.branch, incremental: true,
          message: get('message') || `Updated ${get('path')}`,
          files: [{ path: get('path'), content: String(form.get('source')), encoding: 'utf8' }],
        });
        onSaved(`Pushed ${get('path')} and indexed ${res.symbols_indexed} symbols.`);
      } else if (action === 'deleteProject' && project) {
        await api.deleteProject(project.id);
        onSaved(`Deleted ${project.name}`);
      } else if (action === 'deleteWorkspace' && workspace) {
        await api.deleteWorkspace(workspace.id);
        onSaved(`Deleted ${workspace.name}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save changes.');
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="project-dialog-title" className="project-dialog ui-card"
      onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
      <form onSubmit={submit} className="space-y-4">
        <header className="flex items-center justify-between gap-4">
          <h2 id="project-dialog-title" className="font-semibold text-lg">{actionNames[action]}</h2>
          <button type="button" className="ui-btn-ghost" aria-label="Close" onClick={onClose} disabled={busy}><X size={16} /></button>
        </header>
        {action !== 'project' && (
          <div className="ui-subtle p-3 text-sm break-words">
            <strong>{project?.name}</strong>
            {action === 'settings' && <>
              <p>{project?.description}</p>
              <p className="text-xs font-mono">{project?.repo_url}</p>
            </>}
            {workspace && action !== 'workspace' && action !== 'deleteProject' && (
              <div className="text-[var(--text-secondary)]">
                {workspace.name} · {workspace.machine_name} · {workspace.branch}
                {action === 'settings' && <p className="text-xs font-mono">{workspace.local_path}</p>}
              </div>
            )}
          </div>
        )}
        {action === 'settings' && (
          <div className="flex flex-wrap gap-2">
            <button className="ui-btn-secondary" type="button" onClick={() => onAction('workspace')}><Plus size={15} /> New workspace</button>
            {workspace && <button type="button" className="ui-btn-danger" onClick={() => onAction('deleteWorkspace')}><Trash2 size={15} /> Delete workspace</button>}
            <button type="button" className="ui-btn-danger" onClick={() => onAction('deleteProject')}><Trash2 size={15} /> Delete project</button>
          </div>
        )}
        {action === 'project' && <>
          <label>Project name<input autoFocus required className="ui-input" name="name" /></label>
          <div className="grid grid-cols-2 gap-3">
            <label>Slug<input className="ui-input" name="slug" placeholder="Automatic" /></label>
            <label>Default branch<input className="ui-input" name="branch" defaultValue="main" /></label>
          </div>
          <label>Repository URL<input className="ui-input" name="repo" /></label>
          <label>Description<textarea className="ui-textarea" name="description" rows={3} /></label>
        </>}
        {action === 'workspace' && <>
          <label>Workspace name<input autoFocus className="ui-input" name="name" required /></label>
          <label>Machine<input name="machine" className="ui-input" required list="project-machines" placeholder="Hostname" /></label>
          <datalist id="project-machines">{[...new Set([workspace, ...peers].map(w => w?.machine_name).filter(Boolean))].map(m => <option key={m} value={m} />)}</datalist>
          <label>Branch<input name="branch" className="ui-input" defaultValue={project?.default_branch} /></label>
          <label>Local path<input name="path" className="ui-input" /></label>
        </>}
        {action === 'sync' && <>
          <label>Copy from<select className="ui-select" name="source" defaultValue="" required>
            <option value="" disabled>Select a workspace</option>
            {peers.map(p => <option key={p.id} value={p.id}>{p.name} · {p.machine_name} · {p.file_count} files</option>)}
          </select></label>
          <p className="text-sm">This replaces the files stored in {workspace?.name} with the source snapshot. Files missing from the source will be removed from this workspace.</p>
        </>}
        {action === 'push' && <>
          <label>File path<input autoFocus className="ui-input" name="path" required placeholder="src/main.ts" /></label>
          <label>Snapshot message<input className="ui-input" name="message" /></label>
          <label>File content<textarea className="ui-textarea font-mono" name="source" rows={9} required spellCheck={false} /></label>
          <p className="text-xs text-[var(--text-muted)]">Replaces the stored file at this path and indexes its symbols.</p>
        </>}
        {deleting && <p>This permanently removes {action === 'deleteProject' ? 'the project, all its workspaces' : 'the selected workspace'} and all associated snapshots from Brain.</p>}
        {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
        {action !== 'settings' && <footer className="flex justify-end gap-2">
          <button type="button" className="ui-btn-secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className={deleting ? 'ui-btn-danger' : 'ui-btn-primary'} disabled={busy}>
            {busy && <Loader2 size={15} className="animate-spin" />}
            {action === 'project' ? 'Create project' : action === 'workspace' ? 'Create workspace' : actionNames[action]}
          </button>
        </footer>}
      </form>
    </dialog>
  );
}
