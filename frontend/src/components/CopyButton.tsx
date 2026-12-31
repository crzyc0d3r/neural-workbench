import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

export interface CopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  size?: 'xs' | 'sm' | 'md';
  variant?: 'subtle' | 'primary';
  className?: string;
  onCopied?: () => void;
}

export function CopyButton({
  text,
  label = 'Copy',
  copiedLabel = 'Copied',
  size = 'sm',
  variant = 'subtle',
  className = '',
  onCopied,
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const el = document.createElement('textarea');
      el.value = text;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      document.body.removeChild(el);
    }
    setCopied(true);
    onCopied?.();
    window.setTimeout(() => setCopied(false), 1800);
  };

  const sizeClass =
    size === 'xs'
      ? '!px-2.5 !py-1 !text-xs gap-1'
      : size === 'md'
        ? '!px-3.5 !py-2 !text-sm gap-2'
        : '!px-3 !py-1.5 !text-xs gap-1.5';

  const baseVariant = variant === 'primary' ? 'ui-btn-primary' : 'ui-btn-secondary';

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`${baseVariant} ${sizeClass} ${className}`}
    >
      {copied ? (
        <>
          <Check
            className={`h-3.5 w-3.5 ${
              variant === 'primary' ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'
            }`}
          />
          <span
            className={
              variant === 'primary' ? 'text-white' : 'text-emerald-700 dark:text-emerald-300'
            }
          >
            {copiedLabel}
          </span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5" />
          {label && <span>{label}</span>}
        </>
      )}
    </button>
  );
}
