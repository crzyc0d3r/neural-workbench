import { useState } from 'react';
import {
  Brain,
  LayoutDashboard,
  Search,
  MessagesSquare,
  CalendarDays,
  Network,
  FolderGit2,
  Workflow,
  Mail,
  FolderSync,
  BarChart3,
  Plug,
  Plus,
  Cpu,
  LogOut,
  Menu,
  X,
  Sun,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import type { StatusResponse, WorkspaceId } from '../types/api';
import type { WsStatus } from '../hooks/useBrainSocket';
import { formatNumber } from '../lib/agents';
import { useTheme, type ThemeMode } from '../lib/theme';

export interface SidebarProps {
  activeWorkspace: WorkspaceId;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  wsStatus: WsStatus;
  serverStatus: StatusResponse | null;
  authMode: string;
  onQuickCapture: () => void;
  onLogout?: () => void;
  mobileOpen: boolean;
  onToggleMobile: () => void;
  // Optional props for N6_APP_MERGE (gracefully self-managed when omitted)
  theme?: ThemeMode;
  onToggleTheme?: () => void;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  hideMobileTrigger?: boolean;
}

interface NavGroup {
  label: string;
  items: Array<{
    id: WorkspaceId;
    label: string;
    icon: typeof Network;
  }>;
}

export const SIDEBAR_NAV_GROUPS: NavGroup[] = [
  {
    label: 'Overview',
    items: [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'search', label: 'Search', icon: Search },
    ],
  },
  {
    label: 'Memory',
    items: [
      { id: 'threads', label: 'Conversations', icon: MessagesSquare },
      { id: 'timeline', label: 'Timeline', icon: CalendarDays },
      { id: 'graph', label: 'Knowledge Graph', icon: Network },
    ],
  },
  {
    label: 'Build & Automate',
    items: [
      { id: 'projects', label: 'Workspaces & Code', icon: FolderGit2 },
      { id: 'workflows', label: 'Workflows & Agents', icon: Workflow },
    ],
  },
  {
    label: 'Integrations',
    items: [
      { id: 'connectors', label: 'Email & Connectors', icon: Mail },
      { id: 'import-export', label: 'Import & Backup', icon: FolderSync },
      { id: 'analytics', label: 'Analytics', icon: BarChart3 },
      { id: 'setup', label: 'Agent Setup', icon: Plug },
    ],
  },
];

const RAIL_STORAGE_KEY = 'brain_sidebar_collapsed';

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
  theme: controlledTheme,
  onToggleTheme: controlledToggleTheme,
  collapsed: controlledCollapsed,
  onToggleCollapsed: controlledToggleCollapsed,
  hideMobileTrigger = false,
}: SidebarProps) {
  const internalTheme = useTheme();
  const activeTheme = controlledTheme ?? internalTheme.theme;
  const handleToggleTheme = controlledToggleTheme ?? internalTheme.toggleTheme;

  const [internalCollapsed, setInternalCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(RAIL_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const isCollapsed = controlledCollapsed ?? internalCollapsed;
  const handleToggleCollapsed = () => {
    if (controlledToggleCollapsed) {
      controlledToggleCollapsed();
      return;
    }
    setInternalCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(RAIL_STORAGE_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const pendingTotal =
    (serverStatus?.queue.pending_memories ?? 0) + (serverStatus?.queue.pending_nodes ?? 0);
  const totalMemories = serverStatus?.counts.memories ?? 0;
  const activeDevice = (serverStatus?.embedding_device || 'cpu').toUpperCase();
  const isGpu =
    activeDevice === 'CUDA' || activeDevice === 'METAL' || activeDevice === 'GPU';

  const wsDot =
    wsStatus === 'connected'
      ? { color: 'bg-emerald-500', label: 'Live', pulse: true }
      : wsStatus === 'connecting'
        ? { color: 'bg-amber-500', label: 'Syncing', pulse: true }
        : { color: 'bg-rose-500', label: 'Offline', pulse: false };

  const renderSidebarBody = (inMobileDrawer: boolean) => {
    const rail = !inMobileDrawer && isCollapsed;

    return (
      <div
        className={`flex flex-col h-full overflow-hidden bg-[var(--bg-sidebar)] border-r border-[var(--border-subtle)] select-none transition-[width] duration-200 ${
          rail ? 'w-16' : 'w-64'
        } shrink-0`}
      >
        {/* Brand & Collapse Header */}
        <div
          className={`flex items-center ${
            rail ? 'justify-center px-2' : 'justify-between px-4'
          } h-14 border-b border-[var(--border-subtle)] shrink-0`}
        >
          <button
            type="button"
            onClick={() => {
              if (rail) handleToggleCollapsed();
              else onSelectWorkspace('dashboard');
            }}
            className="flex items-center gap-2.5 min-w-0 cursor-pointer text-left"
            title={rail ? 'Expand sidebar' : 'Go to Dashboard'}
          >
            <div className="h-8 w-8 rounded-lg bg-[var(--accent)] text-white flex items-center justify-center shadow-xs shrink-0">
              <Brain className="h-4 w-4" />
            </div>
            {!rail && (
              <div className="min-w-0">
                <div className="text-sm font-semibold text-[var(--text-primary)] tracking-tight leading-none">
                  Brain
                </div>
                <div className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                  Memory Studio
                </div>
              </div>
            )}
          </button>

          {inMobileDrawer ? (
            <button
              type="button"
              onClick={onToggleMobile}
              className="ui-btn-ghost !p-1.5"
              aria-label="Close navigation"
            >
              <X className="h-4 w-4" />
            </button>
          ) : (
            !rail && (
              <button
                type="button"
                onClick={handleToggleCollapsed}
                className="hidden lg:inline-flex ui-btn-ghost !p-1.5"
                title="Collapse sidebar"
                aria-label="Collapse sidebar"
              >
                <PanelLeftClose className="h-4 w-4" />
              </button>
            )
          )}
        </div>

        {/* Primary Quick Capture CTA */}
        <div className={`px-3 pt-3 pb-1 shrink-0 ${rail ? 'flex justify-center' : ''}`}>
          <button
            type="button"
            onClick={() => {
              onQuickCapture();
              if (inMobileDrawer) onToggleMobile();
            }}
            title="New Note / Quick Capture"
            className={`ui-btn-primary ${
              rail ? '!w-10 !h-9 !p-0' : 'w-full !py-2'
            }`}
          >
            <Plus className="h-4 w-4 shrink-0" />
            {!rail && <span>New Note</span>}
          </button>
        </div>

        {/* Grouped Navigation */}
        <nav className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-2.5 space-y-4">
          {SIDEBAR_NAV_GROUPS.map((group) => (
            <div key={group.label} className="space-y-0.5">
              {!rail && (
                <div className="px-2.5 pb-1 ui-section-title">
                  {group.label}
                </div>
              )}
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = activeWorkspace === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={rail ? `${group.label}: ${item.label}` : undefined}
                    onClick={() => {
                      onSelectWorkspace(item.id);
                      if (inMobileDrawer) onToggleMobile();
                    }}
                    className={`w-full flex items-center ${
                      rail ? 'justify-center px-0 py-2.5' : 'gap-2.5 px-2.5 py-2'
                    } rounded-lg text-[13.5px] font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        active ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'
                      }`}
                    />
                    {!rail && <span className="truncate flex-1 text-left">{item.label}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* Footer: Clean Status Pill + Theme Switcher + Expand/Lock */}
        <div
          className={`border-t border-[var(--border-subtle)] overflow-hidden shrink-0 ${
            rail ? 'px-2 py-2.5' : 'p-3 space-y-2.5'
          }`}
        >
          {rail ? (
            <div className="flex flex-col items-center justify-center gap-1.5 w-full">
              <div
                className="h-8 w-8 rounded-lg flex items-center justify-center bg-[var(--bg-subtle)] border border-[var(--border-subtle)]"
                title={`${wsDot.label} · ${activeDevice} · ${formatNumber(totalMemories)} memories`}
              >
                <span className="relative flex h-2.5 w-2.5">
                  {wsDot.pulse && (
                    <span
                      className={`ws-pulse-ring absolute inline-flex h-full w-full rounded-full ${wsDot.color}`}
                    />
                  )}
                  <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${wsDot.color}`} />
                </span>
              </div>

              <button
                type="button"
                onClick={handleToggleTheme}
                className="inline-flex items-center justify-center h-8 w-8 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
                title="Switch theme"
                aria-label="Switch theme"
              >
                {activeTheme === 'dark' ? (
                  <Sun className="h-4 w-4 shrink-0" />
                ) : (
                  <Moon className="h-4 w-4 shrink-0" />
                )}
              </button>

              <button
                type="button"
                onClick={handleToggleCollapsed}
                className="inline-flex items-center justify-center h-8 w-8 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
                title="Expand sidebar"
                aria-label="Expand sidebar"
              >
                <PanelLeftOpen className="h-4 w-4 shrink-0" />
              </button>
            </div>
          ) : (
            <>
              {/* Compact Status Pill */}
              <div
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-xs overflow-hidden"
                title={`WebSocket: ${wsStatus} · Engine: ${serverStatus?.embedding_model || 'local'} (${activeDevice})`}
              >
                <div className="flex items-center gap-1.5 min-w-0 overflow-hidden">
                  <span className="relative flex h-2 w-2 shrink-0">
                    {wsDot.pulse && (
                      <span
                        className={`ws-pulse-ring absolute inline-flex h-full w-full rounded-full ${wsDot.color}`}
                      />
                    )}
                    <span className={`relative inline-flex rounded-full h-2 w-2 ${wsDot.color}`} />
                  </span>
                  <span className="font-medium text-[var(--text-primary)] shrink-0">
                    {wsDot.label}
                  </span>
                  <span className="text-[var(--text-muted)] shrink-0">·</span>
                  <span
                    className={`inline-flex items-center gap-1 font-mono text-[11px] truncate ${
                      isGpu
                        ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    <Cpu className="h-3 w-3 shrink-0" />
                    <span className="truncate">{activeDevice}</span>
                  </span>
                </div>

                <span className="text-[11px] text-[var(--text-muted)] font-medium shrink-0">
                  {pendingTotal > 0
                    ? `${formatNumber(pendingTotal)} q`
                    : `${formatNumber(totalMemories)} mem`}
                </span>
              </div>

              {/* Theme Switcher & Lock Row */}
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex-1 grid grid-cols-2 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] p-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (activeTheme !== 'light') handleToggleTheme();
                    }}
                    className={`inline-flex items-center justify-center gap-1.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                      activeTheme === 'light'
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Sun className="h-3.5 w-3.5" />
                    <span>Light</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (activeTheme !== 'dark') handleToggleTheme();
                    }}
                    className={`inline-flex items-center justify-center gap-1.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                      activeTheme === 'dark'
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Moon className="h-3.5 w-3.5" />
                    <span>Dark</span>
                  </button>
                </div>

                {authMode === 'secured' && onLogout && (
                  <button
                    type="button"
                    onClick={onLogout}
                    className="ui-btn-ghost !p-2 hover:!text-[var(--danger)]"
                    title="Lock session"
                  >
                    <LogOut className="h-4 w-4" />
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden lg:flex h-screen shrink-0">{renderSidebarBody(false)}</aside>

      {/* Fallback mobile menu button when TopBar is not mounted */}
      {!hideMobileTrigger && (
        <button
          type="button"
          onClick={onToggleMobile}
          className="lg:hidden fixed top-3 left-3 z-40 ui-btn-secondary !p-2"
          aria-label="Open navigation menu"
        >
          <Menu className="h-4 w-4" />
        </button>
      )}

      {/* Mobile / Tablet responsive drawer */}
      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex">
          <div
            className="fixed inset-0 bg-slate-900/40 dark:bg-black/65 backdrop-blur-xs transition-opacity"
            onClick={onToggleMobile}
          />
          <div className="relative z-10 h-full shadow-2xl">{renderSidebarBody(true)}</div>
        </div>
      )}
    </>
  );
}
