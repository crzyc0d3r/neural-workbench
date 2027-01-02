import { useEffect } from 'react';
import { Menu, Search, Sun, Moon, Plus } from 'lucide-react';
import type { ThemeMode } from '../lib/theme';

interface TopBarProps {
  onOpenSearch: () => void;
  onQuickCapture: () => void;
  onToggleMobile: () => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
}

export function TopBar({ onOpenSearch, onQuickCapture, onToggleMobile, theme, onToggleTheme }: TopBarProps) {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenSearch();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onOpenSearch]);
  return <header className="studio-bar">
    <button className="ui-btn-ghost lg:hidden !p-1.5 -ml-1" onClick={onToggleMobile} aria-label="Open navigation menu">
      <Menu size={18} />
    </button>
    <button className="studio-search" onClick={onOpenSearch} aria-label="Search memories">
      <Search size={16} />
      <span className="hidden sm:inline">Search memories</span>
      <span className="sm:hidden">Search</span>
      <kbd className="ui-kbd hidden sm:inline-flex">{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
    </button>
    <button onClick={onToggleTheme} className="ui-btn-ghost !p-2" aria-label="Toggle color theme"
      title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
      {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
    </button>
    <button className="ui-btn-primary shrink-0" aria-label="New note" onClick={onQuickCapture}>
      <Plus size={16} /><span className="hidden min-[380px]:inline">New note</span>
    </button>
  </header>;
}
