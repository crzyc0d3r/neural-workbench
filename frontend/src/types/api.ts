export type WorkspaceId =
  | 'graph'
  | 'timeline'
  | 'threads'
  | 'search'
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

export type ImportFormat = 'chatgpt' | 'claude' | 'grok' | 'markdown' | 'brain_json';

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
