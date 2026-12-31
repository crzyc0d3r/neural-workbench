export type WorkspaceId =
  | 'graph'
  | 'timeline'
  | 'threads'
  | 'search'
  | 'projects'
  | 'connectors'
  | 'analytics'
  | 'import-export'
  | 'setup';

export interface AuthMeResponse {
  auth_mode: 'local_open' | 'secured' | string;
  authenticated: boolean;
}

export interface LoginResponse {
  token?: string;
  access_token?: string;
  session_token?: string;
  expires_at?: string;
}

export interface ApiKeyDto {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at?: string | null;
  revoked_at?: string | null;
}

export interface CreateApiKeyResponse {
  api_key?: string;
  plaintext_key?: string;
  key?: ApiKeyDto;
}

export interface HandoffInput {
  current_goal?: string;
  key_decisions?: string[];
  open_next_steps?: string[];
  summary?: string;
}

export interface EntityInput {
  name: string;
  node_type: string;
  description?: string;
  properties?: Record<string, unknown>;
}

export interface RelationInput {
  source: string;
  source_type?: string;
  relation: string;
  target: string;
  target_type?: string;
  weight?: number;
}

export interface StoreTurnResult {
  thread_id: string;
  topic_id: string;
  memory_ids: string[];
  graph_nodes_upserted: number;
  graph_edges_upserted: number;
  latency_ms: number;
}

export interface StatusQueue {
  pending_memories: number;
  ready_memories: number;
  failed_memories: number;
  pending_nodes: number;
}

export interface StatusCounts {
  topics: number;
  threads: number;
  memories: number;
  nodes: number;
  edges: number;
}

export interface StatusResponse {
  auth_mode: string;
  public_url: string;
  embedding_provider: string;
  embedding_model: string;
  embedding_device?: string;
  enrichment_provider: string;
  queue: StatusQueue;
  counts: StatusCounts;
}

export interface TopicDto {
  id: string;
  slug: string;
  name: string;
  description: string;
  color: string;
  created_at?: string;
  updated_at?: string;
}

export interface ThreadDto {
  id: string;
  topic_id?: string | null;
  topic_name?: string | null;
  topic_slug?: string | null;
  topic_color?: string | null;
  title: string;
  date_bucket: string;
  summary: string;
  current_goal: string;
  key_decisions: string[];
  open_next_steps: string[];
  active_agents: string[];
  last_agent: string;
  is_private: boolean;
  memory_count?: number;
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface MemoryDto {
  id: string;
  thread_id: string;
  topic_id?: string | null;
  date_bucket: string;
  role: string;
  content: string;
  summary: string;
  source_agent: string;
  model: string;
  turn_index: number;
  token_count: number;
  pinned: boolean;
  is_private: boolean;
  tags: string[];
  metadata?: Record<string, unknown>;
  memory_type?: string;
  source_connector_id?: string | null;
  external_id?: string | null;
  project_id?: string | null;
  workspace_id?: string | null;
  embedding_status: 'pending' | 'ready' | 'failed' | string;
  embedding_error?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface GraphNodeDto {
  id: string;
  name: string;
  canonical_name?: string;
  node_type: string;
  description?: string;
  properties?: Record<string, unknown>;
  mention_count: number;
  degree?: number;
  first_seen?: string;
  last_seen?: string;
  embedding_status?: string;
}

export interface GraphEdgeDto {
  id: string;
  source_id: string;
  target_id: string;
  relation: string;
  weight: number;
  evidence_memory_id?: string | null;
  properties?: Record<string, unknown>;
  created_at?: string;
}

export interface GraphResponse {
  nodes: GraphNodeDto[];
  edges: GraphEdgeDto[];
}

export interface GraphNodeDetailResponse {
  node: GraphNodeDto;
  neighbors: GraphNodeDto[];
  edges: GraphEdgeDto[];
  evidence_memories: MemoryDto[];
  code_file?: CodeFilePreview | null;
  code_symbols?: CodeSymbolDto[];
}

export interface TimelineHeatmapEntry {
  date: string;
  count: number;
  agents: string[];
}

export interface TimelineThreadSummary {
  id: string;
  title: string;
  summary?: string;
  current_goal?: string;
  topic_id?: string | null;
  topic_name?: string | null;
  topic_color?: string | null;
  date_bucket?: string;
  active_agents: string[];
  last_agent?: string;
  memory_count: number;
  is_private?: boolean;
  updated_at?: string;
}

export interface TimelineTopicGroup {
  id?: string | null;
  topic_id?: string | null;
  name: string;
  slug?: string;
  color?: string;
  memory_count?: number;
  thread_count?: number;
  threads?: TimelineThreadSummary[];
}

export interface TimelineDay {
  date: string;
  memory_count: number;
  thread_count: number;
  agents: string[];
  topics: TimelineTopicGroup[];
  threads: TimelineThreadSummary[];
}

export interface TimelineResponse {
  heatmap: TimelineHeatmapEntry[];
  days: TimelineDay[];
}

export interface ThreadDetailResponse {
  thread: ThreadDto;
  topic?: TopicDto | null;
  memories: MemoryDto[];
  linked_nodes: GraphNodeDto[];
}

export interface HandoffPromptResponse {
  prompt?: string;
  handoff_prompt?: string;
  handoff_brief?: string;
  markdown?: string;
  target_agent?: string;
}

export type SearchMode = 'hybrid' | 'vector' | 'keyword' | 'graph';

export interface SearchRequest {
  query: string;
  mode: SearchMode;
  agent?: string;
  topic?: string;
  date_from?: string;
  date_to?: string;
  pinned_only?: boolean;
  include_private?: boolean;
  limit?: number;
  memory_type?: string;
}

export interface SearchResultItem {
  memory: MemoryDto;
  thread_title: string;
  topic_name?: string | null;
  vector_score: number;
  fts_score: number;
  graph_score: number;
  combined_score: number;
}

export interface SearchResponse {
  results: SearchResultItem[];
  matched_nodes: GraphNodeDto[];
}

export interface ActivityEventDto {
  id?: number | string;
  event_type: string;
  agent: string;
  summary: string;
  payload?: Record<string, unknown>;
  created_at: string;
}

export interface AnalyticsByAgent {
  agent: string;
  turns: number;
  tokens: number;
  threads: number;
}

export interface AnalyticsByDate {
  date: string;
  turns: number;
  tokens: number;
}

export interface AnalyticsTopTopic {
  topic_id?: string | null;
  name: string;
  slug?: string;
  color?: string;
  turns: number;
  threads: number;
}

export interface AnalyticsResponse {
  totals: {
    memories?: number;
    threads?: number;
    topics?: number;
    nodes?: number;
    edges?: number;
    tokens?: number;
  };
  by_agent: AnalyticsByAgent[];
  by_date: AnalyticsByDate[];
  top_topics: AnalyticsTopTopic[];
  embedding_health?: {
    provider?: string;
    model?: string;
    device?: string;
    pending?: number;
    ready?: number;
    failed?: number;
    pending_memories?: number;
    ready_memories?: number;
    failed_memories?: number;
    pending_nodes?: number;
  };
  recent_activity: ActivityEventDto[];
}

export type ImportFormat =
  | 'chatgpt'
  | 'claude'
  | 'grok'
  | 'markdown'
  | 'brain_json'
  | 'mbox'
  | 'eml'
  | 'plaud'
  | 'mcp_source';

export interface ImportRequest {
  format: ImportFormat;
  data: string | Record<string, unknown> | unknown[];
  default_topic?: string;
  source_agent?: string;
}

export interface ImportResponse {
  threads_created: number;
  memories_created: number;
  nodes_created: number;
  edges_created: number;
  duration_ms: number;
}

export interface AgentSetupConfig {
  id: string;
  name: string;
  transport?: string;
  config_filename?: string;
  config_snippet?: string;
  remote_url?: string;
  oauth_info?: string;
  cli_command?: string;
  instructions?: string;
  notes?: string;
}

export interface SetupConfigsResponse {
  base_url?: string;
  mcp_url?: string;
  oauth_discovery_url?: string;
  agents?: AgentSetupConfig[] | Record<string, AgentSetupConfig>;
}

// =============================================================================
// R1: Projects, Workspaces, Uncommitted Code Sync & Code Graph
// =============================================================================

export interface ProjectDto {
  id: string;
  slug: string;
  name: string;
  description: string;
  repo_url: string;
  default_branch: string;
  metadata?: Record<string, unknown>;
  workspace_count?: number;
  file_count?: number;
  symbol_count?: number;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceDto {
  id: string;
  project_id: string;
  project_name?: string;
  project_slug?: string;
  name: string;
  machine_name: string;
  local_path: string;
  branch: string;
  base_commit: string;
  last_snapshot_id?: string | null;
  file_count?: number;
  symbol_count?: number;
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ProjectDetailResponse {
  project: ProjectDto;
  workspaces: WorkspaceDto[];
}

export interface WorkspaceSnapshotDto {
  id: string;
  workspace_id: string;
  project_id: string;
  parent_snapshot_id?: string | null;
  machine_name: string;
  branch: string;
  base_commit: string;
  message: string;
  file_count: number;
  changed_count: number;
  manifest: unknown[];
  created_at: string;
}

export interface WorkspaceFileDto {
  id: string;
  workspace_id: string;
  project_id: string;
  snapshot_id?: string | null;
  file_path: string;
  blob_hash: string;
  language: string;
  change_kind: string;
  is_deleted: boolean;
  line_count: number;
  ast_summary?: Record<string, unknown>;
  graph_node_id?: string | null;
  updated_at: string;
}

export interface CodeFilePreview {
  id: string;
  workspace_id: string;
  file_path: string;
  language: string;
  line_count: number;
  content_preview: string;
}

export interface CodeSymbolDto {
  id: string;
  workspace_id: string;
  project_id: string;
  file_id: string;
  file_path: string;
  symbol_name: string;
  qualified_name: string;
  symbol_kind: string;
  language: string;
  signature: string;
  start_line: number;
  end_line: number;
  exported: boolean;
  parent_symbol?: string | null;
  graph_node_id?: string | null;
  metadata?: Record<string, unknown>;
  updated_at: string;
}

export interface WorkspaceDetailResponse {
  workspace: WorkspaceDto;
  project?: ProjectDto | null;
  snapshots: WorkspaceSnapshotDto[];
  file_count: number;
  symbol_count: number;
}

export interface PushWorkspacePayload {
  machine_name?: string;
  branch?: string;
  base_commit?: string;
  message?: string;
  parent_snapshot_id?: string | null;
  incremental?: boolean;
  files?: Array<{
    path: string;
    content: string;
    encoding?: 'utf8' | 'base64';
    change_kind?: string;
  }>;
  deleted_paths?: string[];
}

export interface PushWorkspaceResponse {
  snapshot: WorkspaceSnapshotDto;
  files_synced: number;
  files_deleted: number;
  symbols_indexed: number;
  graph_nodes_upserted: number;
  graph_edges_upserted: number;
}

export interface PullFileItem {
  path: string;
  content: string;
  blob_hash: string;
  language: string;
  change_kind: string;
  is_deleted: boolean;
  line_count: number;
}

export interface PullWorkspaceResponse {
  workspace: WorkspaceDto;
  source_workspace_id: string;
  snapshot?: WorkspaceSnapshotDto | null;
  files: PullFileItem[];
  deleted_paths: string[];
}

export interface SyncWorkspaceResponse {
  snapshot: WorkspaceSnapshotDto;
  files_synced: number;
  files_deleted: number;
  symbols_indexed: number;
}

export interface CodeFileResponse {
  file: WorkspaceFileDto;
  content: string;
  symbols: CodeSymbolDto[];
  outgoing_dependencies: GraphEdgeDto[];
  incoming_dependencies: GraphEdgeDto[];
}

export interface CodeSearchResponse {
  files: WorkspaceFileDto[];
  symbols: CodeSymbolDto[];
}

// =============================================================================
// R3: Workflows, Remote Agents & Scheduled Tasks
// =============================================================================

export interface WorkflowNodeSpec {
  key: string;
  title: string;
  node_type: 'graph_query' | 'agent_task' | 'shell_cmd' | 'store_memory' | string;
  depends_on?: string[];
  config?: Record<string, unknown>;
}

export interface WorkflowEdgeSpec {
  from: string;
  to: string;
}

export interface WorkflowGraphSpec {
  nodes: WorkflowNodeSpec[];
  edges: WorkflowEdgeSpec[];
}

export interface WorkflowDto {
  id: string;
  project_id?: string | null;
  workspace_id?: string | null;
  name: string;
  description: string;
  graph_spec: WorkflowGraphSpec;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface TaskRunDto {
  id: string;
  run_kind: string;
  workflow_id?: string | null;
  schedule_id?: string | null;
  project_id?: string | null;
  workspace_id?: string | null;
  agent_type: string;
  title: string;
  prompt: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  context_source: string;
  graph_hits: number;
  disk_reads: number;
  result_summary: string;
  logs: string;
  output?: Record<string, unknown>;
  error?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  created_at: string;
}

export interface TaskRunNodeDto {
  id: string;
  run_id: string;
  node_key: string;
  node_type: string;
  title: string;
  depends_on: string[];
  status: 'pending' | 'ready' | 'running' | 'completed' | 'failed' | 'skipped' | string;
  config?: Record<string, unknown>;
  input_data?: Record<string, unknown>;
  output_data?: Record<string, unknown>;
  logs: string;
  graph_hits: number;
  disk_reads: number;
  error?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
}

export interface TaskRunDetailResponse {
  run: TaskRunDto;
  nodes: TaskRunNodeDto[];
}

export interface ScheduledTaskDto {
  id: string;
  name: string;
  description: string;
  project_id?: string | null;
  workspace_id?: string | null;
  workflow_id?: string | null;
  schedule_kind: 'interval' | 'cron' | 'once' | string;
  cron_expr?: string | null;
  interval_seconds?: number | null;
  run_at?: string | null;
  task_template: Record<string, unknown>;
  enabled: boolean;
  last_run_at?: string | null;
  next_run_at?: string | null;
  last_run_id?: string | null;
  run_count: number;
  created_at: string;
  updated_at: string;
}

// =============================================================================
// R4: Ingestion Connectors & Typed Memory Ingestion
// =============================================================================

export interface IngestionConnectorDto {
  id: string;
  name: string;
  connector_type: 'email_imap' | 'email_gmail' | 'email_mbox' | 'plaud' | 'mcp_source' | string;
  topic_slug: string;
  config: Record<string, unknown>;
  enabled: boolean;
  last_sync_at?: string | null;
  last_status: string;
  last_error?: string | null;
  items_ingested: number;
  created_at: string;
  updated_at: string;
}

export interface IngestionRunDto {
  id: string;
  connector_id?: string | null;
  connector_type: string;
  status: string;
  items_processed: number;
  memories_created: number;
  memories_skipped: number;
  nodes_created: number;
  edges_created: number;
  error?: string | null;
  started_at: string;
  finished_at?: string | null;
}

export interface IngestResponse {
  items_processed: number;
  memories_created: number;
  memories_skipped: number;
  nodes_created: number;
  edges_created: number;
  memory_ids: string[];
}
