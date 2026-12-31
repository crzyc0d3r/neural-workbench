import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  FolderGit2,
  Plus,
  Trash2,
  RefreshCw,
  Laptop,
  FileCode2,
  Code2,
  Search,
  Play,
  Square,
  Clock,
  Workflow,
  Bot,
  ArrowRightLeft,
  Loader2,
  CheckCircle2,
  AlertCircle,
  PauseCircle,
  ChevronRight,
  GitBranch,
  Database,
  HardDrive,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDateTime, formatRelativeTime } from '../lib/agents';
import type {
  CodeFileResponse,
  CodeSearchResponse,
  ProjectDto,
  ScheduledTaskDto,
  TaskRunDetailResponse,
  TaskRunDto,
  WorkflowDto,
  WorkflowGraphSpec,
  WorkspaceDto,
  WorkspaceFileDto,
  WorkspaceSnapshotDto,
} from '../types/api';

interface ProjectsViewProps {
  refreshSignal: number;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
}

type ProjectsTab = 'workspaces' | 'code' | 'agents' | 'workflows' | 'schedules';

const DEFAULT_DAG_SPEC: WorkflowGraphSpec = {
  nodes: [
    {
      key: 'analyze_graph',
      title: 'Query Code Graph',
      node_type: 'graph_query',
      depends_on: [],
      config: { query: '', hops: 2 },
    },
    {
      key: 'agent_review',
      title: 'Graph Agent Analysis',
      node_type: 'agent_task',
      depends_on: ['analyze_graph'],
      config: {
        agent_type: 'brain_graph_agent',
        prompt: 'Analyze the indexed workspace code symbols and dependencies.',
      },
    },
    {
      key: 'persist_report',
      title: 'Store Result Memory',
      node_type: 'store_memory',
      depends_on: ['agent_review'],
      config: { topic: 'code-reviews' },
    },
  ],
  edges: [
    { from: 'analyze_graph', to: 'agent_review' },
    { from: 'agent_review', to: 'persist_report' },
  ],
};

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'completed':
      return 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300';
    case 'running':
    case 'ready':
      return 'bg-cyan-500/15 border-cyan-400/35 text-cyan-300';
    case 'failed':
      return 'bg-rose-500/15 border-rose-400/35 text-rose-300';
    case 'cancelled':
    case 'skipped':
      return 'bg-amber-500/15 border-amber-400/35 text-amber-300';
    default:
      return 'bg-slate-700/40 border-slate-600/40 text-slate-300';
  }
}

export function ProjectsView({ refreshSignal, onNotify, onDataMutated }: ProjectsViewProps) {
  const [activeTab, setActiveTab] = useState<ProjectsTab>('workspaces');
  const [loading, setLoading] = useState(true);

  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('');

  const [snapshots, setSnapshots] = useState<WorkspaceSnapshotDto[]>([]);
  const [files, setFiles] = useState<WorkspaceFileDto[]>([]);
  const [selectedFile, setSelectedFile] = useState<CodeFileResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);

  // Code Search
  const [codeQuery, setCodeQuery] = useState('');
  const [codeLang, setCodeLang] = useState('');
  const [codeSearchRes, setCodeSearchRes] = useState<CodeSearchResponse | null>(null);
  const [searchingCode, setSearchingCode] = useState(false);

  // Create Project / Workspace forms
  const [showNewProject, setShowNewProject] = useState(false);
  const [projName, setProjName] = useState('');
  const [projSlug, setProjSlug] = useState('');
  const [projRepo, setProjRepo] = useState('');
  const [projBranch, setProjBranch] = useState('main');
  const [projDesc, setProjDesc] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);

  const [showNewWorkspace, setShowNewWorkspace] = useState(false);
  const [wsName, setWsName] = useState('');
  const [wsMachine, setWsMachine] = useState('spark-54b2');
  const [wsPath, setWsPath] = useState('');
  const [wsBranch, setWsBranch] = useState('main');
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);

  // Cross-workspace sync
  const [syncSourceId, setSyncSourceId] = useState('');
  const [syncingWs, setSyncingWs] = useState(false);

  // Push quick file
  const [pushPath, setPushPath] = useState('');
  const [pushContent, setPushContent] = useState('');
  const [pushMsg, setPushMsg] = useState('');
  const [pushingFile, setPushingFile] = useState(false);

  // Remote Agent & Runs
  const [agentTitle, setAgentTitle] = useState('');
  const [agentType, setAgentType] = useState('brain_graph_agent');
  const [agentPrompt, setAgentPrompt] = useState('');
  const [agentFilePaths, setAgentFilePaths] = useState('');
  const [agentAllowDisk, setAgentAllowDisk] = useState(false);
  const [agentCommand, setAgentCommand] = useState('');
  const [launchingAgent, setLaunchingAgent] = useState(false);

  const [runs, setRuns] = useState<TaskRunDto[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [runDetail, setRunDetail] = useState<TaskRunDetailResponse | null>(null);

  // Workflows
  const [workflows, setWorkflows] = useState<WorkflowDto[]>([]);
  const [wfName, setWfName] = useState('');
  const [wfDesc, setWfDesc] = useState('');
  const [wfSpecText, setWfSpecText] = useState(() => JSON.stringify(DEFAULT_DAG_SPEC, null, 2));
  const [creatingWorkflow, setCreatingWorkflow] = useState(false);
  const [runningWorkflowId, setRunningWorkflowId] = useState<string | null>(null);

  // Schedules
  const [schedules, setSchedules] = useState<ScheduledTaskDto[]>([]);
  const [schedName, setSchedName] = useState('');
  const [schedKind, setSchedKind] = useState<'interval' | 'cron' | 'once'>('interval');
  const [schedInterval, setSchedInterval] = useState('300');
  const [schedCron, setSchedCron] = useState('*/15 * * * *');
  const [schedRunAt, setSchedRunAt] = useState('');
  const [schedWorkflowId, setSchedWorkflowId] = useState('');
  const [schedPrompt, setSchedPrompt] = useState('Summarize workspace symbols and recent activity.');
  const [creatingSchedule, setCreatingSchedule] = useState(false);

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
        api.listWorkflows(),
        api.listRuns({ limit: 40 }),
        api.listSchedules(),
      ]);

      const projList = results[0].status === 'fulfilled' ? results[0].value : ([] as ProjectDto[]);
      const wsList = results[1].status === 'fulfilled' ? results[1].value : ([] as WorkspaceDto[]);
      const wfList = results[2].status === 'fulfilled' ? results[2].value : ([] as WorkflowDto[]);
      const runList = results[3].status === 'fulfilled' ? results[3].value : ([] as TaskRunDto[]);
      const schedList =
        results[4].status === 'fulfilled' ? results[4].value : ([] as ScheduledTaskDto[]);

      const firstRejected = results.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (firstRejected) {
        const msg =
          firstRejected.reason instanceof Error
            ? firstRejected.reason.message
            : 'Failed to load some project workspace data';
        onNotify('error', msg);
      }

      setProjects(projList);
      setWorkspaces(wsList);
      setWorkflows(wfList);
      setRuns(runList);
      setSchedules(schedList);

      const resolvedProjectId =
        selectedProjectId && projList.some((p) => p.id === selectedProjectId)
          ? selectedProjectId
          : projList[0]?.id || '';
      setSelectedProjectId(resolvedProjectId);

      setSelectedWorkspaceId((prev) => {
        if (prev && wsList.some((w) => w.id === prev && (!resolvedProjectId || w.project_id === resolvedProjectId))) {
          return prev;
        }
        const scopedWs = resolvedProjectId
          ? wsList.find((w) => w.project_id === resolvedProjectId)
          : wsList[0];
        return scopedWs?.id || '';
      });

      setSelectedRunId((prev) => {
        if (prev && runList.some((r) => r.id === prev)) return prev;
        return runList[0]?.id || '';
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load projects workspace');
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

  const loadRunDetail = useCallback(async (runId: string) => {
    if (!runId) {
      setRunDetail(null);
      return;
    }
    try {
      const res = await api.getRun(runId);
      setRunDetail(res);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadRunDetail(selectedRunId);
  }, [selectedRunId, loadRunDetail]);

  // Poll active run if queued or running
  useEffect(() => {
    const status = runDetail?.run.status;
    if (!selectedRunId || (status !== 'queued' && status !== 'running')) return;
    const timer = window.setInterval(() => {
      void loadRunDetail(selectedRunId);
      void api.listRuns({ limit: 40 }).then(setRuns).catch(() => {});
    }, 1500);
    return () => window.clearInterval(timer);
  }, [selectedRunId, runDetail?.run.status, loadRunDetail]);

  const projectWorkspaces = selectedProjectId
    ? workspaces.filter((w) => w.project_id === selectedProjectId)
    : workspaces;

  const selectedWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId) || null;
  const otherProjectWorkspaces = workspaces.filter(
    (w) => w.id !== selectedWorkspaceId && (!selectedWorkspace || w.project_id === selectedWorkspace.project_id),
  );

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
      onNotify('error', err instanceof Error ? err.message : 'Failed to create workspace');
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
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete workspace');
    }
  };

  const handleSyncWorkspace = async () => {
    if (!selectedWorkspaceId || !syncSourceId) return;
    setSyncingWs(true);
    try {
      const res = await api.syncWorkspaceFrom(selectedWorkspaceId, syncSourceId);
      onNotify(
        'success',
        `Synced ${res.files_synced} files and ${res.symbols_indexed} symbols from source workspace.`,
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
        message: pushMsg.trim() || 'Web UI snapshot push',
        incremental: true,
        files: [{ path: pushPath.trim(), content: pushContent, encoding: 'utf8', change_kind: 'modified' }],
      });
      onNotify(
        'success',
        `Pushed ${res.files_synced} file(s), indexed ${res.symbols_indexed} symbols into Brain graph.`,
      );
      setPushPath('');
      setPushContent('');
      setPushMsg('');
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
    try {
      const res = await api.getCodeFile(workspaceId, path);
      setSelectedFile(res);
      setActiveTab('code');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load code file from graph');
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

  const handleLaunchAgent = async (e: FormEvent) => {
    e.preventDefault();
    if (!agentPrompt.trim()) return;
    setLaunchingAgent(true);
    try {
      const paths = agentFilePaths
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const run = await api.runAgent({
        title: agentTitle.trim() || undefined,
        project_id: selectedProjectId || undefined,
        workspace_id: selectedWorkspaceId || undefined,
        agent_type: agentType,
        prompt: agentPrompt.trim(),
        file_paths: paths.length > 0 ? paths : undefined,
        allow_disk_fallback: agentAllowDisk,
        command: agentCommand.trim() || undefined,
      });
      onNotify('success', `Launched remote agent run "${run.title}".`);
      setSelectedRunId(run.id);
      await loadOverview();
      await loadRunDetail(run.id);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to launch remote agent');
    } finally {
      setLaunchingAgent(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    try {
      await api.cancelRun(runId);
      onNotify('info', 'Cancellation requested.');
      await loadRunDetail(runId);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to cancel run');
    }
  };

  const handleCreateWorkflow = async (e: FormEvent) => {
    e.preventDefault();
    if (!wfName.trim()) return;
    setCreatingWorkflow(true);
    try {
      const parsedSpec = JSON.parse(wfSpecText) as WorkflowGraphSpec;
      const wf = await api.createWorkflow({
        name: wfName.trim(),
        description: wfDesc.trim() || undefined,
        project_id: selectedProjectId || undefined,
        workspace_id: selectedWorkspaceId || undefined,
        graph_spec: parsedSpec,
      });
      setWfName('');
      setWfDesc('');
      onNotify('success', `Created DAG workflow "${wf.name}".`);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create workflow');
    } finally {
      setCreatingWorkflow(false);
    }
  };

  const handleRunWorkflow = async (wf: WorkflowDto) => {
    setRunningWorkflowId(wf.id);
    try {
      const run = await api.runWorkflow(wf.id, {
        project_id: selectedProjectId || wf.project_id || undefined,
        workspace_id: selectedWorkspaceId || wf.workspace_id || undefined,
      });
      onNotify('success', `Started DAG run "${run.title}".`);
      setSelectedRunId(run.id);
      setActiveTab('agents');
      await loadOverview();
      await loadRunDetail(run.id);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to run workflow');
    } finally {
      setRunningWorkflowId(null);
    }
  };

  const handleDeleteWorkflow = async (id: string, name: string) => {
    try {
      await api.deleteWorkflow(id);
      onNotify('info', `Deleted workflow "${name}".`);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete workflow');
    }
  };

  const handleCreateSchedule = async (e: FormEvent) => {
    e.preventDefault();
    if (!schedName.trim()) return;
    setCreatingSchedule(true);
    try {
      await api.createSchedule({
        name: schedName.trim(),
        project_id: selectedProjectId || undefined,
        workspace_id: selectedWorkspaceId || undefined,
        workflow_id: schedWorkflowId || undefined,
        schedule_kind: schedKind,
        interval_seconds: schedKind === 'interval' ? Number(schedInterval) || 300 : undefined,
        cron_expr: schedKind === 'cron' ? schedCron.trim() : undefined,
        run_at: schedKind === 'once' && schedRunAt ? new Date(schedRunAt).toISOString() : undefined,
        task_template: schedWorkflowId
          ? {}
          : {
              agent_type: 'brain_graph_agent',
              title: schedName.trim(),
              prompt: schedPrompt.trim() || 'Run scheduled workspace check',
            },
        enabled: true,
      });
      setSchedName('');
      onNotify('success', 'Created scheduled task.');
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create schedule');
    } finally {
      setCreatingSchedule(false);
    }
  };

  const handleToggleSchedule = async (sched: ScheduledTaskDto) => {
    try {
      await api.updateSchedule(sched.id, { enabled: !sched.enabled });
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update schedule');
    }
  };

  const handleTriggerSchedule = async (sched: ScheduledTaskDto) => {
    try {
      const res = await api.triggerSchedule(sched.id);
      onNotify('success', `Triggered "${sched.name}" (run ${res.run.id.slice(0, 8)}).`);
      setSelectedRunId(res.run.id);
      setActiveTab('agents');
      await loadOverview();
      await loadRunDetail(res.run.id);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to trigger schedule');
    }
  };

  const handleDeleteSchedule = async (id: string) => {
    try {
      await api.deleteSchedule(id);
      onNotify('info', 'Schedule deleted.');
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete schedule');
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden" data-testid="projects-view">
      {/* Header */}
      <header className="shrink-0 border-b border-slate-800/80 bg-[#0c111d]/90 px-4 lg:px-6 py-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 pl-10 lg:pl-0">
          <div>
            <h1 className="text-sm font-semibold text-slate-100 tracking-tight">
              Projects, Code Graph & Remote Agents
            </h1>
            <p className="text-[11px] text-slate-400">
              Cross-machine uncommitted workspace sync, AST symbol search, task-graph workflows & scheduler
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={selectedProjectId}
              onChange={(e) => selectProject(e.target.value)}
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-cyan-500/60"
            >
              <option value="">All Projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.slug})
                </option>
              ))}
            </select>

            <select
              value={selectedWorkspaceId}
              onChange={(e) => setSelectedWorkspaceId(e.target.value)}
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-cyan-500/60"
            >
              <option value="">Select Workspace...</option>
              {projectWorkspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} @ {w.machine_name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => void loadOverview()}
              className="p-1.5 rounded-lg bg-[#111827] border border-slate-800 text-slate-300 hover:bg-slate-800 cursor-pointer"
              title="Refresh"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Sub-Navigation */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'workspaces', label: 'Projects & Workspaces', icon: FolderGit2 },
              { id: 'code', label: 'Code Browser & Symbols', icon: Code2 },
              { id: 'agents', label: 'Remote Agents & Runs', icon: Bot },
              { id: 'workflows', label: 'Task-Graph Workflows', icon: Workflow },
              { id: 'schedules', label: 'Scheduled Tasks', icon: Clock },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                data-testid={`projects-tab-${t.id}`}
                onClick={() => setActiveTab(t.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-cyan-500/15 border-cyan-400/35 text-cyan-200'
                    : 'bg-[#111827] border-slate-800 text-slate-400 hover:text-slate-200 hover:bg-slate-800/70'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="max-w-7xl mx-auto space-y-6">
          {/* TAB 1: PROJECTS & WORKSPACES */}
          {activeTab === 'workspaces' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Left: Projects + Workspaces */}
              <div className="lg:col-span-5 space-y-5">
                <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                      Projects ({projects.length})
                    </h2>
                    <button
                      type="button"
                      data-testid="new-project-btn"
                      onClick={() => setShowNewProject((v) => !v)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/30 text-cyan-200 text-[11px] font-semibold cursor-pointer"
                    >
                      <Plus className="h-3 w-3" />
                      <span>New Project</span>
                    </button>
                  </div>

                  {showNewProject && (
                    <form
                      onSubmit={handleCreateProject}
                      className="rounded-xl bg-[#090d16] border border-slate-800 p-3 space-y-2.5"
                    >
                      <input
                        type="text"
                        required
                        value={projName}
                        onChange={(e) => setProjName(e.target.value)}
                        placeholder="Project name (e.g. Neural Brain)"
                        className="w-full rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={projSlug}
                          onChange={(e) => setProjSlug(e.target.value)}
                          placeholder="Slug (optional)"
                          className="rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                        <input
                          type="text"
                          value={projBranch}
                          onChange={(e) => setProjBranch(e.target.value)}
                          placeholder="Default branch"
                          className="rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                      </div>
                      <input
                        type="text"
                        value={projRepo}
                        onChange={(e) => setProjRepo(e.target.value)}
                        placeholder="Repository URL (optional)"
                        className="w-full rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                      />
                      <input
                        type="text"
                        value={projDesc}
                        onChange={(e) => setProjDesc(e.target.value)}
                        placeholder="Description (optional)"
                        className="w-full rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowNewProject(false)}
                          className="text-xs text-slate-400 hover:text-slate-200 px-2 py-1 cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={creatingProject}
                          className="inline-flex items-center gap-1 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs px-3 py-1.5 cursor-pointer"
                        >
                          {creatingProject && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>Create</span>
                        </button>
                      </div>
                    </form>
                  )}

                  {projects.length === 0 ? (
                    <p className="text-xs text-slate-500 py-3">
                      No projects yet. Create one to organize cross-machine workspaces.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {projects.map((p) => {
                        const active = p.id === selectedProjectId;
                        return (
                          <div
                            key={p.id}
                            onClick={() => selectProject(p.id)}
                            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 cursor-pointer transition-colors ${
                              active
                                ? 'bg-slate-800/80 border-cyan-500/35'
                                : 'bg-[#090d16] border-slate-800/80 hover:bg-slate-800/40'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-slate-100 truncate">
                                {p.name}
                              </div>
                              <div className="text-[11px] text-slate-400 font-mono truncate">
                                {p.slug} · {p.workspace_count ?? 0} ws · {p.file_count ?? 0} files ·{' '}
                                {p.symbol_count ?? 0} sym
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteProject(p.id, p.name);
                              }}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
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

                {/* Nested Workspaces */}
                <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                      Workspaces ({projectWorkspaces.length})
                    </h2>
                    <button
                      type="button"
                      disabled={!selectedProjectId}
                      onClick={() => setShowNewWorkspace((v) => !v)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-40 border border-emerald-400/30 text-emerald-200 text-[11px] font-semibold cursor-pointer"
                    >
                      <Plus className="h-3 w-3" />
                      <span>Add Workspace</span>
                    </button>
                  </div>

                  {showNewWorkspace && selectedProjectId && (
                    <form
                      onSubmit={handleCreateWorkspace}
                      className="rounded-xl bg-[#090d16] border border-slate-800 p-3 space-y-2.5"
                    >
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          required
                          value={wsName}
                          onChange={(e) => setWsName(e.target.value)}
                          placeholder="Workspace name (e.g. main-dev)"
                          className="rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                        <input
                          type="text"
                          required
                          value={wsMachine}
                          onChange={(e) => setWsMachine(e.target.value)}
                          placeholder="Machine (spark-7df1 / MOAB)"
                          className="rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={wsBranch}
                          onChange={(e) => setWsBranch(e.target.value)}
                          placeholder="Branch (main)"
                          className="rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                        <input
                          type="text"
                          value={wsPath}
                          onChange={(e) => setWsPath(e.target.value)}
                          placeholder="Local path (optional)"
                          className="rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowNewWorkspace(false)}
                          className="text-xs text-slate-400 hover:text-slate-200 px-2 py-1 cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={creatingWorkspace}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-xs px-3 py-1.5 cursor-pointer"
                        >
                          {creatingWorkspace && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>Create Workspace</span>
                        </button>
                      </div>
                    </form>
                  )}

                  {projectWorkspaces.length === 0 ? (
                    <p className="text-xs text-slate-500 py-3">
                      {selectedProjectId
                        ? 'No workspaces under this project yet.'
                        : 'Select a project or create a workspace.'}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {projectWorkspaces.map((w) => {
                        const active = w.id === selectedWorkspaceId;
                        return (
                          <div
                            key={w.id}
                            onClick={() => setSelectedWorkspaceId(w.id)}
                            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 cursor-pointer transition-colors ${
                              active
                                ? 'bg-slate-800/80 border-emerald-400/35'
                                : 'bg-[#090d16] border-slate-800/80 hover:bg-slate-800/40'
                            }`}
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex items-center gap-1.5">
                                <Laptop className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                                <span className="text-xs font-semibold text-slate-100 truncate">
                                  {w.name}
                                </span>
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300">
                                  {w.machine_name}
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-400 flex items-center gap-2">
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
                              className="p-1.5 rounded-lg text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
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

              {/* Right: Uncommitted Files, Snapshots & Cross-Machine Sync */}
              <div className="lg:col-span-7 space-y-5">
                {!selectedWorkspace ? (
                  <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-10 text-center">
                    <p className="text-sm font-medium text-slate-300">Select a workspace</p>
                    <p className="text-xs text-slate-500 mt-1">
                      Inspect uncommitted snapshots, synced files, and AST symbols or push code directly.
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Cross-Machine Sync + Quick Push */}
                    <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                            Workspace: {selectedWorkspace.name} ({selectedWorkspace.machine_name})
                          </h2>
                          <p className="text-[11px] font-mono text-slate-500">
                            ID: {selectedWorkspace.id}
                          </p>
                        </div>

                        {otherProjectWorkspaces.length > 0 && (
                          <div className="flex items-center gap-2">
                            <select
                              value={syncSourceId}
                              onChange={(e) => setSyncSourceId(e.target.value)}
                              className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200"
                            >
                              <option value="">Sync from workspace...</option>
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
                              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-xs font-semibold px-3 py-1.5 cursor-pointer"
                            >
                              {syncingWs ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <ArrowRightLeft className="h-3.5 w-3.5" />
                              )}
                              <span>Sync Uncommitted</span>
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Quick Push Uncommitted File */}
                      <form
                        onSubmit={handlePushFile}
                        className="rounded-xl bg-[#090d16] border border-slate-800 p-3 space-y-2.5"
                      >
                        <div className="text-[11px] font-semibold text-slate-300">
                          Push Uncommitted File to Brain Code Graph
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            type="text"
                            required
                            value={pushPath}
                            onChange={(e) => setPushPath(e.target.value)}
                            placeholder="File path (e.g. src/auth.ts)"
                            className="rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs font-mono text-slate-100"
                          />
                          <input
                            type="text"
                            value={pushMsg}
                            onChange={(e) => setPushMsg(e.target.value)}
                            placeholder="Snapshot message (optional)"
                            className="rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                          />
                        </div>
                        <textarea
                          rows={3}
                          value={pushContent}
                          onChange={(e) => setPushContent(e.target.value)}
                          placeholder="Paste source file content..."
                          className="w-full rounded-lg bg-[#111827] border border-slate-800 px-2.5 py-2 text-xs font-mono text-slate-100"
                        />
                        <div className="flex justify-end">
                          <button
                            type="submit"
                            disabled={pushingFile}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-slate-950 font-semibold text-xs px-3 py-1.5 cursor-pointer"
                          >
                            {pushingFile && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                            <span>Push & Index AST</span>
                          </button>
                        </div>
                      </form>
                    </section>

                    {/* Active Uncommitted Files */}
                    <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                        Synced Uncommitted Files ({files.length})
                      </h3>
                      {files.length === 0 ? (
                        <p className="text-xs text-slate-500">
                          No uncommitted files pushed yet. Use `scripts/brain-sync.mjs push` or the form above.
                        </p>
                      ) : (
                        <div className="divide-y divide-slate-800/60 max-h-60 overflow-y-auto rounded-xl bg-[#090d16] border border-slate-800">
                          {files.map((f) => (
                            <button
                              key={f.id}
                              type="button"
                              onClick={() => void handleOpenCodeFile(f.workspace_id, f.file_path)}
                              className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-slate-800/50 transition-colors cursor-pointer"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <FileCode2 className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                                <span className="font-mono text-xs text-slate-200 truncate">
                                  {f.file_path}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 text-[11px] text-slate-400 shrink-0">
                                <span>{f.language}</span>
                                <span>{f.line_count}L</span>
                                <ChevronRight className="h-3.5 w-3.5 text-slate-600" />
                              </div>
                            </button>
                          ))}
                        </div>
                      )}
                    </section>

                    {/* Snapshots History */}
                    <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                        Workspace Snapshots ({snapshots.length})
                      </h3>
                      {snapshots.length === 0 ? (
                        <p className="text-xs text-slate-500">No snapshots recorded yet.</p>
                      ) : (
                        <div className="space-y-2 max-h-56 overflow-y-auto">
                          {snapshots.map((s) => (
                            <div
                              key={s.id}
                              className="rounded-xl bg-[#090d16] border border-slate-800 px-3 py-2 flex items-center justify-between gap-2 text-xs"
                            >
                              <div className="min-w-0">
                                <div className="text-slate-200 font-medium truncate">
                                  {s.message || 'Uncommitted snapshot'}
                                </div>
                                <div className="text-[11px] text-slate-400 font-mono">
                                  {s.machine_name} · {s.branch || 'main'} · {s.changed_count} changed /{' '}
                                  {s.file_count} total
                                </div>
                              </div>
                              <span className="text-[11px] text-slate-500 shrink-0">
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

          {/* TAB 2: CODE SEARCH & SYMBOL VIEWER */}
          {activeTab === 'code' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <section className="lg:col-span-5 rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-4">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Graph Code & Symbol Search
                </h2>
                <form onSubmit={handleSearchCode} className="space-y-2.5">
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <Search className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={codeQuery}
                        onChange={(e) => setCodeQuery(e.target.value)}
                        placeholder="Search symbol or file path..."
                        className="w-full rounded-lg bg-[#090d16] border border-slate-800 pl-8 pr-3 py-1.5 text-xs text-slate-100"
                      />
                    </div>
                    <input
                      type="text"
                      value={codeLang}
                      onChange={(e) => setCodeLang(e.target.value)}
                      placeholder="Lang"
                      className="w-20 rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={searchingCode}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs py-2 cursor-pointer"
                  >
                    {searchingCode ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                    <span>Search Code Graph</span>
                  </button>
                </form>

                {codeSearchRes && (
                  <div className="space-y-4">
                    <div>
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                        Matching Symbols ({codeSearchRes.symbols.length})
                      </h3>
                      <div className="space-y-1 max-h-60 overflow-y-auto">
                        {codeSearchRes.symbols.map((sym) => (
                          <button
                            key={sym.id}
                            type="button"
                            onClick={() =>
                              void handleOpenCodeFile(sym.workspace_id, sym.file_path)
                            }
                            className="w-full text-left rounded-lg bg-[#090d16] hover:bg-slate-800/60 border border-slate-800 px-3 py-2 cursor-pointer"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-xs text-lime-300 truncate">
                                {sym.qualified_name}
                              </span>
                              <span className="text-[10px] text-slate-400">
                                {sym.symbol_kind} · L{sym.start_line}
                              </span>
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 truncate">
                              {sym.file_path}
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                        Matching Files ({codeSearchRes.files.length})
                      </h3>
                      <div className="space-y-1 max-h-52 overflow-y-auto">
                        {codeSearchRes.files.map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() => void handleOpenCodeFile(f.workspace_id, f.file_path)}
                            className="w-full text-left rounded-lg bg-[#090d16] hover:bg-slate-800/60 border border-slate-800 px-3 py-2 cursor-pointer flex items-center justify-between gap-2"
                          >
                            <span className="font-mono text-xs text-cyan-200 truncate">
                              {f.file_path}
                            </span>
                            <span className="text-[10px] text-slate-400 shrink-0">
                              {f.language} · {f.line_count}L
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </section>

              <section className="lg:col-span-7 rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-4">
                {fileLoading ? (
                  <div className="flex items-center justify-center py-16 text-xs text-slate-400 gap-2">
                    <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
                    <span>Retrieving file from Brain graph...</span>
                  </div>
                ) : selectedFile ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
                      <div>
                        <h3 className="text-sm font-mono font-semibold text-cyan-200">
                          {selectedFile.file.file_path}
                        </h3>
                        <p className="text-[11px] text-slate-400">
                          Served from Postgres code graph · {selectedFile.file.language} ·{' '}
                          {selectedFile.file.line_count} lines · {selectedFile.symbols.length} symbols
                        </p>
                      </div>
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/30 text-emerald-300">
                        Graph-Stored (0 disk reads)
                      </span>
                    </div>

                    <pre className="rounded-xl bg-[#090d16] border border-slate-800 p-3 text-xs font-mono text-slate-200 overflow-x-auto max-h-80 leading-relaxed">
                      {selectedFile.content}
                    </pre>

                    {selectedFile.symbols.length > 0 && (
                      <div>
                        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
                          AST Symbols ({selectedFile.symbols.length})
                        </h4>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {selectedFile.symbols.map((sym) => (
                            <div
                              key={sym.id}
                              className="rounded-lg bg-[#090d16] border border-slate-800 px-3 py-2 text-xs"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono text-lime-300 truncate">
                                  {sym.qualified_name}
                                </span>
                                <span className="text-[10px] text-slate-400">
                                  {sym.symbol_kind} L{sym.start_line}-{sym.end_line}
                                </span>
                              </div>
                              {sym.signature && (
                                <div className="text-[10px] font-mono text-slate-500 truncate mt-0.5">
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
                  <div className="py-16 text-center text-xs text-slate-500">
                    Search or select a workspace file to inspect its graph-stored source & AST symbols.
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB 3: REMOTE AGENTS & RUNS */}
          {activeTab === 'agents' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Launch Agent Form + Run List */}
              <div className="lg:col-span-5 space-y-5">
                <form
                  onSubmit={handleLaunchAgent}
                  className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3"
                >
                  <div className="flex items-center gap-2">
                    <Bot className="h-4 w-4 text-cyan-400" />
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                      Launch Workspace-Scoped Agent
                    </h2>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={agentTitle}
                      onChange={(e) => setAgentTitle(e.target.value)}
                      placeholder="Run title (optional)"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <select
                      value={agentType}
                      onChange={(e) => setAgentType(e.target.value)}
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200"
                    >
                      <option value="brain_graph_agent">brain_graph_agent (in-process)</option>
                      <option value="codex">codex</option>
                      <option value="claude-code">claude-code</option>
                      <option value="gemini-cli">gemini-cli</option>
                      <option value="shell">shell (admin)</option>
                    </select>
                  </div>

                  <textarea
                    rows={3}
                    required
                    value={agentPrompt}
                    onChange={(e) => setAgentPrompt(e.target.value)}
                    placeholder="Task prompt for the remote agent..."
                    className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-2 text-xs text-slate-100"
                  />

                  <input
                    type="text"
                    value={agentFilePaths}
                    onChange={(e) => setAgentFilePaths(e.target.value)}
                    placeholder="Target file paths (comma-separated, optional)"
                    className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs font-mono text-slate-100"
                  />

                  {agentType === 'shell' && (
                    <input
                      type="text"
                      value={agentCommand}
                      onChange={(e) => setAgentCommand(e.target.value)}
                      placeholder="Shell command (admin only)"
                      className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs font-mono text-slate-100"
                    />
                  )}

                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={agentAllowDisk}
                        onChange={(e) => setAgentAllowDisk(e.target.checked)}
                        className="rounded border-slate-700 bg-slate-900"
                      />
                      <span>Allow disk fallback if unindexed</span>
                    </label>
                    <button
                      type="submit"
                      disabled={launchingAgent}
                      data-testid="launch-agent-btn"
                      className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-slate-950 font-semibold text-xs px-3.5 py-1.5 cursor-pointer"
                    >
                      {launchingAgent ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5" />
                      )}
                      <span>Run Agent</span>
                    </button>
                  </div>
                </form>

                {/* Recent Task Runs */}
                <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    Recent Runs ({runs.length})
                  </h3>
                  {runs.length === 0 ? (
                    <p className="text-xs text-slate-500">No task runs recorded yet.</p>
                  ) : (
                    <div className="space-y-1.5 max-h-96 overflow-y-auto">
                      {runs.map((r) => (
                        <button
                          key={r.id}
                          type="button"
                          onClick={() => setSelectedRunId(r.id)}
                          className={`w-full text-left rounded-xl border px-3 py-2.5 transition-colors cursor-pointer ${
                            selectedRunId === r.id
                              ? 'bg-slate-800/80 border-cyan-500/35'
                              : 'bg-[#090d16] border-slate-800/80 hover:bg-slate-800/40'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-slate-100 truncate">
                              {r.title}
                            </span>
                            <span
                              className={`text-[10px] px-1.5 py-0.5 rounded border font-medium uppercase ${statusBadgeClass(r.status)}`}
                            >
                              {r.status}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400">
                            <span>
                              {r.run_kind} · {r.agent_type}
                            </span>
                            <span className="font-mono">
                              graph:{r.graph_hits} / disk:{r.disk_reads}
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              </div>

              {/* Run Detail + Node-by-Node Status */}
              <div className="lg:col-span-7">
                {runDetail ? (
                  <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-5 space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <h2 className="text-sm font-semibold text-slate-100">
                            {runDetail.run.title}
                          </h2>
                          <span
                            className={`text-[10px] px-2 py-0.5 rounded-full border font-semibold uppercase ${statusBadgeClass(runDetail.run.status)}`}
                          >
                            {runDetail.run.status}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          Context: <span className="font-mono text-cyan-300">{runDetail.run.context_source}</span>{' '}
                          · Created {formatDateTime(runDetail.run.created_at)}
                        </p>
                      </div>

                      {(runDetail.run.status === 'queued' || runDetail.run.status === 'running') && (
                        <button
                          type="button"
                          onClick={() => void handleCancelRun(runDetail.run.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/35 px-3 py-1.5 text-xs font-semibold text-rose-200 cursor-pointer"
                        >
                          <Square className="h-3 w-3" />
                          <span>Cancel</span>
                        </button>
                      )}
                    </div>

                    {/* Telemetry Pills */}
                    <div className="grid grid-cols-3 gap-3">
                      <div className="rounded-xl bg-[#090d16] border border-slate-800 p-3">
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                          <Database className="h-3.5 w-3.5 text-emerald-400" />
                          <span>Graph Hits</span>
                        </div>
                        <div className="text-lg font-semibold text-emerald-300 mt-1">
                          {runDetail.run.graph_hits}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#090d16] border border-slate-800 p-3">
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                          <HardDrive className="h-3.5 w-3.5 text-cyan-400" />
                          <span>Disk Reads</span>
                        </div>
                        <div className="text-lg font-semibold text-slate-100 mt-1">
                          {runDetail.run.disk_reads}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#090d16] border border-slate-800 p-3">
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                          <Workflow className="h-3.5 w-3.5 text-indigo-400" />
                          <span>DAG Nodes</span>
                        </div>
                        <div className="text-lg font-semibold text-slate-100 mt-1">
                          {runDetail.nodes.length}
                        </div>
                      </div>
                    </div>

                    {runDetail.run.error && (
                      <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 p-3 text-xs text-rose-200 flex items-start gap-2">
                        <AlertCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
                        <span>{runDetail.run.error}</span>
                      </div>
                    )}

                    {runDetail.run.result_summary && (
                      <div>
                        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                          Result Summary
                        </h3>
                        <div className="rounded-xl bg-[#090d16] border border-slate-800 p-3 text-xs text-slate-200 whitespace-pre-wrap">
                          {runDetail.run.result_summary}
                        </div>
                      </div>
                    )}

                    {/* Node-by-Node Status */}
                    <div>
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
                        Node-by-Node DAG Execution ({runDetail.nodes.length})
                      </h3>
                      <div className="space-y-2">
                        {runDetail.nodes.map((node) => (
                          <div
                            key={node.id}
                            className="rounded-xl bg-[#090d16] border border-slate-800 p-3 space-y-2"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="font-mono text-xs font-semibold text-cyan-200">
                                  {node.node_key}
                                </span>
                                <span className="text-xs text-slate-300 truncate">{node.title}</span>
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-mono">
                                  {node.node_type}
                                </span>
                              </div>
                              <span
                                className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold uppercase ${statusBadgeClass(node.status)}`}
                              >
                                {node.status}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                              <span>
                                depends_on:{' '}
                                {node.depends_on.length > 0 ? node.depends_on.join(', ') : 'none'}
                              </span>
                              <span className="font-mono">
                                graph_hits={node.graph_hits} · disk_reads={node.disk_reads}
                              </span>
                            </div>
                            {node.error && (
                              <div className="text-[11px] text-rose-300 font-mono">{node.error}</div>
                            )}
                            {node.logs && (
                              <pre className="text-[11px] font-mono text-slate-400 bg-[#111827] rounded-lg p-2 overflow-x-auto max-h-28">
                                {node.logs}
                              </pre>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </section>
                ) : (
                  <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-12 text-center text-xs text-slate-500">
                    Launch an agent or select a run to inspect graph telemetry and DAG node state.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: TASK-GRAPH WORKFLOWS */}
          {activeTab === 'workflows' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <form
                onSubmit={handleCreateWorkflow}
                className="lg:col-span-6 rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3"
              >
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Create Task-Graph DAG Workflow
                </h2>
                <input
                  type="text"
                  required
                  value={wfName}
                  onChange={(e) => setWfName(e.target.value)}
                  placeholder="Workflow name (e.g. Graph Code Audit)"
                  className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                />
                <input
                  type="text"
                  value={wfDesc}
                  onChange={(e) => setWfDesc(e.target.value)}
                  placeholder="Description (optional)"
                  className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                />
                <div>
                  <div className="flex items-center justify-between text-[11px] text-slate-400 mb-1">
                    <span>DAG `graph_spec` JSON (nodes & edges)</span>
                    <button
                      type="button"
                      onClick={() => setWfSpecText(JSON.stringify(DEFAULT_DAG_SPEC, null, 2))}
                      className="text-cyan-300 hover:text-cyan-200 cursor-pointer"
                    >
                      Reset Template
                    </button>
                  </div>
                  <textarea
                    rows={14}
                    value={wfSpecText}
                    onChange={(e) => setWfSpecText(e.target.value)}
                    className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-3 py-2 text-xs font-mono text-slate-200"
                  />
                </div>
                <button
                  type="submit"
                  disabled={creatingWorkflow}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs py-2 cursor-pointer"
                >
                  {creatingWorkflow && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Save DAG Workflow</span>
                </button>
              </form>

              <section className="lg:col-span-6 rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Saved Workflows ({workflows.length})
                </h2>
                {workflows.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4">No workflows defined yet.</p>
                ) : (
                  <div className="space-y-2.5">
                    {workflows.map((wf) => (
                      <div
                        key={wf.id}
                        className="rounded-xl bg-[#090d16] border border-slate-800 p-3.5 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="text-xs font-semibold text-slate-100">{wf.name}</div>
                            {wf.description && (
                              <p className="text-[11px] text-slate-400 mt-0.5">{wf.description}</p>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={runningWorkflowId === wf.id}
                              onClick={() => void handleRunWorkflow(wf)}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-[11px] px-2.5 py-1 cursor-pointer"
                            >
                              {runningWorkflowId === wf.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Play className="h-3 w-3" />
                              )}
                              <span>Run DAG</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteWorkflow(wf.id, wf.name)}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {(wf.graph_spec?.nodes || []).map((n) => (
                            <span
                              key={n.key}
                              className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800/80 border border-slate-700 text-slate-300"
                            >
                              {n.key} ({n.node_type})
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB 5: SCHEDULED TASKS */}
          {activeTab === 'schedules' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <form
                onSubmit={handleCreateSchedule}
                className="lg:col-span-5 rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3"
              >
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Create Scheduled Task
                </h2>
                <input
                  type="text"
                  required
                  value={schedName}
                  onChange={(e) => setSchedName(e.target.value)}
                  placeholder="Schedule name (e.g. Nightly Code Review)"
                  className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                />
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={schedKind}
                    onChange={(e) => setSchedKind(e.target.value as 'interval' | 'cron' | 'once')}
                    className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200"
                  >
                    <option value="interval">Interval (seconds)</option>
                    <option value="cron">Cron (UTC 5-field)</option>
                    <option value="once">Run Once</option>
                  </select>

                  {schedKind === 'interval' ? (
                    <input
                      type="number"
                      min={5}
                      value={schedInterval}
                      onChange={(e) => setSchedInterval(e.target.value)}
                      placeholder="Seconds"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                  ) : schedKind === 'cron' ? (
                    <input
                      type="text"
                      value={schedCron}
                      onChange={(e) => setSchedCron(e.target.value)}
                      placeholder="*/15 * * * *"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs font-mono text-slate-100"
                    />
                  ) : (
                    <input
                      type="datetime-local"
                      value={schedRunAt}
                      onChange={(e) => setSchedRunAt(e.target.value)}
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                  )}
                </div>

                <select
                  value={schedWorkflowId}
                  onChange={(e) => setSchedWorkflowId(e.target.value)}
                  className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200"
                >
                  <option value="">Target: Built-in Graph Agent</option>
                  {workflows.map((wf) => (
                    <option key={wf.id} value={wf.id}>
                      Workflow: {wf.name}
                    </option>
                  ))}
                </select>

                {!schedWorkflowId && (
                  <textarea
                    rows={3}
                    value={schedPrompt}
                    onChange={(e) => setSchedPrompt(e.target.value)}
                    placeholder="Agent prompt template..."
                    className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-2 text-xs text-slate-100"
                  />
                )}

                <button
                  type="submit"
                  disabled={creatingSchedule}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs py-2 cursor-pointer"
                >
                  {creatingSchedule && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Create Schedule</span>
                </button>
              </form>

              <section className="lg:col-span-7 rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Scheduled Tasks ({schedules.length})
                </h2>
                {schedules.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4">No scheduled tasks configured.</p>
                ) : (
                  <div className="space-y-2.5">
                    {schedules.map((s) => (
                      <div
                        key={s.id}
                        className="rounded-xl bg-[#090d16] border border-slate-800 p-3.5 flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            {s.enabled ? (
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                            ) : (
                              <PauseCircle className="h-3.5 w-3.5 text-slate-500 shrink-0" />
                            )}
                            <span className="text-xs font-semibold text-slate-100 truncate">
                              {s.name}
                            </span>
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300">
                              {s.schedule_kind === 'interval'
                                ? `every ${s.interval_seconds}s`
                                : s.schedule_kind === 'cron'
                                  ? s.cron_expr
                                  : 'once'}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-400">
                            Runs: {s.run_count} · Next:{' '}
                            {s.next_run_at ? formatDateTime(s.next_run_at) : 'disabled'} · Last:{' '}
                            {s.last_run_at ? formatRelativeTime(s.last_run_at) : 'never'}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleTriggerSchedule(s)}
                            className="inline-flex items-center gap-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/35 px-2.5 py-1 text-[11px] font-semibold text-cyan-200 cursor-pointer"
                          >
                            <Play className="h-3 w-3" />
                            <span>Trigger</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleToggleSchedule(s)}
                            className="rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 cursor-pointer"
                          >
                            {s.enabled ? 'Pause' : 'Enable'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteSchedule(s.id)}
                            className="p-1.5 rounded-lg text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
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
