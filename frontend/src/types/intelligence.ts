export type AnalysisMode = 'overview' | 'context' | 'impact' | 'dependencies' | 'trace' | 'changes' | 'flows';

export interface AnalysisQuery {
  mode: AnalysisMode;
  node_id?: string;
  query?: string;
  base_id?: string;
  file_path?: string;
  target_id?: string;
  community?: number;
  depth?: number;
  limit?: number;
}

export interface CodeNode {
  id: string;
  file: string;
  name: string;
  path: string;
  kind: string;
  signature: string;
  line: number | null;
  language: string;
  change: 'added' | 'modified' | 'deleted' | 'proposed' | null;
  media: boolean;
  test: boolean;
  community: number;
  incoming: number;
  outgoing: number;
  degree: number;
  depth: number;
}

export interface CodeEdge {
  document?: { id: string; path: string; media: boolean };
  source: string;
  target: string;
  relation: string;
  line: number | null;
  evidence: string;
  confidence: 'extracted' | 'resolved' | 'inferred';
}

export interface Impact {
  direct: number;
  transitive: number;
  files: number;
  by_depth: Record<string, number>;
  depth_limited: boolean;
  test_count: number;
  tests: CodeNode[];
  risk: 'low' | 'medium' | 'high' | 'unknown';
  reasons: string[];
  entry_points: { node: CodeNode; path: string[] }[];
  inferred: number;
  broken_references: number;
  community_count: number;
  unmatched_paths: string[];
}

export interface CodeAnalysis {
  mode: AnalysisMode;
  nodes: CodeNode[];
  matches: CodeNode[];
  sources: CodeNode[];
  flows: { entry: string; steps: string[]; terminal: string }[];
  impact: Impact | null;
  base_snapshot_id: string | null;
  symbol_changes: { path: string; name: string; kind: 'added' | 'modified' | 'removed'; line: number | null; before_line: number | null }[];
  symbol_change_count: number;
  skipped_diffs: number;
  edges: CodeEdge[];
  focus: string | null;
  depth: number;
  target_id: string | null;
  snapshot_id: string | null;
  parent_snapshot_id: string | null;
  total: number;
  truncated: boolean;
  trace_found: boolean;
  hubs: CodeNode[];
  communities: { hub: CodeNode; size: number }[];
  deleted_count: number;
  deleted_paths: string[];
  stats: {
    files: number;
    media_nodes: number;
    symbols: number;
    edges: number;
    communities: number;
    changed: number;
    ambiguous_calls: number;
    skipped_files: number;
  };
}
