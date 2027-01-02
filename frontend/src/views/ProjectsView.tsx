import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRightLeft, Files, FolderGit2, GitBranch, GitCompare, Laptop, Loader2,
  Network, Plus, RefreshCw, Settings2, FilePenLine, UploadCloud, Workflow,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatRelativeTime } from '../lib/agents';
import type { ProjectDto, WorkspaceDto } from '../types/api';
import { Picker, ProjectActions, type Action } from '../components/projects/ProjectActions';
import { FileBrowser } from '../components/projects/FileBrowser';
import { FileUpload } from '../components/projects/FileUpload';
import { SnapshotChanges } from '../components/projects/SnapshotChanges';
import { useProjectResource } from '../components/projects/useProjectResource';
import { CodeIntelligence } from './CodeIntelligence';
import '../components/projects/projects.css';

export interface ProjectsViewProps {
  refreshSignal: number;
  initialSelection?: Selection & { graph?: { nodeId?: string } };
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
  onOpenWorkflows?: () => void;
}

interface Overview {
  projects: ProjectDto[];
  workspaces: WorkspaceDto[];
}

interface Selection { projectId: string; workspaceId: string }

const LAST_SELECTION = 'brain_project_selection';

function previousSelection(): Selection {
  try {
    const saved = JSON.parse(sessionStorage.getItem(LAST_SELECTION) ?? 'null');
    if (typeof saved?.projectId === 'string' && typeof saved.workspaceId === 'string') return saved;
  } catch { /* Browser storage may be unavailable. */ }
  return { projectId: '', workspaceId: '' };
}

export function ProjectsView({ refreshSignal, initialSelection, onNotify, onDataMutated, onOpenWorkflows }: ProjectsViewProps) {
  const [overview, setOverview] = useState<Overview>();
  const [selection, setSelection] = useState(() => initialSelection ?? previousSelection());
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [uploadId, setUploadId] = useState<string>();
  const [dialog, setDialog] = useState<{ action: Action; selection: Selection }>();

  // A refresh can remove a workspace. Never retarget an open sync or delete confirmation.
  const action = dialog && (dialog.action === 'project' ||
    (dialog.selection.projectId === selection.projectId && dialog.selection.workspaceId === selection.workspaceId))
    ? dialog.action : undefined;
  function setAction(next?: Action) {
    setDialog(next ? { action: next, selection } : undefined);
  }

  useEffect(() => {
    try { sessionStorage.setItem(LAST_SELECTION, JSON.stringify(selection)); }
    catch { /* Navigation still works without storage. */ }
  }, [selection]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([api.listProjects(), api.listWorkspaces()]).then(([projects, workspaces]) => {
      if (!active) return;
      setOverview({ projects, workspaces });
      setSelection(prev => {
        const projectId = projects.find(p => p.id === prev.projectId)?.id ?? projects[0]?.id ?? '';
        const scoped = workspaces.filter(w => w.project_id === projectId);
        const workspaceId = scoped.find(w => w.id === prev.workspaceId)?.id ?? scoped[0]?.id ?? '';
        return { projectId, workspaceId };
      });
      setError('');
    }).catch(err => {
      if (active) setError(err instanceof Error ? err.message : 'Could not load projects.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [refreshSignal, refresh]);

  const projects = overview?.projects ?? [];
  const project = projects.find(p => p.id === selection.projectId);
  const scoped = overview?.workspaces.filter(w => w.project_id === project?.id) ?? [];
  const workspace = scoped.find(w => w.id === selection.workspaceId);
  const peers = scoped.filter(w => w.id !== workspace?.id);

  function select(projectId: string, workspaceId?: string) {
    setSelection({
      projectId,
      workspaceId: workspaceId ?? overview?.workspaces.find(w => w.project_id === projectId)?.id ?? '',
    });
  }

  return (
    <div className="projects-view overflow-auto h-full flex flex-col ui-canvas" data-testid="projects-view">
      <header className="page-heading">
        <div>
          <h1>Projects</h1>
          {overview && <p className="text-[var(--text-muted)] text-[13px] mt-1">
            {projects.length} {projects.length === 1 ? 'project' : 'projects'} · {overview.workspaces.length} {overview.workspaces.length === 1 ? 'workspace' : 'workspaces'}
          </p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" title="Refresh projects" aria-label="Refresh projects"
            className="ui-btn-secondary !px-2.5" onClick={() => setRefresh(v => v + 1)}>
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
          {onOpenWorkflows && <button className="ui-btn-secondary" onClick={onOpenWorkflows}><Workflow size={15} /> Workflows</button>}
          <button data-testid="new-project-btn" className="ui-btn-primary" onClick={() => setAction('project')}>
            <Plus size={16} /> New project
          </button>
        </div>
      </header>
      <div className="page-body project-body">
        {error && <div role="alert" className="text-[var(--danger)]">{error}</div>}
        {!overview && loading && <div className="project-empty"><Loader2 size={20} className="animate-spin" />Loading projects…</div>}
        {overview && !project && <div className="project-empty ui-card">
          <FolderGit2 size={28} />
          <h2>Create your first project</h2>
          <p>Group workspaces from different machines to browse files and compare snapshots.</p>
          <button className="ui-btn-primary" onClick={() => setAction('project')}><Plus size={15} /> New project</button>
        </div>}
        {project && <>
          <div className="project-toolbar">
            <Picker noun="project" icon={FolderGit2} current={project.id}
              items={projects.map(p => ({ id: p.id, label: p.name, detail: `${p.slug} · ${p.workspace_count ?? 0} workspaces` }))}
              onSelect={id => select(id)} onCreate={() => setAction('project')} />
            {workspace && <>
              <Picker noun="workspace" icon={Laptop} current={workspace.id}
                items={scoped.map(w => ({ id: w.id, label: `${w.name} · ${w.machine_name}`, detail: `${w.branch} · ${w.file_count ?? 0} files` }))}
                onSelect={id => select(project.id, id)} onCreate={() => setAction('workspace')} />
              <span className="project-branch" title={`${workspace.branch} ${workspace.base_commit}`}>
                <GitBranch size={14} /><span className="truncate">{workspace.branch}</span>
              </span>
            </>}
            <div className="project-tools">
              <button className="ui-btn-ghost" title="Project settings" aria-label="Project settings"
                onClick={() => setAction('settings')}><Settings2 size={16} /></button>
              {workspace && <>
                {peers.length > 0 && <button className="ui-btn-secondary" onClick={() => setAction('sync')}>
                  <ArrowRightLeft size={15} /> Sync
                </button>}
                <button className="ui-btn-secondary" title="Paste text and push a file" onClick={() => setAction('push')}>
                  <FilePenLine size={16} /> Push file
                </button>
                <button className="ui-btn-secondary" data-testid="workspace-upload" onClick={() => setUploadId(workspace.id)}>
                  <UploadCloud size={16} /> Upload file
                </button>
              </>}
            </div>
          </div>
          {workspace
            ? <Explorer key={workspace.id} workspace={workspace}
                initialGraph={initialSelection?.workspaceId === workspace.id ? initialSelection.graph : undefined}
                refresh={refresh} onPush={() => setAction('push')} onChanged={onDataMutated}
                uploadOpen={uploadId === workspace.id} onCloseUpload={() => setUploadId(undefined)}
                onUploaded={path => {
                  setUploadId(undefined);
                  onNotify('success', `Uploaded ${path} to ${workspace.name}.`);
                  onDataMutated();
                }} />
            : <div className="project-empty ui-card">
                <Laptop size={26} /><h2>Add a workspace to {project.name}</h2>
                <p>Each workspace keeps a machine’s files, symbols and snapshot history together.</p>
                <button className="ui-btn-primary" onClick={() => setAction('workspace')}><Plus size={15} /> New workspace</button>
              </div>}
        </>}
        {action && <ProjectActions key={action} action={action} project={project} workspace={workspace} peers={peers}
          onClose={() => setAction(undefined)} onAction={setAction}
          onSaved={(message, projectId, workspaceId) => {
            setAction(undefined);
            if (projectId) select(projectId, workspaceId);
            onNotify('success', message);
            onDataMutated();
          }} />}
      </div>
    </div>
  );
}

type Tab = 'files' | 'changes' | 'graph';

function Explorer({ workspace, refresh, onPush, initialGraph, onChanged, uploadOpen, onCloseUpload, onUploaded }: {
  workspace: WorkspaceDto;
  uploadOpen: boolean;
  onCloseUpload: () => void;
  onUploaded: (path: string) => void;
  refresh: number;
  onPush: () => void;
  onChanged: () => void;
  initialGraph?: { nodeId?: string };
}) {
  const [tab, setTab] = useState<Tab>(initialGraph ? 'graph' : 'files');
  const [focusId, setFocusId] = useState(initialGraph?.nodeId);
  const [folder, setFolder] = useState<string>();
  const [location, setLocation] = useState<{ path: string; line?: number }>({ path: '' });
  const [focusPath, setFocusPath] = useState('');
  const [diffPath, setDiffPath] = useState('');
  const [impact, setImpact] = useState<{ baseId?: string }>();
  const version = `${workspace.id}:${workspace.last_snapshot_id ?? ''}:${refresh}`;
  const files = useProjectResource(version, () => api.listWorkspaceFiles(workspace.id));
  const history = useProjectResource(version, () => api.snapshotHistory(workspace.id));
  const latest = history.data?.snapshots[0];
  const changes = useProjectResource(latest ? `${version}:${latest.id}` : '',
    () => api.snapshotChanges(workspace.id, latest!.id));
  const latestChanges = useMemo(() => new Map(changes.data?.changes.map(c => [c.path, c.kind])), [changes.data]);
  const selectedFile = files.data?.find(f => f.file_path === location.path)
    ?? files.data?.find(f => /^readme(?:\.\w+)?$/i.test(f.file_path)) ?? files.data?.[0];

  function openFile(path: string, line?: number) {
    setLocation({ path, line });
    setFolder(path.split('/').slice(0, -1).join('/'));
    setTab('files');
  }

  const tabs = [
    { id: 'files', label: 'Files', icon: Files, count: files.data?.length },
    { id: 'changes', label: 'Changes', icon: GitCompare, count: changes.data?.changes.length },
    { id: 'graph', label: 'Code graph', icon: Network },
  ] as const;

  return (
    <>
      {uploadOpen && <FileUpload workspace={workspace} files={files.data} loadError={files.error}
        folder={folder ?? selectedFile?.file_path.split('/').slice(0, -1).join('/') ?? ''}
        onClose={onCloseUpload} onRefresh={onChanged}
        onUploaded={path => { openFile(path); onUploaded(path); }} />}
      <div className="project-tabs">
        {tabs.map(t => (
          <button key={t.id} aria-pressed={tab === t.id} data-testid={`projects-tab-${t.id}`}
            onClick={() => {
              if (t.id === 'graph') { setFocusPath(''); setFocusId(undefined); setImpact(undefined); }
              if (t.id === 'changes') setDiffPath('');
              setTab(t.id);
            }}>
            <t.icon size={16} />{t.label}
            {'count' in t && t.count !== undefined && <span>{t.count.toLocaleString()}</span>}
          </button>
        ))}
        {latest && <p title={latest.message} className="project-latest">
          <span className="truncate">{latest.message || 'Latest snapshot'}</span>
          <time dateTime={latest.created_at}>{formatRelativeTime(latest.created_at)}</time>
        </p>}
      </div>
      {tab === 'graph' ? (
        <CodeIntelligence workspaceId={workspace.id} path={focusPath} nodeId={focusId}
          snapshotId={workspace.last_snapshot_id ?? undefined} onOpenFile={openFile} onChanged={onChanged}
          initialMode={impact && 'changes'} initialBaseId={impact?.baseId} />
      ) : tab === 'changes' ? (
        history.error ? <div className="project-empty" role="alert">{history.error}</div>
        : !history.data ? <div className="project-empty">Loading history…</div>
        : !latest ? <div className="project-empty ui-card">No snapshots yet.</div>
        : <SnapshotChanges key={latest.id} workspaceId={workspace.id} history={history.data} latest={changes}
            initialPath={diffPath} files={files.data ?? []} onOpenFile={openFile}
            onImpact={baseId => { setFocusPath(''); setFocusId(undefined); setImpact({ baseId }); setTab('graph'); }} />
      ) : files.error ? <div className="project-empty" role="alert">{files.error}</div>
        : !files.data ? <div className="project-empty">Loading files…</div>
        : !selectedFile ? (
          <div className="project-empty ui-card">
            <Files size={26} /><h2>No files in this workspace</h2>
            <p>Use Upload file above to add a file from this device or paste the contents of a text file.</p>
            <button className="ui-btn-secondary" onClick={onPush}><FilePenLine size={16} /> Push file</button>
          </div>
        ) : <FileBrowser files={files.data} file={selectedFile} changes={latestChanges} onFolder={setFolder}
            line={location.path === selectedFile.file_path ? location.line : undefined} onOpen={openFile}
            onChanges={() => { setDiffPath(selectedFile.file_path); setTab('changes'); }}
            onGraph={id => { setImpact(undefined); setFocusId(id); setFocusPath(id ? '' : selectedFile.file_path); setTab('graph'); }} />}
    </>
  );
}

export default ProjectsView;
