import { useEffect, type ReactNode } from 'react';
import { Menu, Search, Sun, Moon, Plus, ChevronRight } from 'lucide-react';
import type { WorkspaceId } from '../types/api';
import { WORKSPACE_META } from '../lib/agents';
import { useTheme, type ThemeMode } from '../lib/theme';

export interface TopBarProps {
  activeWorkspace: WorkspaceId;
  onSelectWorkspace?: (ws: WorkspaceId) => void;
  onOpenSearch?: () => void;
  onQuickCapture: () => void;
  onToggleMobile: () => void;
  theme?: ThemeMode;
  onToggleTheme?: () => void;
  title?: string;
  subtitle?: string;
  actions?: ReactNode;
  enableGlobalShortcut?: boolean;
}

export function TopBar({
  activeWorkspace,
  onSelectWorkspace,
  onOpenSearch,
  onQuickCapture,
  onToggleMobile,
  theme: controlledTheme,
  onToggleTheme: controlledToggleTheme,
  title,
  subtitle,
  actions,
  enableGlobalShortcut = true,
}: TopBarProps) {
  const internalTheme = useTheme();
  const activeTheme = controlledTheme ?? internalTheme.theme;
  const handleToggleTheme = controlledToggleTheme ?? internalTheme.toggleTheme;

  const meta = WORKSPACE_META[activeWorkspace] || {
    group: 'Overview',
    title: 'Workspace',
    subtitle: '',
  };

  const triggerSearch = () => {
    if (onOpenSearch) {
      onOpenSearch();
    } else if (onSelectWorkspace) {
      onSelectWorkspace('search');
    }
  };

  useEffect(() => {
    if (!enableGlobalShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        triggerSearch();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <header className="sticky top-0 z-30 h-14 shrink-0 bg-[var(--bg-surface)]/92 backdrop-blur-md border-b border-[var(--border-subtle)] px-4 lg:px-6 flex items-center justify-between gap-3">
      {/* Left: Mobile Drawer Trigger + Breadcrumb / Title */}
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onToggleMobile}
          className="lg:hidden ui-btn-ghost !p-2 -ml-1.5"
          aria-label="Open navigation menu"
        >
          <Menu className="h-4 w-4" />
        </button>

        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
            <span className="hidden sm:inline font-medium">{meta.group}</span>
            <ChevronRight className="hidden sm:inline h-3.5 w-3.5 opacity-60 shrink-0" />
            <h1 className="text-sm font-semibold text-[var(--text-primary)] truncate">
              {title || meta.title}
            </h1>
          </div>
          {(subtitle ?? meta.subtitle) && (
            <p className="hidden md:block text-xs text-[var(--text-muted)] truncate">
              {subtitle ?? meta.subtitle}
            </p>
          )}
        </div>
      </div>

      {/* Right: Quick Search (⌘K), Optional View Actions, Theme Switch, + New Note */}
      <div className="flex items-center gap-2 shrink-0">
        {activeWorkspace !== 'search' && (onOpenSearch || onSelectWorkspace) && (
          <button
            type="button"
            onClick={triggerSearch}
            className="ui-btn-secondary !py-1.5 !px-2.5 sm:!px-3 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            title="Jump to Hybrid Search (⌘K)"
          >
            <Search className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline text-xs font-normal mr-1.5">
              Search memories & code...
            </span>
            <kbd className="hidden sm:inline-flex ui-kbd">⌘K</kbd>
          </button>
        )}

        {actions}

        <button
          type="button"
          onClick={handleToggleTheme}
          className="ui-btn-secondary !p-2"
          title={
            activeTheme === 'dark'
              ? 'Switch to Crisp Daylight (Light)'
              : 'Switch to Refined Graphite (Dark)'
          }
          aria-label="Toggle color theme"
        >
          {activeTheme === 'dark' ? (
            <Sun className="h-4 w-4 text-amber-400" />
          ) : (
            <Moon className="h-4 w-4 text-[var(--text-secondary)]" />
          )}
        </button>

        <button
          type="button"
          onClick={onQuickCapture}
          className="ui-btn-primary !py-1.5 !px-3"
        >
          <Plus className="h-4 w-4 shrink-0" />
          <span className="hidden sm:inline">New Note</span>
        </button>
      </div>
    </header>
  );
}
