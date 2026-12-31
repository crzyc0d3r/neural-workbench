import { useState, type FormEvent } from 'react';
import { Brain, Lock, ArrowRight, AlertCircle, Loader2 } from 'lucide-react';
import { api } from '../lib/api';

interface LoginScreenProps {
  onSuccess: () => void;
}

export function LoginScreen({ onSuccess }: LoginScreenProps) {
  const [passcode, setPasscode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    <div className="min-h-screen w-full bg-[#090d16] neural-grid flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl bg-[#111827]/90 backdrop-blur-xl border border-slate-800/90 p-8 shadow-2xl shadow-black/60">
        <div className="flex items-center gap-3 mb-6">
          <div className="h-11 w-11 rounded-xl bg-gradient-to-br from-cyan-500/20 to-indigo-500/20 border border-cyan-400/30 flex items-center justify-center">
            <Brain className="h-6 w-6 text-cyan-300" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-slate-100 tracking-tight">Brain Workbench</h1>
            <p className="text-xs text-slate-400">Secured Neural Memory Server</p>
          </div>
        </div>

        <div className="mb-6 rounded-xl bg-slate-900/80 border border-slate-800 px-3.5 py-2.5 flex items-center gap-2.5 text-xs text-slate-300">
          <Lock className="h-4 w-4 text-amber-400 shrink-0" />
          <span>
            This instance is running in <code className="text-amber-300">secured</code> mode. Enter your admin
            passcode to authenticate.
          </span>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="passcode" className="block text-xs font-medium text-slate-300 mb-1.5">
              Admin Passcode
            </label>
            <input
              id="passcode"
              type="password"
              autoFocus
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder="Enter ADMIN_PASSCODE..."
              className="w-full rounded-xl bg-[#090d16] border border-slate-700/80 focus:border-cyan-400/70 focus:outline-none focus:ring-2 focus:ring-cyan-500/20 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-all"
            />
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-xl bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-300">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full flex items-center justify-center gap-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-slate-950 font-semibold text-sm py-2.5 transition-colors cursor-pointer"
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Unlocking...</span>
              </>
            ) : (
              <>
                <span>Unlock Workbench</span>
                <ArrowRight className="h-4 w-4" />
              </>
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
