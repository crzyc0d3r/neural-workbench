import {
  Brain,
  Network,
  CalendarDays,
  MessagesSquare,
  Search,
  BarChart3,
  FolderSync,
  FolderGit2,
  Inbox,
  Plug,
  Plus,
  Cpu,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import type { StatusResponse, WorkspaceId } from '../types/api';
import type { WsStatus } from '../hooks/useBrainSocket';
import { formatNumber } from '../lib/agents';

interface SidebarProps {
  activeWorkspace: WorkspaceId;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  wsStatus: WsStatus;
  serverStatus: StatusResponse | null;
  authMode: string;
  onQuickCapture: () => void;
  onLogout?: () => void;
  mobileOpen: boolean;
  onToggleMobile: () => void;
}

const NAV_ITEMS: Array<{
  id: WorkspaceId;
  label: string;
  description: string;
  icon: typeof Network;
}> = [
  { id: 'graph', label: 'Knowledge Graph', description: 'Force-directed entity web', icon: Network },
  { id: 'timeline', label: 'Calendar & Timeline', description: 'Heatmap & daily trace', icon: CalendarDays },
  { id: 'threads', label: 'Threads & Handoff', description: 'Rolling briefs & turns', icon: MessagesSquare },
  { id: 'search', label: 'Hybrid Search', description: 'DiskANN + FTS + Graph', icon: Search },
  { id: 'projects', label: 'Projects & Agents', description: 'Workspaces, code & DAG runs', icon: FolderGit2 },
  { id: 'connectors', label: 'Connectors & Ingest', description: 'Email, Plaud & MCP sync', icon: Inbox },
  { id: 'analytics', label: 'Analytics & Live', description: 'Telemetry & WS stream', icon: BarChart3 },
  { id: 'import-export', label: 'Import & Backup', description: 'ChatGPT, Claude, Grok', icon: FolderSync },
  { id: 'setup', label: 'Agent Setup Hub', description: '9 MCP clients & keys', icon: Plug },
];

export function Sidebar({
  activeWorkspace,
  onSelectWorkspace,
  wsStatus,
  serverStatus,
  authMode,
  onQuickCapture,
  onLogout,
  mobileOpen,
  onToggleMobile,
}: SidebarProps) {
  const pendingTotal =
    (serverStatus?.queue.pending_memories ?? 0) + (serverStatus?.queue.pending_nodes ?? 0);
  const readyMemories = serverStatus?.queue.ready_memories ?? 0;
  const failedMemories = serverStatus?.queue.failed_memories ?? 0;
  const activeDevice = (serverStatus?.embedding_device || 'cpu').toLowerCase();
  const isGpu = activeDevice === 'cuda' || activeDevice === 'metal' || activeDevice === 'gpu';

  const wsIndicator =
    wsStatus === 'connected'
      ? { color: 'bg-emerald-400', label: 'Live WS', text: 'text-emerald-300', pulse: true }
      : wsStatus === 'connecting'
        ? { color: 'bg-amber-400', label: 'Connecting', text: 'text-amber-300', pulse: true }
        : { color: 'bg-rose-400', label: 'Offline', text: 'text-rose-300', pulse: false };

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[#0c111d] border-r border-slate-800/80 w-64 shrink-0 select-none">
      {/* Brand header */}
      <div className="px-4 pt-4 pb-3 border-b border-slate-800/70">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-cyan-500/20 via-indigo-500/20 to-violet-500/20 border border-cyan-400/30 flex items-center justify-center shadow-inner shadow-cyan-500/10">
              <Brain className="h-5 w-5 text-cyan-300" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-100 tracking-tight leading-tight">
                Brain
              </div>
              <div className="text-[10px] font-medium uppercase tracking-widest text-slate-400">
                Neural Workbench
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onToggleMobile}
            className="lg:hidden p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800"
            aria-label="Close sidebar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Live WS + Embedding Status Strip */}
        <div className="mt-3 flex items-center gap-2">
          <div className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-[#090d16] border border-slate-800/90 text-[11px]">
            <span className="relative flex h-2 w-2">
              {wsIndicator.pulse && (
                <span
                  className={`ws-pulse-ring absolute inline-flex h-full w-full rounded-full ${wsIndicator.color}`}
                />
              )}
              <span className={`relative inline-flex rounded-full h-2 w-2 ${wsIndicator.color}`} />
            </span>
            <span className={`font-medium ${wsIndicator.text}`}>{wsIndicator.label}</span>
          </div>

          <div
            className="flex-1 flex items-center justify-between gap-1 px-2 py-1 rounded-lg bg-[#090d16] border border-slate-800/90 text-[11px]"
            title={`Embeddings: ${readyMemories} ready, ${pendingTotal} queued, ${failedMemories} failed (${serverStatus?.embedding_model || 'bge-small'})`}
          >
            <span className="inline-flex items-center gap-1 text-slate-400 truncate">
              <Cpu className={`h-3 w-3 shrink-0 ${isGpu ? 'text-emerald-400' : 'text-cyan-400'}`} />
              {pendingTotal > 0 ? (
                <span className="truncate">
                  <span className="text-slate-300">{formatNumber(readyMemories)}</span>
                  <span className="text-slate-600 mx-0.5">·</span>
                  <span className="text-amber-300 font-medium">{formatNumber(pendingTotal)} q</span>
                </span>
              ) : failedMemories > 0 ? (
                <span className="text-rose-300 font-medium">{failedMemories} err</span>
              ) : (
                <span className="text-slate-300">{formatNumber(readyMemories)} vec</span>
              )}
            </span>
          </div>
        </div>

        {/* Quick Capture CTA */}
        <button
          type="button"
          onClick={() => {
            onQuickCapture();
            if (mobileOpen) onToggleMobile();
          }}
          className="mt-3 w-full flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-cyan-500/20 to-indigo-500/20 hover:from-cyan-500/30 hover:to-indigo-500/30 border border-cyan-400/35 px-3 py-2 text-xs font-semibold text-cyan-100 transition-all shadow-sm shadow-cyan-500/5 cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5 text-cyan-300" />
          <span>New Memory / Capture</span>
        </button>
      </div>

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-1">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeWorkspace === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onSelectWorkspace(item.id);
                if (mobileOpen) onToggleMobile();
              }}
              className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-left transition-all cursor-pointer border ${
                active
                  ? 'bg-slate-800/80 border-cyan-500/30 text-slate-50 shadow-sm'
                  : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
              }`}
            >
              <Icon
                className={`h-4 w-4 shrink-0 ${active ? 'text-cyan-300' : 'text-slate-500'}`}
              />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium truncate">{item.label}</div>
                <div className="text-[10px] text-slate-500 truncate">{item.description}</div>
              </div>
              {active && <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 shrink-0" />}
            </button>
          );
        })}
      </nav>

      {/* Footer telemetry */}
      <div className="px-3.5 py-3 border-t border-slate-800/70 bg-[#090d16]/50 space-y-2">
        {serverStatus && (
          <div className="grid grid-cols-3 gap-1.5 text-center">
            <div className="rounded-lg bg-[#111827] border border-slate-800/80 py-1.5 px-1">
              <div className="text-xs font-semibold text-slate-100">
                {formatNumber(serverStatus.counts.memories)}
              </div>
              <div className="text-[9px] uppercase tracking-wider text-slate-500">Memories</div>
            </div>
            <div className="rounded-lg bg-[#111827] border border-slate-800/80 py-1.5 px-1">
              <div className="text-xs font-semibold text-slate-100">
                {formatNumber(serverStatus.counts.threads)}
              </div>
              <div className="text-[9px] uppercase tracking-wider text-slate-500">Threads</div>
            </div>
            <div className="rounded-lg bg-[#111827] border border-slate-800/80 py-1.5 px-1">
              <div className="text-xs font-semibold text-slate-100">
                {formatNumber(serverStatus.counts.nodes)}
              </div>
              <div className="text-[9px] uppercase tracking-wider text-slate-500">Nodes</div>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between text-[10px] text-slate-500 px-0.5">
          <span className="truncate font-mono" title={serverStatus?.embedding_model || 'local'}>
            {serverStatus?.embedding_provider || 'local'} ·{' '}
            <span className={isGpu ? 'text-emerald-400 font-semibold' : ''}>
              {activeDevice.toUpperCase()}
            </span>{' '}
            · DiskANN
          </span>
          {authMode === 'secured' && onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="inline-flex items-center gap-1 text-slate-400 hover:text-rose-300 transition-colors cursor-pointer"
              title="Lock session"
            >
              <LogOut className="h-3 w-3" />
              <span>Lock</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden lg:flex h-screen shrink-0">{sidebarContent}</aside>

      {/* Mobile top bar toggle button */}
      <button
        type="button"
        onClick={onToggleMobile}
        className="lg:hidden fixed top-3 left-3 z-40 p-2 rounded-xl bg-[#111827]/95 border border-slate-800 text-slate-200 shadow-lg"
        aria-label="Open menu"
      >
        <Menu className="h-4 w-4" />
      </button>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex">
          <div className="fixed inset-0 bg-black/70 backdrop-blur-xs" onClick={onToggleMobile} />
          <div className="relative z-10 h-full">{sidebarContent}</div>
        </div>
      )}
    </>
  );
}
