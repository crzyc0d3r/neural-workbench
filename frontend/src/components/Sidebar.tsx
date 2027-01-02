import { useEffect } from 'react';
import {
  LayoutDashboard, Search, MessagesSquare, CalendarDays, Network, FolderGit2,
  Workflow, Unplug, FolderSync, ChartNoAxesCombined, Cable, LogOut, X,
  PanelLeftClose, PanelLeftOpen, ChevronRight, type LucideIcon,
} from 'lucide-react';
import type { StatusResponse, WorkspaceId } from '../types/api';
import type { WsStatus } from '../hooks/useBrainSocket';
import { formatNumber, WORKSPACE_META } from '../lib/agents';

export interface SidebarProps {
  activeWorkspace: WorkspaceId;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  wsStatus: WsStatus;
  serverStatus: StatusResponse | null;
  authMode: string;
  onLogout: () => void;
  mobileOpen: boolean;
  onToggleMobile: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
}

export const SIDEBAR_NAV_GROUPS: { label: string; items: [WorkspaceId, LucideIcon][] }[] = [
  { label: 'Overview', items: [['dashboard', LayoutDashboard], ['analytics', ChartNoAxesCombined], ['search', Search]] },
  { label: 'Memory', items: [['threads', MessagesSquare], ['timeline', CalendarDays], ['graph', Network]] },
  { label: 'Build', items: [['projects', FolderGit2], ['workflows', Workflow]] },
  { label: 'Integrations', items: [['connectors', Unplug], ['import-export', FolderSync], ['setup', Cable]] },
];

export function Sidebar({
  activeWorkspace, onSelectWorkspace, wsStatus, serverStatus: server, authMode, onLogout,
  mobileOpen, onToggleMobile, collapsed, onToggleCollapsed,
}: SidebarProps) {
  useEffect(() => {
    if (!mobileOpen) return;
    function escape(e: KeyboardEvent) { if (e.key === 'Escape') onToggleMobile(); }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [mobileOpen, onToggleMobile]);

  const pending = (server?.queue.pending_memories ?? 0) + (server?.queue.pending_nodes ?? 0);
  const status = wsStatus === 'connected' ? 'Connected' : wsStatus === 'connecting' ? 'Connecting' : 'Offline';
  const device = server?.embedding_device?.toUpperCase() ?? 'Brain';
  const info = server ? device + ' · ' + (pending ? formatNumber(pending) + ' queued' : formatNumber(server.counts.memories) + ' memories') : '';
  function panel(mobile: boolean) {
    const rail = !mobile && collapsed;
    function select(id: WorkspaceId) {
      onSelectWorkspace(id);
      if (mobile) onToggleMobile();
    }
    return <div className={'studio-nav' + (rail ? ' rail' : '')}>
      <div className="brand">
        <button type="button" onClick={() => rail ? onToggleCollapsed() : select('dashboard')}
          title={rail ? 'Expand sidebar' : 'Go to Dashboard'} aria-label={rail ? 'Expand sidebar' : 'Go to Dashboard'}>
          <img src="/brain.svg" width={32} height={32} alt="" />
          {!rail && <span>Brain<small>Neural Workbench</small></span>}
        </button>
        {!rail && <button type="button" className="ui-btn-ghost !p-1.5" aria-label={mobile ? 'Close navigation' : 'Collapse sidebar'}
          onClick={mobile ? onToggleMobile : onToggleCollapsed}>
          {mobile ? <X size={18} /> : <PanelLeftClose size={16} />}
        </button>}
      </div>
      <nav aria-label="Main navigation">
        {SIDEBAR_NAV_GROUPS.map(group => <div key={group.label}>
          {!rail && <h2>{group.label}</h2>}
          {group.items.map(([id, Icon]) => <button key={id} type="button"
            aria-current={activeWorkspace === id ? 'page' : undefined} aria-label={WORKSPACE_META[id].title}
            title={rail ? WORKSPACE_META[id].title : undefined} onClick={() => select(id)}>
            <Icon size={17} strokeWidth={1.8} />
            {!rail && WORKSPACE_META[id].title}
          </button>)}
        </div>)}
      </nav>
      <footer>
        <button className="nav-connection" onClick={() => select('analytics')} title={status + ' · ' + info}
          aria-label={'Open analytics, ' + status}>
          <i className={wsStatus} />
          {!rail && <><span>{status}<small>{info}</small></span><ChevronRight size={14} /></>}
        </button>
        {authMode === 'secured' && <button className="ui-btn-ghost !p-2" title="Lock session" aria-label="Lock session" onClick={onLogout}><LogOut size={15} /></button>}
        {rail && <button className="ui-btn-ghost !p-2" title="Show navigation labels" onClick={onToggleCollapsed}><PanelLeftOpen size={17} /></button>}
      </footer>
    </div>;
  }
  return <>
    <aside className="hidden lg:flex h-full shrink-0">{panel(false)}</aside>
    {mobileOpen && <div className="lg:hidden fixed inset-0 z-50 flex">
      <div className="absolute inset-0 bg-slate-950/50" onClick={onToggleMobile} />
      <div className="relative h-full shadow-2xl">{panel(true)}</div>
    </div>}
  </>;
}
