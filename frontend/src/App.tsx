import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api, setAuthToken, setOnUnauthorized } from './lib/api';
import { useBrainSocket } from './hooks/useBrainSocket';
import type { ActivityEventDto, StatusResponse, WorkspaceId } from './types/api';
import { Sidebar } from './components/Sidebar';
import { LoginScreen } from './components/LoginScreen';
import { QuickCaptureModal } from './components/QuickCaptureModal';
import { ToastStack, type ToastItem } from './components/Toast';
import { GraphView } from './views/GraphView';
import { TimelineView } from './views/TimelineView';
import { ThreadsView } from './views/ThreadsView';
import { SearchView } from './views/SearchView';
import { ProjectsView } from './views/ProjectsView';
import { ConnectorsView } from './views/ConnectorsView';
import { AnalyticsView } from './views/AnalyticsView';
import { ImportExportView } from './views/ImportExportView';
import { SetupHubView } from './views/SetupHubView';

export function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authMode, setAuthMode] = useState<string>('local_open');
  const [authenticated, setAuthenticated] = useState<boolean>(true);

  const [workspace, setWorkspace] = useState<WorkspaceId>('graph');
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [serverStatus, setServerStatus] = useState<StatusResponse | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const wsStatusTimerRef = useRef<number | null>(null);
  const wsViewTimerRef = useRef<number | null>(null);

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
      setAuthMode(me.auth_mode || 'local_open');
      setAuthenticated(me.auth_mode === 'secured' ? Boolean(me.authenticated) : true);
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
      setAuthMode('secured');
      setAuthenticated(false);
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

      // Live-refresh active views (Threads, Timeline, Graph, Projects, Connectors, Analytics)
      // on real data mutations without jittering on background memory_embedded ticks.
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
      <div className="min-h-screen w-full bg-[#090d16] flex items-center justify-center gap-2.5 text-xs text-slate-400">
        <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
        <span>Connecting to Brain Neural Memory Server...</span>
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
    <div className="flex h-screen w-screen overflow-hidden bg-[#090d16] text-slate-100">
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
      />

      <main className="flex-1 min-w-0 h-screen overflow-hidden relative">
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
