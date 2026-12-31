import { getAgentMeta, getNodeTypeStyle } from '../lib/agents';
import { ArrowRight } from 'lucide-react';

interface AgentBadgeProps {
  agent?: string | null;
  size?: 'xs' | 'sm' | 'md';
  showDot?: boolean;
  className?: string;
}

export function AgentBadge({ agent, size = 'sm', showDot = true, className = '' }: AgentBadgeProps) {
  const meta = getAgentMeta(agent);
  const sizeClass =
    size === 'xs'
      ? 'text-[10px] px-1.5 py-0.5 gap-1'
      : size === 'md'
        ? 'text-xs px-2.5 py-1 gap-1.5'
        : 'text-[11px] px-2 py-0.5 gap-1.5';

  return (
    <span
      className={`inline-flex items-center rounded-full border font-medium leading-none tracking-tight whitespace-nowrap ${meta.bg} ${meta.border} ${meta.text} ${sizeClass} ${className}`}
      title={`Agent: ${meta.label}`}
    >
      {showDot && <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${meta.dot}`} />}
      <span>{meta.label}</span>
    </span>
  );
}

interface AgentTrailProps {
  agents: string[];
  size?: 'xs' | 'sm';
  maxVisible?: number;
}

export function AgentTrail({ agents, size = 'xs', maxVisible = 5 }: AgentTrailProps) {
  const unique = agents.filter(Boolean);
  if (unique.length === 0) {
    return <AgentBadge agent="unknown" size={size} />;
  }
  const visible = unique.slice(0, maxVisible);
  const overflow = unique.length - visible.length;

  return (
    <div className="inline-flex flex-wrap items-center gap-1">
      {visible.map((ag, idx) => (
        <span key={`${ag}-${idx}`} className="inline-flex items-center gap-1">
          <AgentBadge agent={ag} size={size} />
          {idx < visible.length - 1 && (
            <ArrowRight className="h-3 w-3 text-slate-600 shrink-0" />
          )}
        </span>
      ))}
      {overflow > 0 && (
        <span className="text-[10px] text-slate-400 px-1.5 py-0.5 rounded-full bg-slate-800/80 border border-slate-700/60">
          +{overflow}
        </span>
      )}
    </div>
  );
}

interface NodeTypeBadgeProps {
  nodeType?: string | null;
  size?: 'xs' | 'sm';
}

export function NodeTypeBadge({ nodeType, size = 'xs' }: NodeTypeBadgeProps) {
  const style = getNodeTypeStyle(nodeType);
  const sizeClass = size === 'xs' ? 'text-[10px] px-1.5 py-0.5' : 'text-[11px] px-2 py-0.5';

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border font-medium uppercase tracking-wider leading-none ${style.bg} ${style.border} ${style.text} ${sizeClass}`}
    >
      <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ backgroundColor: style.color }} />
      {style.label}
    </span>
  );
}
