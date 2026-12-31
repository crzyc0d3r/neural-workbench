import { useCallback, useEffect, useRef, useState } from 'react';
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
import { GraphView } from './views/GraphView';
import { TimelineView } from './views/TimelineView';
import { ThreadsView } from './views/ThreadsView';
import { SearchView } from './views/SearchView';
import { ProjectsView } from './views/ProjectsView';
import { WorkflowsView } from './views/WorkflowsView';
import { ConnectorsView } from './views/ConnectorsView';
import { AnalyticsView } from './views/AnalyticsView';
import { ImportExportView } from './views/ImportExportView';
import { SetupHubView } from './views/SetupHubView';

const SIDEBAR_RAIL_KEY = 'brain_sidebar_collapsed';

export function App() {
  const { theme, toggleTheme } = useTheme();

  const [authChecked, setAuthChecked] = useState(false);
  const [authMode, setAuthMode] = useState<string>('local_open');
  const [authenticated, setAuthenticated] = useState<boolean>(true);

  const [workspace, setWorkspace] = useState<WorkspaceId>('dashboard');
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
    <div className="flex h-screen w-screen overflow-hidden ui-canvas">
      <Sidebar
        activeWorkspace={workspace}
        onSelectWorkspace={setWorkspace}
        wsStatus={wsStatus}
        serverStatus={serverStatus}
        authMode={authMode}
        onQuickCapture={() => setQuickCaptureOpen(true)}
        onLogout={handleLogout}
        mobileOpen={mobileMenuOpen}
        onToggleMobile={() => setMobileMenuOpen((v) => !v)}
        theme={theme}
        onToggleTheme={toggleTheme}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={handleToggleSidebarCollapsed}
        hideMobileTrigger={true}
      />

      <div className="flex-1 min-w-0 h-screen flex flex-col overflow-hidden">
        <TopBar
          activeWorkspace={workspace}
          onSelectWorkspace={setWorkspace}
          onOpenSearch={() => setWorkspace('search')}
          onQuickCapture={() => setQuickCaptureOpen(true)}
          onToggleMobile={() => setMobileMenuOpen((v) => !v)}
          theme={theme}
          onToggleTheme={toggleTheme}
          enableGlobalShortcut={true}
        />

        <main className="flex-1 min-h-0 min-w-0 overflow-hidden relative">
          {workspace === 'dashboard' && (
            <DashboardView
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
              refreshSignal={refreshSignal}
              liveEvents={liveEvents}
              wsStatus={wsStatus}
              onNotify={notify}
            />
          )}

          {workspace === 'import-export' && (
            <ImportExportView onNotify={notify} onDataMutated={handleDataMutated} />
          )}

          {workspace === 'setup' && (
            <SetupHubView defaultPublicUrl={serverStatus?.public_url} onNotify={notify} />
          )}
        </main>
      </div>

      <QuickCaptureModal
        open={quickCaptureOpen}
        onClose={() => setQuickCaptureOpen(false)}
        onCreated={(mem) => {
          notify('success', 'Memory captured and queued for 384-dim DiskANN embedding.');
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
