import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api, setAuthToken, setOnUnauthorized } from './lib/api';
import { useTheme } from './lib/theme';
import { useBrainSocket } from './hooks/useBrainSocket';
import type { ActivityEventDto, StatusResponse, WorkspaceId } from './types/api';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { LoginScreen } from './components/LoginScreen';
import { QuickCaptureModal } from './components/QuickCaptureModal';
import { ToastStack, type ToastItem } from './components/Toast';
import { DashboardView } from './views/DashboardView';
const GraphView = lazy(() => import('./views/GraphView').then(m => ({ default: m.GraphView })));
const TimelineView = lazy(() => import('./views/TimelineView').then(m => ({ default: m.TimelineView })));
const ThreadsView = lazy(() => import('./views/ThreadsView').then(m => ({ default: m.ThreadsView })));
const SearchView = lazy(() => import('./views/SearchView').then(m => ({ default: m.SearchView })));
const ProjectsView = lazy(() => import('./views/ProjectsView').then(m => ({ default: m.ProjectsView })));
const WorkflowsView = lazy(() => import('./views/WorkflowsView').then(m => ({ default: m.WorkflowsView })));
const ConnectorsView = lazy(() => import('./views/ConnectorsView').then(m => ({ default: m.ConnectorsView })));
const AnalyticsView = lazy(() => import('./views/AnalyticsView').then(m => ({ default: m.AnalyticsView })));
const ImportExportView = lazy(() => import('./views/ImportExportView').then(m => ({ default: m.ImportExportView })));
const SetupHubView = lazy(() => import('./views/SetupHubView').then(m => ({ default: m.SetupHubView })));

const SIDEBAR_RAIL_KEY = 'brain_sidebar_collapsed';

export function App() {
  const { theme, toggleTheme } = useTheme();

  const [authChecked, setAuthChecked] = useState(false);
  const [authMode, setAuthMode] = useState<string>('local_open');
  const [authenticated, setAuthenticated] = useState<boolean>(true);

  const [workspace, setWorkspace] = useState<WorkspaceId>('dashboard');
  const [projectTarget, setProjectTarget] = useState<{ projectId: string; workspaceId: string; graph?: { nodeId?: string } }>();
  useEffect(() => {
    if (workspace !== 'projects') setProjectTarget(undefined);
  }, [workspace]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [serverStatus, setServerStatus] = useState<StatusResponse | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(SIDEBAR_RAIL_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const wsStatusTimerRef = useRef<number | null>(null);
  const wsViewTimerRef = useRef<number | null>(null);

  const handleToggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_RAIL_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const notify = useCallback((kind: ToastItem['kind'], message: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const me = await api.getAuthMe();
      const mode = me.auth_mode || 'local_open';
      setAuthMode(mode);
      setAuthenticated(mode === 'secured' ? Boolean(me.authenticated) : true);
    } catch {
      // Allow UI to render gracefully if backend is still starting up
      setAuthMode('local_open');
      setAuthenticated(true);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    setOnUnauthorized(() => {
      setAuthToken(null);
      void checkAuth();
    });
    void checkAuth();
    return () => setOnUnauthorized(null);
  }, [checkAuth]);

  const fetchStatus = useCallback(async () => {
    if (!authenticated) return;
    try {
      const st = await api.getStatus();
      setServerStatus(st);
    } catch {
      // ignore transient status errors
    }
  }, [authenticated]);

  useEffect(() => {
    if (!authChecked || !authenticated) return;
    void fetchStatus();
    const timer = window.setInterval(() => {
      void fetchStatus();
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [authChecked, authenticated, fetchStatus, refreshSignal]);

  const handleWsEvent = useCallback(
    (ev: ActivityEventDto) => {
      const isMutationEvent =
        ev.event_type === 'memory_stored' ||
        ev.event_type === 'import_completed' ||
        ev.event_type === 'threads_merged' ||
        ev.event_type === 'restore_completed' ||
        ev.event_type === 'project_created' ||
        ev.event_type === 'workspace_synced' ||
        ev.event_type === 'workspace_pushed' ||
        ev.event_type === 'task_run_completed' ||
        ev.event_type === 'connector_synced';

      // Coalesce bursty WS events (e.g. 50+ restore_completed / memory_embedded frames/sec)
      if (isMutationEvent || ev.event_type === 'memory_embedded') {
        if (wsStatusTimerRef.current === null) {
          wsStatusTimerRef.current = window.setTimeout(() => {
            wsStatusTimerRef.current = null;
            void fetchStatus();
          }, 350);
        }
      }

      // Live-refresh active views on real data mutations without jittering on background memory_embedded ticks.
      if (isMutationEvent && wsViewTimerRef.current === null) {
        wsViewTimerRef.current = window.setTimeout(() => {
          wsViewTimerRef.current = null;
          setRefreshSignal((s) => s + 1);
        }, 1200);
      }
    },
    [fetchStatus],
  );

  useEffect(() => {
    return () => {
      if (wsStatusTimerRef.current !== null) {
        window.clearTimeout(wsStatusTimerRef.current);
      }
      if (wsViewTimerRef.current !== null) {
        window.clearTimeout(wsViewTimerRef.current);
      }
    };
  }, []);

  const { status: wsStatus, liveEvents } = useBrainSocket({
    enabled: authChecked && authenticated,
    onEvent: handleWsEvent,
    capture: workspace === 'analytics',
  });

  const handleOpenThread = useCallback((threadId: string) => {
    setSelectedThreadId(threadId);
    setWorkspace('threads');
  }, []);

  const handleDataMutated = useCallback(() => {
    setRefreshSignal((s) => s + 1);
  }, []);

  const handleLogout = useCallback(() => {
    setAuthToken(null);
    setAuthenticated(false);
  }, []);

  if (!authChecked) {
    return (
      <div className="min-h-screen w-full ui-canvas flex items-center justify-center gap-2.5 text-xs text-[var(--text-secondary)]">
        <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
        <span>Connecting to Brain Workspace...</span>
      </div>
    );
  }

  if (authMode === 'secured' && !authenticated) {
    return (
      <LoginScreen
        onSuccess={() => {
          setAuthenticated(true);
          setRefreshSignal((s) => s + 1);
          void fetchStatus();
        }}
      />
    );
  }

  return (
    <div className="flex h-dvh w-full overflow-hidden ui-canvas">
      <Sidebar
        activeWorkspace={workspace}
        onSelectWorkspace={setWorkspace}
        wsStatus={wsStatus}
        serverStatus={serverStatus}
        authMode={authMode}
        onLogout={handleLogout}
        mobileOpen={mobileMenuOpen}
        onToggleMobile={() => setMobileMenuOpen((v) => !v)}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={handleToggleSidebarCollapsed}
      />

      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden">
        <TopBar
          onOpenSearch={() => setWorkspace('search')}
          onQuickCapture={() => setQuickCaptureOpen(true)}
          onToggleMobile={() => setMobileMenuOpen((v) => !v)}
          theme={theme}
          onToggleTheme={toggleTheme}
        />

        <main className="flex-1 min-h-0 min-w-0 overflow-hidden relative">
          <Suspense fallback={<div className="grid h-full place-items-center" role="status"><Loader2 className="animate-spin text-[var(--accent)]" aria-label="Loading view" /></div>}>
            {workspace === 'dashboard' && (
              <DashboardView
                onOpenProject={(projectId, workspaceId) => {
                  setProjectTarget({ projectId, workspaceId });
                  setWorkspace('projects');
                }}
                refreshSignal={refreshSignal}
                onSelectWorkspace={setWorkspace}
                onOpenThread={handleOpenThread}
                onQuickCapture={() => setQuickCaptureOpen(true)}
                onNotify={notify}
                onDataMutated={handleDataMutated}
              />
            )}

            {workspace === 'graph' && (
              <GraphView
                onOpenCodeGraph={(projectId, workspaceId, nodeId) => {
                  setProjectTarget({ projectId, workspaceId, graph: { nodeId } });
                  setWorkspace('projects');
                }}
                refreshSignal={refreshSignal}
                onOpenThread={handleOpenThread}
                onNavigateImport={() => setWorkspace('import-export')}
                onNotify={notify}
                onDataMutated={handleDataMutated}
              />
            )}

            {workspace === 'timeline' && (
              <TimelineView
                refreshSignal={refreshSignal}
                onOpenThread={handleOpenThread}
                onNotify={notify}
              />
            )}

            {workspace === 'threads' && (
              <ThreadsView
                refreshSignal={refreshSignal}
                selectedThreadId={selectedThreadId}
                onSelectThread={setSelectedThreadId}
                onNotify={notify}
                onDataMutated={handleDataMutated}
              />
            )}

            {workspace === 'search' && (
              <SearchView onOpenThread={handleOpenThread} onNotify={notify} />
            )}

            {workspace === 'projects' && (
              <ProjectsView
                initialSelection={projectTarget}
                refreshSignal={refreshSignal}
                onNotify={notify}
                onDataMutated={handleDataMutated}
                onOpenWorkflows={() => setWorkspace('workflows')}
              />
            )}

            {workspace === 'workflows' && (
              <WorkflowsView
                refreshSignal={refreshSignal}
                onNotify={notify}
                onDataMutated={handleDataMutated}
                onOpenProjects={() => setWorkspace('projects')}
              />
            )}

            {workspace === 'connectors' && (
              <ConnectorsView
                refreshSignal={refreshSignal}
                onNotify={notify}
                onDataMutated={handleDataMutated}
              />
            )}

            {workspace === 'analytics' && (
              <AnalyticsView
                liveEvents={liveEvents}
                wsStatus={wsStatus}
              />
            )}

            {workspace === 'import-export' && (
              <ImportExportView onNotify={notify} onDataMutated={handleDataMutated} />
            )}

            {workspace === 'setup' && (
              <SetupHubView defaultPublicUrl={serverStatus?.public_url} onNotify={notify} />
            )}
          </Suspense>
        </main>
      </div>

      <QuickCaptureModal
        open={quickCaptureOpen}
        onClose={() => setQuickCaptureOpen(false)}
        onCreated={(mem) => {
          notify('success', 'Note saved and queued for indexing.');
          handleDataMutated();
          if (mem.thread_id) {
            setSelectedThreadId(mem.thread_id);
          }
        }}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;
