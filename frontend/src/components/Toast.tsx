import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';

export interface ToastItem {
  id: string;
  kind: 'success' | 'error' | 'info';
  message: string;
}

export interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
  if (toasts.length === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2.5 max-w-sm w-full pointer-events-none px-4 sm:px-0">
      {toasts.map((toast) => {
        const icon =
          toast.kind === 'success' ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          ) : toast.kind === 'error' ? (
            <AlertCircle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0" />
          ) : (
            <Info className="h-4 w-4 text-[var(--accent)] shrink-0" />
          );

        const accentBorder =
          toast.kind === 'success'
            ? 'border-emerald-300 dark:border-emerald-500/35'
            : toast.kind === 'error'
              ? 'border-rose-300 dark:border-rose-500/40'
              : 'border-[var(--border-strong)]';

        return (
          <div
            key={toast.id}
            style={{ boxShadow: 'var(--shadow-float)' }}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-xl bg-[var(--bg-elevated)] border ${accentBorder} px-3.5 py-3 text-sm text-[var(--text-primary)]`}
          >
            <div className="mt-0.5">{icon}</div>
            <div className="flex-1 leading-snug text-[13px]">{toast.message}</div>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer p-0.5 rounded"
              aria-label="Dismiss notification"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
