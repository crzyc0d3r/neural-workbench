export type WorkspaceId =
  | 'dashboard'
  | 'graph'
  | 'timeline'
  | 'threads'
  | 'search'
  | 'projects'
  | 'workflows'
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

export interface AttachmentDto {
  id: string;
  thread_id: string;
  memory_id: string | null;
  name: string;
  byte_size: number;
  blob_hash: string;
  is_binary: boolean;
  created_at: string;
  source_connector_id: string | null;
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

export interface RequestCounts {
  requests: number;
  errors: number;
  elapsed_ms: number;
}

export interface OperationsSnapshot {
  sampled_at: string;
  instance: string;
  resident_bytes: number | null;
  parallelism: number | null;
  threads: number | null;
  uptime: number;
  version: string;
  listeners: number;
  active: number;
  pool: { size: number; idle: number; max: number };
  traffic: {
    sequence: number;
    minutes: (RequestCounts & { minute: number })[];
    recent: ActivityEventDto[];
    operations: Record<string, RequestCounts>;
  };
  database: {
    connected: boolean;
    latency_ms: number;
    stats?: {
      version: string;
      bytes: number;
      sessions: number;
      server_connections: number;
      max_connections: number;
      blocked: number;
      cache_pct: number | null;
      commits: number;
      rollbacks: number;
      deadlocks: number;
      temp_bytes: number;
      blob_storage_bytes?: number;
      stats_reset: string | null;
      uptime: number;
      vector: string | null;
      vectorscale: string | null;
      indexes: string[] | null;
    } | null;
  };
}

export interface AnalyticsResponse {
  workload?: {
    projects: number; workspaces: number; files: number; symbols: number; snapshots: number;
    workflows: number; schedules: number; running: number; runs: number; failed_runs: number;
    connectors: number; enabled: number; errors: number; ingested: number;
    ready_nodes: number; pending_nodes: number; failed_nodes: number;
  };
  enrichment?: string;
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

export interface SnapshotChange {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
}

export interface SnapshotComparison {
  base_id: string | null;
  snapshot_id: string;
  changes: SnapshotChange[];
}

interface SnapshotVersion {
  content: string | null;
  is_binary: boolean;
  content_omitted: boolean;
  byte_size: number;
}

export interface SnapshotFilePair {
  path: string;
  before: SnapshotVersion | null;
  after: SnapshotVersion | null;
}

export interface WorkspaceFileDto {
  id: string;
  workspace_id: string;
  project_id: string;
  snapshot_id?: string | null;
  file_path: string;
  blob_hash: string;
  byte_size: number;
  is_binary: boolean;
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
  is_binary?: boolean;
  content_omitted: boolean;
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

export type WorkflowStepType =
  | 'crew_agent'
  | 'cli_agent'
  | 'crew_synthesizer'
  | 'db_query'
  | 'graph_query'
  | 'store_memory'
  | 'connector_fetch'
  | 'web_search'
  | 'web_fetch'
  | 'http_request'
  | 'mcp_tool'
  | 'shell_cmd'
  | 'condition_router'
  | 'parallel_map'
  | 'transform_json'
  | 'agent_task';

export interface WorkflowNodePosition {
  x: number;
  y: number;
}

export interface WorkflowNodeSpec {
  key: string;
  title: string;
  node_type: WorkflowStepType | string;
  depends_on?: string[];
  position?: WorkflowNodePosition;
  config?: Record<string, unknown>;
}

export interface WorkflowEdgeSpec {
  id?: string;
  from: string;
  to: string;
  source_handle?: string;
  target_handle?: string;
  label?: string;
  condition_branch?: 'true' | 'false' | string;
}

export interface WorkflowViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface WorkflowGraphSpec {
  nodes: WorkflowNodeSpec[];
  edges: WorkflowEdgeSpec[];
  viewport?: WorkflowViewport;
}

export interface WorkflowDto {
  id: string;
  project_id?: string | null;
  workspace_id?: string | null;
  name: string;
  description: string;
  graph_spec: WorkflowGraphSpec;
  is_active: boolean;
  category?: string;
  tags?: string[];
  default_provider_id?: string | null;
  default_model?: string;
  default_agent_cli?: string;
  created_at: string;
  updated_at: string;
}

/** Provider kinds supported by the backend `invoke_llm` router. */
export type WorkflowProviderKind =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'xai'
  | 'openrouter'
  | 'groq'
  | 'deepseek'
  | 'ollama'
  | 'vllm'
  | 'lmstudio'
  | 'llamacpp'
  | 'openai_compatible'
  | 'cli'
  | string;

/** A user-configured model provider row (`workflow_model_providers`). Secrets are redacted. */
export interface WorkflowModelProviderDto {
  id: string;
  name: string;
  provider_kind: WorkflowProviderKind;
  base_url: string;
  /** Never returned in plaintext; `***` or empty when present. */
  api_key?: string;
  has_api_key: boolean;
  default_model: string;
  models: string[];
  extra_headers?: Record<string, string>;
  cli_command: string;
  cli_args: string[];
  enabled: boolean;
  is_default: boolean;
  created_at?: string;
  updated_at?: string;
}

/** A provider available via server environment variables (e.g. `OPENAI_API_KEY`). */
export interface EnvProviderStatusDto {
  provider_kind: WorkflowProviderKind;
  env_var: string;
  configured: boolean;
  label?: string;
  default_model?: string;
  base_url?: string;
  models?: string[];
}

/** A locally probed model server (Ollama, vLLM, LM Studio, llama.cpp). */
export interface LocalModelServerDto {
  /** e.g. 'ollama' | 'vllm' | 'lmstudio' | 'llamacpp' */
  kind: WorkflowProviderKind;
  /** Human label, e.g. 'Ollama' */
  name: string;
  /** Alias of `kind` (normalized client-side). */
  provider_kind?: WorkflowProviderKind;
  /** Alias of `name` (normalized client-side). */
  label?: string;
  base_url: string;
  reachable: boolean;
  models: string[];
  latency_ms?: number | null;
  error?: string | null;
}

/** An installed CLI agent binary detected on the server PATH. */
export interface DetectedCliDto {
  name: string;
  label?: string;
  installed: boolean;
  /** Normalized client-side from backend `path`. */
  binary_path?: string | null;
  /** Raw backend field (alias of `binary_path`). */
  path?: string | null;
  version?: string | null;
  headless_example?: string;
}

export interface WorkflowProvidersCatalogResponse {
  providers: WorkflowModelProviderDto[];
  env_providers: EnvProviderStatusDto[];
  local_servers: LocalModelServerDto[];
  detected_clis: DetectedCliDto[];
  /** Provider kinds the backend router accepts (optional). */
  provider_kinds?: unknown[];
}

/** A saved external database connection usable by `db_query` steps. DSN passwords are redacted. */
export interface WorkflowDbConnectionDto {
  id: string;
  name: string;
  db_kind: 'postgres' | 'sqlite' | 'brain_postgres' | string;
  connection_uri: string;
  read_only: boolean;
  created_at?: string;
  updated_at?: string;
}

/** A workflow template, either built-in (frontend catalog) or user-saved (`workflow_templates`). */
export interface WorkflowTemplateDto {
  id: string;
  slug: string;
  name: string;
  category: string;
  badge: string;
  tagline: string;
  description: string;
  is_builtin: boolean;
  required_capabilities: string[];
  graph_spec: WorkflowGraphSpec;
  created_at?: string;
  updated_at?: string;
}

export interface TestWorkflowStepRequest {
  node: WorkflowNodeSpec;
  mock_upstream?: Record<string, unknown>;
  input?: Record<string, unknown>;
  prompt?: string;
  project_id?: string | null;
  workspace_id?: string | null;
  default_provider_id?: string | null;
  default_model?: string;
  default_agent_cli?: string;
}

export interface TestWorkflowStepResponse {
  ok: boolean;
  duration_ms: number;
  output: Record<string, unknown>;
  logs: string;
  resolved_config?: Record<string, unknown>;
  error?: string | null;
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

export interface ConnectorDefinition {
  connector_type: string;
  label: string;
  category: string;
  description: string;
  default_topic: string;
  mode: 'sync' | 'push';
  fields: {
    key: string;
    label: string;
    kind: 'text' | 'url' | 'password' | 'number' | 'json' | 'boolean';
    placeholder: string;
    required: boolean;
  }[];
}

export type SyncMode = 'full' | 'incremental' | 'reindex';

export type SyncJobRequest =
  | { action: 'start'; mode: SyncMode; follow_updates?: boolean; batch_size: number; since?: string; until?: string; max_items: number | null }
  | { action: 'pause' | 'resume' | 'cancel' | 'unfollow'; id: string };

export interface SyncJob {
  id: string;
  connector_id: string;
  status: 'queued' | 'running' | 'retrying' | 'paused' | 'completed' | 'failed' | 'cancelled';
  mode: SyncMode;
  follow_updates: boolean;
  batch_size: number;
  since: string | null;
  until: string | null;
  max_items: number | null;
  available: number | null;
  scanned: number;
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  deferred: number;
  failed: number;
  last_error: string | null;
  next_retry_at: string | null;
  updated_at: string;
  finished_at: string | null;
}

export interface ConnectorInventory {
  sync_jobs?: SyncJob[];
  connectors: IngestionConnectorDto[];
  catalog: ConnectorDefinition[];
  oauth_defaults?: ConnectorOAuthDefaultsDto;
}

export interface IngestionConnectorDto {
  id: string;
  name: string;
  connector_type: string;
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

export interface UpdateConnectorRequest {
  name?: string;
  connector_type?: string;
  topic_slug?: string;
  config?: Record<string, unknown>;
  enabled?: boolean;
}

export interface ConnectorOAuthDefaultsDto {
  google_client_id_configured: boolean;
  m365_client_id_configured: boolean;
  plaud_mcp_oauth_supported?: boolean;
  plaud_default_mcp_url?: string;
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

// =============================================================================
// R5: Executive Dashboard, Workflow In-Place Updates & M365 OAuth 2.0 Connector
// =============================================================================

export interface DashboardGoalItem {
  thread_id: string;
  title: string;
  current_goal: string;
  last_agent: string;
  topic_name?: string | null;
  updated_at: string;
}

export interface DashboardDecisionItem {
  text: string;
  thread_id: string;
  thread_title: string;
  updated_at: string;
}

export interface DashboardActionItem {
  text: string;
  thread_id?: string | null;
  source_title: string;
  source_kind: string;
}

export interface MemoryTypeCount {
  memory_type: string;
  count: number;
}

export interface DashboardDigest {
  headline: string;
  total_memories: number;
  memories_last_7d: number;
  active_threads_count: number;
  active_goals: DashboardGoalItem[];
  recent_decisions: DashboardDecisionItem[];
  open_action_items: DashboardActionItem[];
  memory_types: MemoryTypeCount[];
}

export interface DashboardResponse {
  digest: DashboardDigest;
  continue_threads: ThreadDto[];
  projects: ProjectDto[];
  recent_workspaces: WorkspaceDto[];
  workflows_count: number;
  upcoming_schedules: ScheduledTaskDto[];
  recent_runs: TaskRunDto[];
  connectors: IngestionConnectorDto[];
  recent_activity: ActivityEventDto[];
}

export interface UpdateWorkflowRequest {
  name?: string;
  description?: string;
  project_id?: string | null;
  workspace_id?: string | null;
  graph_spec?: WorkflowGraphSpec;
  is_active?: boolean;
  category?: string;
  tags?: string[];
  default_provider_id?: string | null;
  default_model?: string;
  default_agent_cli?: string;
}

export interface CreateWorkflowRequest {
  name: string;
  description?: string;
  project_id?: string;
  workspace_id?: string;
  graph_spec: WorkflowGraphSpec;
  is_active?: boolean;
  category?: string;
  tags?: string[];
  default_provider_id?: string | null;
  default_model?: string;
  default_agent_cli?: string;
}

export interface M365OAuthStartRequest {
  connector_id?: string;
  name?: string;
  topic_slug?: string;
  client_id?: string;
  tenant_id?: string;
  client_secret?: string;
  redirect_uri?: string;
  folder?: string;
  auth_base_url?: string;
  graph_base_url?: string;
}

export interface M365OAuthStartResponse {
  connector_id: string;
  auth_url: string;
  state: string;
  redirect_uri: string;
}

export interface M365DeviceStartRequest {
  connector_id?: string;
  name?: string;
  topic_slug?: string;
  client_id?: string;
  tenant_id?: string;
  folder?: string;
  auth_base_url?: string;
  graph_base_url?: string;
}

export interface M365DeviceStartResponse {
  connector_id: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string | null;
  expires_in: number;
  interval: number;
  message: string;
}

export interface M365DevicePollResponse {
  status: 'pending' | 'connected' | string;
  connector_id?: string;
  account_email?: string | null;
  account_name?: string | null;
  error?: string | null;
}

export interface GmailOAuthStartRequest {
  connector_id?: string;
  name?: string;
  topic_slug?: string;
  client_id?: string;
  client_secret?: string;
  redirect_uri?: string;
  query?: string;
  auth_base_url?: string;
  token_url?: string;
  api_base_url?: string;
}

export interface GmailOAuthStartResponse {
  connector_id: string;
  auth_url: string;
  state: string;
  redirect_uri: string;
}

export interface GmailOAuthExchangeRequest {
  connector_id?: string;
  code_or_url: string;
}

export interface GmailOAuthExchangeResponse {
  status: string;
  connector_id: string;
  account_email: string;
}

export interface PlaudOAuthStartRequest {
  connector_id?: string;
  name?: string;
  topic_slug?: string;
  mcp_url?: string;
  redirect_uri?: string;
  client_id?: string;
  client_secret?: string;
  max_items?: number;
  auth_base_url?: string;
  token_url?: string;
  registration_url?: string;
}

export interface PlaudOAuthStartResponse {
  connector_id: string;
  auth_url: string;
  state: string;
  redirect_uri: string;
  mcp_url: string;
}

export interface PlaudOAuthExchangeRequest {
  connector_id?: string;
  code_or_url: string;
}

export interface PlaudOAuthExchangeResponse {
  status: string;
  connector_id: string;
  account_email: string;
  account_name?: string | null;
}
