import { useState, type FormEvent } from 'react';
import { Brain, Lock, ArrowRight, AlertCircle, Loader2, Sun, Moon } from 'lucide-react';
import { api } from '../lib/api';
import { useTheme } from '../lib/theme';

export interface LoginScreenProps {
  onSuccess: () => void;
}

export function LoginScreen({ onSuccess }: LoginScreenProps) {
  const [passcode, setPasscode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { theme, toggleTheme } = useTheme();

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!passcode.trim()) {
      setError('Enter your admin passcode to unlock Brain.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await api.login(passcode.trim());
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid passcode');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen w-full ui-canvas neural-grid flex items-center justify-center p-6 relative">
      <button
        type="button"
        onClick={toggleTheme}
        className="ui-btn-secondary absolute top-5 right-5"
        title={theme === 'dark' ? 'Switch to Crisp Daylight' : 'Switch to Refined Graphite'}
      >
        {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        <span>{theme === 'dark' ? 'Daylight' : 'Graphite'}</span>
      </button>

      <div
        className="w-full max-w-md ui-card p-8"
        style={{ boxShadow: 'var(--shadow-float)' }}
      >
        <div className="flex items-center gap-3.5 mb-6">
          <div className="h-11 w-11 rounded-xl bg-[var(--accent-soft)] border border-[var(--accent-border)] flex items-center justify-center">
            <Brain className="h-6 w-6 text-[var(--accent)]" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-[var(--text-primary)] tracking-tight">
              Brain Workspace
            </h1>
            <p className="text-xs text-[var(--text-muted)]">
              Unified Cross-Agent Memory & Code Studio
            </p>
          </div>
        </div>

        <div className="mb-6 ui-subtle px-3.5 py-2.5 flex items-center gap-2.5 text-xs text-[var(--text-secondary)]">
          <Lock className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
          <span>
            Running in <code className="font-mono font-medium text-[var(--text-primary)]">secured</code>{' '}
            mode. Enter your admin passcode to sign in.
          </span>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="passcode" className="ui-label">
              Admin Passcode
            </label>
            <input
              id="passcode"
              type="password"
              autoFocus
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder="Enter ADMIN_PASSCODE..."
              className="ui-input"
            />
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-lg bg-[var(--danger-soft)] border border-[var(--danger-border)] px-3 py-2 text-xs text-[var(--danger)]">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="ui-btn-primary w-full !py-2.5 !text-sm"
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Signing in...</span>
              </>
            ) : (
              <>
                <span>Unlock Workspace</span>
                <ArrowRight className="h-4 w-4" />
              </>
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
