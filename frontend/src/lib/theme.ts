import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'brain_theme_mode';
export const THEME_CHANGE_EVENT = 'brain-theme-change';

export function getStoredTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'dark' || stored === 'light') {
      return stored;
    }
  } catch {
    // ignore localStorage access errors
  }
  return 'light';
}

export function applyTheme(theme: ThemeMode): void {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.classList.toggle('dark', theme === 'dark');
    root.style.colorScheme = theme;
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent<ThemeMode>(THEME_CHANGE_EVENT, { detail: theme }));
  }
}

export interface CanvasThemePalette {
  canvasBg: string;
  surfaceBg: string;
  borderSubtle: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  edgeDefault: string;
  edgeHighlight: string;
  edgeDim: string;
  edgeLabelBg: string;
  edgeLabelBorder: string;
  edgeLabelText: string;
  nodeRingDefault: string;
  nodeRingActive: string;
}

export function getCanvasThemePalette(theme: ThemeMode): CanvasThemePalette {
  if (theme === 'dark') {
    return {
      canvasBg: '#0c0d10',
      surfaceBg: '#14161b',
      borderSubtle: '#262a34',
      textPrimary: '#f4f4f6',
      textSecondary: '#cbd5e1',
      textMuted: '#717888',
      accent: '#6366f1',
      edgeDefault: 'rgba(161, 167, 181, 0.24)',
      edgeHighlight: 'rgba(129, 140, 248, 0.85)',
      edgeDim: 'rgba(113, 120, 136, 0.08)',
      edgeLabelBg: 'rgba(20, 22, 27, 0.92)',
      edgeLabelBorder: 'rgba(129, 140, 248, 0.4)',
      edgeLabelText: '#e0e7ff',
      nodeRingDefault: '#0c0d10',
      nodeRingActive: '#ffffff',
    };
  }
  return {
    canvasBg: '#f8fafc',
    surfaceBg: '#ffffff',
    borderSubtle: '#e2e8f0',
    textPrimary: '#0f172a',
    textSecondary: '#334155',
    textMuted: '#64748b',
    accent: '#4f46e5',
    edgeDefault: 'rgba(100, 116, 139, 0.28)',
    edgeHighlight: 'rgba(79, 70, 229, 0.82)',
    edgeDim: 'rgba(148, 163, 184, 0.14)',
    edgeLabelBg: 'rgba(255, 255, 255, 0.95)',
    edgeLabelBorder: 'rgba(79, 70, 229, 0.32)',
    edgeLabelText: '#3730a3',
    nodeRingDefault: '#ffffff',
    nodeRingActive: '#0f172a',
  };
}

// Apply stored theme (Crisp Daylight default) immediately at module load to prevent flash
if (typeof document !== 'undefined') {
  applyTheme(getStoredTheme());
}

export function useTheme() {
  const [theme, setThemeState] = useState<ThemeMode>(() => getStoredTheme());

  useEffect(() => {
    const handleCustomChange = (e: Event) => {
      const next = (e as CustomEvent<ThemeMode>).detail;
      if (next === 'light' || next === 'dark') {
        setThemeState(next);
      }
    };
    const handleStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY && (e.newValue === 'light' || e.newValue === 'dark')) {
        setThemeState(e.newValue);
        if (typeof document !== 'undefined') {
          document.documentElement.dataset.theme = e.newValue;
          document.documentElement.classList.toggle('dark', e.newValue === 'dark');
          document.documentElement.style.colorScheme = e.newValue;
        }
      }
    };

    window.addEventListener(THEME_CHANGE_EVENT, handleCustomChange);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(THEME_CHANGE_EVENT, handleCustomChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const setTheme = useCallback((next: ThemeMode) => {
    setThemeState(next);
    applyTheme(next);
  }, []);

  const toggleTheme = useCallback(() => {
    const next: ThemeMode = getStoredTheme() === 'dark' ? 'light' : 'dark';
    setThemeState(next);
    applyTheme(next);
  }, []);

  return {
    theme,
    isDark: theme === 'dark',
    setTheme,
    toggleTheme,
    palette: getCanvasThemePalette(theme),
  };
}
