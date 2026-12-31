import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ArrowRight,
  ArrowRightLeft,
  ChevronRight,
  Code2,
  Database,
  FileCode2,
  Folder,
  FolderGit2,
  GitBranch,
  History,
  Laptop,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  UploadCloud,
  Workflow,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatRelativeTime } from '../lib/agents';
import type {
  CodeFileResponse,
  CodeSearchResponse,
  ProjectDto,
  WorkspaceDto,
  WorkspaceFileDto,
  WorkspaceSnapshotDto,
} from '../types/api';

export interface ProjectsViewProps {
  refreshSignal: number;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
  onOpenWorkflows?: () => void;
}

type ProjectsTab = 'workspaces' | 'code';

const MACHINE_PRESETS = ['spark-54b2', 'spark-7df1', 'MOAB'] as const;

export function ProjectsView({
  refreshSignal,
  onNotify,
  onDataMutated,
  onOpenWorkflows,
}: ProjectsViewProps) {
  const [activeTab, setActiveTab] = useState<ProjectsTab>('workspaces');
  const [loading, setLoading] = useState(true);

  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('');

  const [snapshots, setSnapshots] = useState<WorkspaceSnapshotDto[]>([]);
  const [files, setFiles] = useState<WorkspaceFileDto[]>([]);
  const [fileFilter, setFileFilter] = useState<string>('');
  const [selectedFile, setSelectedFile] = useState<CodeFileResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);

  // Code Symbol & File Search
  const [codeQuery, setCodeQuery] = useState('');
  const [codeLang, setCodeLang] = useState('');
  const [codeSearchRes, setCodeSearchRes] = useState<CodeSearchResponse | null>(null);
  const [searchingCode, setSearchingCode] = useState(false);

  // Create Project form
  const [showNewProject, setShowNewProject] = useState(false);
  const [projName, setProjName] = useState('');
  const [projSlug, setProjSlug] = useState('');
  const [projRepo, setProjRepo] = useState('');
  const [projBranch, setProjBranch] = useState('main');
  const [projDesc, setProjDesc] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);

  // Create Workspace form
  const [showNewWorkspace, setShowNewWorkspace] = useState(false);
  const [wsName, setWsName] = useState('');
  const [wsMachine, setWsMachine] = useState<string>('spark-54b2');
  const [wsPath, setWsPath] = useState('');
  const [wsBranch, setWsBranch] = useState('main');
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);

  // Cross-workspace sync & Quick Push drawer
  const [syncSourceId, setSyncSourceId] = useState('');
  const [syncingWs, setSyncingWs] = useState(false);
  const [showPushForm, setShowPushForm] = useState(false);
  const [pushPath, setPushPath] = useState('');
  const [pushContent, setPushContent] = useState('');
  const [pushMsg, setPushMsg] = useState('');
  const [pushingFile, setPushingFile] = useState(false);

  const selectProject = useCallback(
    (projectId: string) => {
      setSelectedProjectId(projectId);
      if (!projectId) {
        setSelectedWorkspaceId((prev) =>
          prev && workspaces.some((w) => w.id === prev) ? prev : workspaces[0]?.id || '',
        );
        return;
      }
      const firstWs = workspaces.find((w) => w.project_id === projectId);
      setSelectedWorkspaceId(firstWs ? firstWs.id : '');
    },
    [workspaces],
  );

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const results = await Promise.allSettled([
        api.listProjects(),
        api.listWorkspaces(),
      ]);

      const projList = results[0].status === 'fulfilled' ? results[0].value : [];
      const wsList = results[1].status === 'fulfilled' ? results[1].value : [];

      const firstRejected = results.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (firstRejected) {
        onNotify(
          'error',
          firstRejected.reason instanceof Error
            ? firstRejected.reason.message
            : 'Failed to load projects & workspaces',
        );
      }

      setProjects(projList);
      setWorkspaces(wsList);

      const resolvedProjectId =
        selectedProjectId && projList.some((p) => p.id === selectedProjectId)
          ? selectedProjectId
          : projList[0]?.id || '';
      setSelectedProjectId(resolvedProjectId);

      setSelectedWorkspaceId((prev) => {
        if (
          prev &&
          wsList.some(
            (w) =>
              w.id === prev && (!resolvedProjectId || w.project_id === resolvedProjectId),
          )
        ) {
          return prev;
        }
        const scopedWs = resolvedProjectId
          ? wsList.find((w) => w.project_id === resolvedProjectId)
          : wsList[0];
        return scopedWs?.id || '';
      });
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Failed to load workspaces',
      );
    } finally {
      setLoading(false);
    }
  }, [onNotify, selectedProjectId]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview, refreshSignal]);

  const loadWorkspaceDetails = useCallback(async (wsId: string) => {
    if (!wsId) {
      setSnapshots([]);
      setFiles([]);
      return;
    }
    try {
      const [snaps, fileList] = await Promise.all([
        api.listWorkspaceSnapshots(wsId).catch(() => [] as WorkspaceSnapshotDto[]),
        api.listWorkspaceFiles(wsId).catch(() => [] as WorkspaceFileDto[]),
      ]);
      setSnapshots(snaps);
      setFiles(fileList.filter((f) => !f.is_deleted));
    } catch {
      setSnapshots([]);
      setFiles([]);
    }
  }, []);

  useEffect(() => {
    void loadWorkspaceDetails(selectedWorkspaceId);
    setSelectedFile(null);
  }, [selectedWorkspaceId, loadWorkspaceDetails]);

  const projectWorkspaces = useMemo(
    () =>
      selectedProjectId
        ? workspaces.filter((w) => w.project_id === selectedProjectId)
        : workspaces,
    [workspaces, selectedProjectId],
  );

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) || null,
    [projects, selectedProjectId],
  );

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) || null,
    [workspaces, selectedWorkspaceId],
  );

  const otherProjectWorkspaces = useMemo(
    () =>
      workspaces.filter(
        (w) =>
          w.id !== selectedWorkspaceId &&
          (!selectedWorkspace || w.project_id === selectedWorkspace.project_id),
      ),
    [workspaces, selectedWorkspaceId, selectedWorkspace],
  );

  // Group uncommitted files cleanly by top-level directory for an intuitive File Tree view
  const groupedFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    const filtered = q
      ? files.filter(
          (f) =>
            f.file_path.toLowerCase().includes(q) ||
            (f.language || '').toLowerCase().includes(q),
        )
      : files;

    const groups = new Map<string, WorkspaceFileDto[]>();
    for (const file of filtered) {
      const slashIdx = file.file_path.lastIndexOf('/');
      const folder = slashIdx > 0 ? file.file_path.slice(0, slashIdx) : '/';
      const list = groups.get(folder) ?? [];
      list.push(file);
      groups.set(folder, list);
    }

    return Array.from(groups.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([folder, items]) => ({
        folder,
        items: items.sort((x, y) => x.file_path.localeCompare(y.file_path)),
      }));
  }, [files, fileFilter]);

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault();
    if (!projName.trim()) return;
    setCreatingProject(true);
    try {
      const created = await api.createProject({
        name: projName.trim(),
        slug: projSlug.trim() || undefined,
        repo_url: projRepo.trim() || undefined,
        default_branch: projBranch.trim() || 'main',
        description: projDesc.trim() || undefined,
      });
      setProjName('');
      setProjSlug('');
      setProjRepo('');
      setProjDesc('');
      setShowNewProject(false);
      setSelectedProjectId(created.id);
      onNotify('success', `Created project "${created.name}".`);
      onDataMutated();
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create project');
    } finally {
      setCreatingProject(false);
    }
  };

  const handleDeleteProject = async (id: string, name: string) => {
    try {
      await api.deleteProject(id);
      onNotify('info', `Deleted project "${name}".`);
      onDataMutated();
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete project');
    }
  };

  const handleCreateWorkspace = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId || !wsName.trim() || !wsMachine.trim()) return;
    setCreatingWorkspace(true);
    try {
      const created = await api.createWorkspace(selectedProjectId, {
        name: wsName.trim(),
        machine_name: wsMachine.trim(),
        local_path: wsPath.trim() || undefined,
        branch: wsBranch.trim() || 'main',
      });
      setWsName('');
      setWsPath('');
      setShowNewWorkspace(false);
      setSelectedWorkspaceId(created.id);
      onNotify('success', `Workspace "${created.name}" (${created.machine_name}) ready.`);
      onDataMutated();
      await loadOverview();
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Failed to create workspace',
      );
    } finally {
      setCreatingWorkspace(false);
    }
  };

  const handleDeleteWorkspace = async (id: string, name: string) => {
    try {
      await api.deleteWorkspace(id);
      onNotify('info', `Deleted workspace "${name}".`);
      onDataMutated();
      await loadOverview();
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Failed to delete workspace',
      );
    }
  };

  const handleSyncWorkspace = async () => {
    if (!selectedWorkspaceId || !syncSourceId) return;
    setSyncingWs(true);
    try {
      const res = await api.syncWorkspaceFrom(selectedWorkspaceId, syncSourceId);
      onNotify(
        'success',
        `Synced ${res.files_synced} files and ${res.symbols_indexed} AST symbols across machines.`,
      );
      onDataMutated();
      await loadWorkspaceDetails(selectedWorkspaceId);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to sync workspace');
    } finally {
      setSyncingWs(false);
    }
  };

  const handlePushFile = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedWorkspaceId || !pushPath.trim()) return;
    setPushingFile(true);
    try {
      const res = await api.pushWorkspace(selectedWorkspaceId, {
        machine_name: selectedWorkspace?.machine_name || 'web-ui',
        branch: selectedWorkspace?.branch || 'main',
        message: pushMsg.trim() || 'Web Studio uncommitted file snapshot',
        incremental: true,
        files: [
          {
            path: pushPath.trim(),
            content: pushContent,
            encoding: 'utf8',
            change_kind: 'modified',
          },
        ],
      });
      onNotify(
        'success',
        `Pushed ${res.files_synced} file(s) and indexed ${res.symbols_indexed} symbols into Brain Code Graph.`,
      );
      setPushPath('');
      setPushContent('');
      setPushMsg('');
      setShowPushForm(false);
      onDataMutated();
      await loadWorkspaceDetails(selectedWorkspaceId);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to push file');
    } finally {
      setPushingFile(false);
    }
  };

  const handleOpenCodeFile = async (workspaceId: string, path: string) => {
    setFileLoading(true);
    setActiveTab('code');
    try {
      const res = await api.getCodeFile(workspaceId, path);
      setSelectedFile(res);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Failed to load code file from graph',
      );
    } finally {
      setFileLoading(false);
    }
  };

  const handleSearchCode = async (e: FormEvent) => {
    e.preventDefault();
    setSearchingCode(true);
    try {
      const res = await api.searchCode({
        q: codeQuery.trim() || undefined,
        project_id: selectedProjectId || undefined,
        workspace_id: selectedWorkspaceId || undefined,
        language: codeLang.trim() || undefined,
        limit: 50,
      });
      setCodeSearchRes(res);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Code search failed');
    } finally {
      setSearchingCode(false);
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden ui-canvas" data-testid="projects-view">
      {/* Header */}
      <header className="shrink-0 ui-surface border-b border-[var(--border-subtle)] px-4 lg:px-6 py-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 pl-10 lg:pl-0">
          <div>
            <h1 className="text-base font-semibold text-[var(--text-primary)] tracking-tight">
              Projects, Machine Workspaces & Code Graph
            </h1>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              Multi-machine uncommitted code sync (spark-54b2, spark-7df1, MOAB), file snapshots, and zero-disk AST symbol browser.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by project"
              value={selectedProjectId}
              onChange={(e) => selectProject(e.target.value)}
              className="ui-select !w-auto !py-1.5 !px-2.5 !text-xs"
            >
              <option value="">All Projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.slug})
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by workspace"
              value={selectedWorkspaceId}
              onChange={(e) => setSelectedWorkspaceId(e.target.value)}
              className="ui-select !w-auto !py-1.5 !px-2.5 !text-xs"
            >
              <option value="">Select Workspace...</option>
              {projectWorkspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} @ {w.machine_name}
                </option>
              ))}
            </select>

            {onOpenWorkflows && (
              <button
                type="button"
                onClick={onOpenWorkflows}
                className="ui-btn-primary !py-1.5 !px-3 !text-xs"
              >
                <Workflow className="h-3.5 w-3.5" />
                <span>Automate with Workflow</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}

            <button
              type="button"
              onClick={() => void loadOverview()}
              className="ui-btn-secondary !p-1.5"
              title="Refresh projects & workspaces"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Clean 2-Tab Navigation */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)]"
            role="tablist"
          >
            {(
              [
                {
                  id: 'workspaces' as const,
                  label: 'Projects & Machine Workspaces',
                  icon: FolderGit2,
                  count: workspaces.length,
                },
                {
                  id: 'code' as const,
                  label: 'Code Browser & AST Symbols',
                  icon: Code2,
                  count: files.length,
                },
              ]
            ).map((t) => {
              const Icon = t.icon;
              const active = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`projects-tab-${t.id}`}
                  onClick={() => setActiveTab(t.id)}
                  className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
                    active
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent'
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${active ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'}`}
                  />
                  <span>{t.label}</span>
                  <span className="px-1.5 py-0.2 rounded-full text-[11px] bg-[var(--bg-subtle)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                    {t.count}
                  </span>
                </button>
              );
            })}
          </div>

          {selectedProject && (
            <div className="hidden md:flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <span className="ui-badge">
                Branch: {selectedProject.default_branch || 'main'}
              </span>
              {selectedProject.repo_url && (
                <span className="font-mono truncate max-w-64">
                  {selectedProject.repo_url}
                </span>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="max-w-[1440px] mx-auto space-y-6">
          {/* =================================================================
              TAB 1: PROJECTS, MACHINE WORKSPACES & UNCOMMITTED FILE TREE
              ================================================================= */}
          {activeTab === 'workspaces' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Left Column: Projects + Machine Workspaces */}
              <div className="lg:col-span-5 space-y-5">
                {/* Projects Card */}
                <section className="ui-card p-4 space-y-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                        Projects ({projects.length})
                      </h2>
                      <p className="text-xs text-[var(--text-muted)]">
                        Shared codebases across your machines
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="new-project-btn"
                      onClick={() => setShowNewProject((v) => !v)}
                      className="ui-btn-secondary !py-1.5 !px-2.5 !text-xs"
                    >
                      <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>New Project</span>
                    </button>
                  </div>

                  {showNewProject && (
                    <form
                      onSubmit={handleCreateProject}
                      className="ui-subtle p-3.5 space-y-2.5"
                    >
                      <input
                        type="text"
                        required
                        value={projName}
                        onChange={(e) => setProjName(e.target.value)}
                        placeholder="Project name (e.g. Neural Brain)"
                        className="ui-input !text-xs"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={projSlug}
                          onChange={(e) => setProjSlug(e.target.value)}
                          placeholder="Slug (optional)"
                          className="ui-input !text-xs"
                        />
                        <input
                          type="text"
                          value={projBranch}
                          onChange={(e) => setProjBranch(e.target.value)}
                          placeholder="Default branch (main)"
                          className="ui-input !text-xs"
                        />
                      </div>
                      <input
                        type="text"
                        value={projRepo}
                        onChange={(e) => setProjRepo(e.target.value)}
                        placeholder="Repository URL (optional)"
                        className="ui-input !text-xs"
                      />
                      <input
                        type="text"
                        value={projDesc}
                        onChange={(e) => setProjDesc(e.target.value)}
                        placeholder="Short description (optional)"
                        className="ui-input !text-xs"
                      />
                      <div className="flex justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setShowNewProject(false)}
                          className="ui-btn-ghost !py-1 !px-2.5 !text-xs"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={creatingProject}
                          className="ui-btn-primary !py-1.5 !px-3 !text-xs"
                        >
                          {creatingProject && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          )}
                          <span>Create Project</span>
                        </button>
                      </div>
                    </form>
                  )}

                  {projects.length === 0 ? (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-5 text-center text-xs text-[var(--text-muted)]">
                      No projects yet. Create one to sync uncommitted code across machines.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {projects.map((p) => {
                        const active = p.id === selectedProjectId;
                        return (
                          <div
                            key={p.id}
                            onClick={() => selectProject(p.id)}
                            className={`flex items-center justify-between gap-2 rounded-xl border p-3 cursor-pointer transition-all ${
                              active
                                ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
                                {p.name}
                              </div>
                              <div className="text-[11px] text-[var(--text-muted)] font-mono truncate mt-0.5">
                                {p.slug} · {p.workspace_count ?? 0} machines ·{' '}
                                {p.file_count ?? 0} files · {p.symbol_count ?? 0} symbols
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteProject(p.id, p.name);
                              }}
                              className="ui-btn-ghost !p-1.5 hover:!text-[var(--danger)]"
                              title="Delete project"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Machine Workspaces Card */}
                <section className="ui-card p-4 space-y-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                        Machine Workspaces ({projectWorkspaces.length})
                      </h2>
                      <p className="text-xs text-[var(--text-muted)]">
                        Local checkouts across spark-54b2, spark-7df1 & MOAB
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={!selectedProjectId}
                      onClick={() => setShowNewWorkspace((v) => !v)}
                      className="ui-btn-secondary !py-1.5 !px-2.5 !text-xs"
                    >
                      <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>Add Workspace</span>
                    </button>
                  </div>

                  {showNewWorkspace && selectedProjectId && (
                    <form
                      onSubmit={handleCreateWorkspace}
                      className="ui-subtle p-3.5 space-y-2.5"
                    >
                      <div className="space-y-1.5">
                        <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                          Quick Machine Preset
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {MACHINE_PRESETS.map((machine) => (
                            <button
                              key={machine}
                              type="button"
                              onClick={() => {
                                setWsMachine(machine);
                                if (!wsName.trim()) {
                                  setWsName(`${machine}-dev`);
                                }
                              }}
                              className={`px-2.5 py-1 rounded-lg border text-xs font-mono cursor-pointer ${
                                wsMachine === machine
                                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                              }`}
                            >
                              {machine}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          type="text"
                          required
                          value={wsName}
                          onChange={(e) => setWsName(e.target.value)}
                          placeholder="Workspace name (e.g. main-dev)"
                          className="ui-input !text-xs"
                        />
                        <input
                          type="text"
                          required
                          value={wsMachine}
                          onChange={(e) => setWsMachine(e.target.value)}
                          placeholder="Machine host"
                          className="ui-input font-mono !text-xs"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={wsBranch}
                          onChange={(e) => setWsBranch(e.target.value)}
                          placeholder="Branch (main)"
                          className="ui-input !text-xs"
                        />
                        <input
                          type="text"
                          value={wsPath}
                          onChange={(e) => setWsPath(e.target.value)}
                          placeholder="Local path (optional)"
                          className="ui-input font-mono !text-xs"
                        />
                      </div>

                      <div className="flex justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setShowNewWorkspace(false)}
                          className="ui-btn-ghost !py-1 !px-2.5 !text-xs"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={creatingWorkspace}
                          className="ui-btn-primary !py-1.5 !px-3 !text-xs"
                        >
                          {creatingWorkspace && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          )}
                          <span>Add Workspace</span>
                        </button>
                      </div>
                    </form>
                  )}

                  {projectWorkspaces.length === 0 ? (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-5 text-center text-xs text-[var(--text-muted)]">
                      {selectedProjectId
                        ? 'No machine workspaces registered under this project yet.'
                        : 'Select or create a project first to add machine workspaces.'}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {projectWorkspaces.map((w) => {
                        const active = w.id === selectedWorkspaceId;
                        return (
                          <div
                            key={w.id}
                            onClick={() => setSelectedWorkspaceId(w.id)}
                            className={`flex items-center justify-between gap-2 rounded-xl border p-3 cursor-pointer transition-all ${
                              active
                                ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                            }`}
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Laptop className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
                                <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                                  {w.name}
                                </span>
                                <span className="ui-badge !text-[10px] font-mono !py-0 !px-2">
                                  {w.machine_name}
                                </span>
                              </div>
                              <div className="text-[11px] text-[var(--text-muted)] flex flex-wrap items-center gap-2.5">
                                <span className="inline-flex items-center gap-1">
                                  <GitBranch className="h-3 w-3" />
                                  {w.branch || 'main'}
                                </span>
                                <span>{w.file_count ?? 0} files</span>
                                <span>{w.symbol_count ?? 0} symbols</span>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteWorkspace(w.id, w.name);
                              }}
                              className="ui-btn-ghost !p-1.5 hover:!text-[var(--danger)]"
                              title="Delete workspace"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>

              {/* Right Column: Selected Workspace Operations, Uncommitted File Tree & Snapshots */}
              <div className="lg:col-span-7 space-y-5">
                {!selectedWorkspace ? (
                  <div className="ui-card p-12 text-center space-y-2">
                    <Laptop className="h-8 w-8 text-[var(--text-muted)] mx-auto" />
                    <p className="text-sm font-semibold text-[var(--text-primary)]">
                      Select a Machine Workspace
                    </p>
                    <p className="text-xs text-[var(--text-muted)] max-w-md mx-auto">
                      Choose a workspace on the left to inspect its uncommitted file tree, sync across machines, or browse indexed AST symbols.
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Workspace Summary & Cross-Machine Sync Bar */}
                    <section className="ui-card p-4 space-y-4">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                              {selectedWorkspace.name}
                            </h2>
                            <span className="ui-badge font-mono !text-[11px]">
                              @{selectedWorkspace.machine_name}
                            </span>
                            <span className="ui-badge !text-[11px]">
                              <GitBranch className="h-3 w-3" />
                              <span>{selectedWorkspace.branch || 'main'}</span>
                            </span>
                          </div>
                          {selectedWorkspace.local_path && (
                            <p className="text-xs font-mono text-[var(--text-muted)]">
                              {selectedWorkspace.local_path}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setShowPushForm((v) => !v)}
                            className="ui-btn-secondary !py-1.5 !px-3 !text-xs"
                          >
                            <UploadCloud className="h-3.5 w-3.5 text-[var(--accent)]" />
                            <span>Push File Snapshot</span>
                          </button>

                          {onOpenWorkflows && (
                            <button
                              type="button"
                              onClick={onOpenWorkflows}
                              className="ui-btn-secondary !py-1.5 !px-3 !text-xs"
                            >
                              <Workflow className="h-3.5 w-3.5 text-[var(--accent)]" />
                              <span>Automate →</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Cross-Machine Sync Controls */}
                      {otherProjectWorkspaces.length > 0 && (
                        <div className="ui-subtle p-3 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs text-[var(--text-secondary)] font-medium">
                            Pull uncommitted snapshot from another machine:
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <select
                              value={syncSourceId}
                              onChange={(e) => setSyncSourceId(e.target.value)}
                              className="ui-select !w-auto !py-1.5 !px-2.5 !text-xs"
                            >
                              <option value="">Choose source machine...</option>
                              {otherProjectWorkspaces.map((ow) => (
                                <option key={ow.id} value={ow.id}>
                                  {ow.name} ({ow.machine_name})
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              disabled={!syncSourceId || syncingWs}
                              onClick={() => void handleSyncWorkspace()}
                              className="ui-btn-primary !py-1.5 !px-3 !text-xs"
                            >
                              {syncingWs ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <ArrowRightLeft className="h-3.5 w-3.5" />
                              )}
                              <span>Sync Uncommitted</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Collapsible Push File Snapshot Form */}
                      {showPushForm && (
                        <form
                          onSubmit={handlePushFile}
                          className="ui-subtle p-3.5 space-y-2.5"
                        >
                          <div className="text-xs font-semibold text-[var(--text-primary)]">
                            Push Uncommitted File to Brain Code Graph
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input
                              type="text"
                              required
                              value={pushPath}
                              onChange={(e) => setPushPath(e.target.value)}
                              placeholder="File path (e.g. src/auth.ts)"
                              className="ui-input font-mono !text-xs"
                            />
                            <input
                              type="text"
                              value={pushMsg}
                              onChange={(e) => setPushMsg(e.target.value)}
                              placeholder="Snapshot note (optional)"
                              className="ui-input !text-xs"
                            />
                          </div>
                          <textarea
                            rows={4}
                            value={pushContent}
                            onChange={(e) => setPushContent(e.target.value)}
                            placeholder="Paste file source code to index its AST symbols..."
                            className="ui-textarea font-mono !text-xs"
                          />
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setShowPushForm(false)}
                              className="ui-btn-ghost !py-1 !px-2.5 !text-xs"
                            >
                              Cancel
                            </button>
                            <button
                              type="submit"
                              disabled={pushingFile}
                              className="ui-btn-primary !py-1.5 !px-3 !text-xs"
                            >
                              {pushingFile && (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              )}
                              <span>Push & Index AST</span>
                            </button>
                          </div>
                        </form>
                      )}
                    </section>

                    {/* Uncommitted File Tree */}
                    <section className="ui-card p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                          Uncommitted File Tree ({files.length})
                        </h3>
                        {files.length > 0 && (
                          <div className="relative w-full sm:w-56">
                            <Search className="h-3.5 w-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
                            <input
                              type="text"
                              value={fileFilter}
                              onChange={(e) => setFileFilter(e.target.value)}
                              placeholder="Filter files..."
                              className="ui-input !pl-8 !py-1 !text-xs"
                            />
                          </div>
                        )}
                      </div>

                      {files.length === 0 ? (
                        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                          No uncommitted files pushed yet. Run <code className="font-mono">scripts/brain-sync.mjs push</code> or click <strong>Push File Snapshot</strong> above.
                        </div>
                      ) : groupedFiles.length === 0 ? (
                        <p className="text-xs text-[var(--text-muted)] py-4 text-center">
                          No files match "{fileFilter}".
                        </p>
                      ) : (
                        <div className="max-h-80 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] divide-y divide-[var(--border-subtle)]">
                          {groupedFiles.map((group) => (
                            <div key={group.folder} className="p-2 space-y-1">
                              <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-mono font-medium text-[var(--text-muted)]">
                                <Folder className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
                                <span className="truncate">{group.folder}</span>
                              </div>
                              {group.items.map((f) => {
                                const baseName = f.file_path.includes('/')
                                  ? f.file_path.slice(f.file_path.lastIndexOf('/') + 1)
                                  : f.file_path;
                                return (
                                  <button
                                    key={f.id}
                                    type="button"
                                    onClick={() =>
                                      void handleOpenCodeFile(f.workspace_id, f.file_path)
                                    }
                                    className="w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg text-left bg-[var(--bg-surface)] hover:border-[var(--border-strong)] border border-transparent transition-colors cursor-pointer"
                                  >
                                    <div className="flex items-center gap-2 min-w-0">
                                      <FileCode2 className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
                                      <span className="font-mono text-xs text-[var(--text-primary)] truncate">
                                        {baseName}
                                      </span>
                                    </div>
                                    <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] shrink-0">
                                      {f.language && (
                                        <span className="ui-badge !text-[10px] !py-0 !px-2">
                                          {f.language}
                                        </span>
                                      )}
                                      <span>{f.line_count}L</span>
                                      <ChevronRight className="h-3.5 w-3.5" />
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      )}
                    </section>

                    {/* Snapshots History */}
                    <section className="ui-card p-4 space-y-3">
                      <div className="flex items-center gap-2">
                        <History className="h-4 w-4 text-[var(--text-muted)]" />
                        <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                          Snapshot History ({snapshots.length})
                        </h3>
                      </div>

                      {snapshots.length === 0 ? (
                        <p className="text-xs text-[var(--text-muted)]">
                          No snapshots recorded for this workspace yet.
                        </p>
                      ) : (
                        <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                          {snapshots.map((s) => (
                            <div
                              key={s.id}
                              className="ui-subtle px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs"
                            >
                              <div className="min-w-0">
                                <div className="font-medium text-[var(--text-primary)] truncate">
                                  {s.message || 'Uncommitted workspace snapshot'}
                                </div>
                                <div className="text-[11px] text-[var(--text-muted)] font-mono mt-0.5">
                                  {s.machine_name} · {s.branch || 'main'} ·{' '}
                                  {s.changed_count} changed / {s.file_count} total files
                                </div>
                              </div>
                              <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                                {formatRelativeTime(s.created_at)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </>
                )}
              </div>
            </div>
          )}

          {/* =================================================================
              TAB 2: CODE BROWSER & AST SYMBOL SEARCH
              ================================================================= */}
          {activeTab === 'code' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Left: Code & AST Symbol Search */}
              <section className="lg:col-span-5 ui-card p-4 space-y-4">
                <div>
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Code Graph & AST Symbol Search
                  </h2>
                  <p className="text-xs text-[var(--text-muted)] mt-0.5">
                    Query functions, structs, components, and files indexed in Postgres.
                  </p>
                </div>

                <form onSubmit={handleSearchCode} className="space-y-2.5">
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <Search className="h-3.5 w-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={codeQuery}
                        onChange={(e) => setCodeQuery(e.target.value)}
                        placeholder="Search symbol or file path..."
                        className="ui-input !pl-8 !text-xs"
                      />
                    </div>
                    <input
                      type="text"
                      value={codeLang}
                      onChange={(e) => setCodeLang(e.target.value)}
                      placeholder="Lang"
                      aria-label="Filter by language"
                      className="ui-input !w-24 !text-xs"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={searchingCode}
                    className="ui-btn-primary w-full"
                  >
                    {searchingCode ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                    <span>Search Code Graph</span>
                  </button>
                </form>

                {codeSearchRes ? (
                  <div className="space-y-4">
                    <div>
                      <span className="ui-section-title block mb-2">
                        Matching Symbols ({codeSearchRes.symbols.length})
                      </span>
                      {codeSearchRes.symbols.length === 0 ? (
                        <p className="text-xs text-[var(--text-muted)]">
                          No matching AST symbols found.
                        </p>
                      ) : (
                        <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                          {codeSearchRes.symbols.map((sym) => (
                            <button
                              key={sym.id}
                              type="button"
                              onClick={() =>
                                void handleOpenCodeFile(sym.workspace_id, sym.file_path)
                              }
                              className="w-full text-left rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--accent)] px-3 py-2 transition-colors cursor-pointer"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono text-xs font-semibold text-[var(--accent)] truncate">
                                  {sym.qualified_name}
                                </span>
                                <span className="ui-badge !text-[10px] !py-0 !px-2">
                                  {sym.symbol_kind} · L{sym.start_line}
                                </span>
                              </div>
                              <div className="text-[11px] font-mono text-[var(--text-muted)] truncate mt-0.5">
                                {sym.file_path}
                              </div>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div>
                      <span className="ui-section-title block mb-2">
                        Matching Files ({codeSearchRes.files.length})
                      </span>
                      {codeSearchRes.files.length === 0 ? (
                        <p className="text-xs text-[var(--text-muted)]">
                          No matching files found.
                        </p>
                      ) : (
                        <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                          {codeSearchRes.files.map((f) => (
                            <button
                              key={f.id}
                              type="button"
                              onClick={() =>
                                void handleOpenCodeFile(f.workspace_id, f.file_path)
                              }
                              className="w-full text-left rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--accent)] px-3 py-2 transition-colors cursor-pointer flex items-center justify-between gap-2"
                            >
                              <span className="font-mono text-xs text-[var(--text-primary)] truncate">
                                {f.file_path}
                              </span>
                              <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                                {f.language} · {f.line_count}L
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  files.length > 0 && (
                    <div>
                      <span className="ui-section-title block mb-2">
                        Quick Open from Current Workspace ({files.length})
                      </span>
                      <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                        {files.slice(0, 25).map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() =>
                              void handleOpenCodeFile(f.workspace_id, f.file_path)
                            }
                            className="w-full text-left rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--accent)] px-3 py-2 transition-colors cursor-pointer flex items-center justify-between gap-2"
                          >
                            <span className="font-mono text-xs text-[var(--text-primary)] truncate">
                              {f.file_path}
                            </span>
                            <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                              {f.line_count}L
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )
                )}
              </section>

              {/* Right: Graph-Stored Code File & AST Symbol Viewer */}
              <section className="lg:col-span-7 ui-card p-5 space-y-4">
                {fileLoading ? (
                  <div className="flex items-center justify-center py-20 text-xs text-[var(--text-muted)] gap-2">
                    <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                    <span>Retrieving source & AST symbols from Brain Code Graph...</span>
                  </div>
                ) : selectedFile ? (
                  <>
                    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3.5">
                      <div>
                        <h3 className="text-sm font-mono font-semibold text-[var(--text-primary)]">
                          {selectedFile.file.file_path}
                        </h3>
                        <p className="text-xs text-[var(--text-muted)] mt-0.5">
                          {selectedFile.file.language || 'text'} ·{' '}
                          {selectedFile.file.line_count} lines ·{' '}
                          {selectedFile.symbols.length} AST symbols ·{' '}
                          {selectedFile.outgoing_dependencies.length} outgoing /{' '}
                          {selectedFile.incoming_dependencies.length} incoming graph edges
                        </p>
                      </div>
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-[var(--success-soft)] border border-[var(--success-border)] text-[var(--success)]">
                        <Database className="h-3 w-3" />
                        <span>Graph-Stored (0 Disk Reads)</span>
                      </span>
                    </div>

                    <pre className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-4 text-xs font-mono text-[var(--text-primary)] overflow-x-auto max-h-96 leading-relaxed">
                      {selectedFile.content}
                    </pre>

                    {selectedFile.symbols.length > 0 && (
                      <div className="space-y-2">
                        <span className="ui-section-title block">
                          Indexed AST Symbols ({selectedFile.symbols.length})
                        </span>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {selectedFile.symbols.map((sym) => (
                            <div
                              key={sym.id}
                              className="ui-subtle px-3 py-2 text-xs space-y-0.5"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono font-semibold text-[var(--accent)] truncate">
                                  {sym.qualified_name}
                                </span>
                                <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                                  {sym.symbol_kind} · L{sym.start_line}–{sym.end_line}
                                </span>
                              </div>
                              {sym.signature && (
                                <div className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                                  {sym.signature}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="py-20 text-center space-y-2">
                    <Code2 className="h-8 w-8 text-[var(--text-muted)] mx-auto" />
                    <p className="text-sm font-medium text-[var(--text-primary)]">
                      Inspect Graph-Indexed Source Code
                    </p>
                    <p className="text-xs text-[var(--text-muted)] max-w-md mx-auto">
                      Search for any symbol or pick a file from the uncommitted tree to view its source code and AST definitions directly from Postgres.
                    </p>
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default ProjectsView;
