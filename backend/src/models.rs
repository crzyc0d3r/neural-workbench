use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Topic {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub color: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct TopicWithStats {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub color: String,
    pub thread_count: i64,
    pub memory_count: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Thread {
    pub id: Uuid,
    pub topic_id: Option<Uuid>,
    pub title: String,
    pub date_bucket: NaiveDate,
    pub summary: String,
    pub current_goal: String,
    pub key_decisions: Value,
    pub open_next_steps: Value,
    pub active_agents: Vec<String>,
    pub last_agent: String,
    pub is_private: bool,
    pub metadata: Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct ThreadListItem {
    pub id: Uuid,
    pub topic_id: Option<Uuid>,
    pub topic_name: Option<String>,
    pub topic_slug: Option<String>,
    pub topic_color: Option<String>,
    pub title: String,
    pub date_bucket: NaiveDate,
    pub summary: String,
    pub current_goal: String,
    pub key_decisions: Value,
    pub open_next_steps: Value,
    pub active_agents: Vec<String>,
    pub last_agent: String,
    pub is_private: bool,
    pub memory_count: i64,
    pub metadata: Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Memory {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub topic_id: Option<Uuid>,
    pub date_bucket: NaiveDate,
    pub role: String,
    pub content: String,
    pub summary: String,
    pub source_agent: String,
    pub model: String,
    pub turn_index: i32,
    pub token_count: i32,
    pub pinned: bool,
    pub is_private: bool,
    pub tags: Vec<String>,
    pub metadata: Value,
    #[serde(default = "default_memory_type")]
    pub memory_type: String,
    #[serde(default)]
    pub source_connector_id: Option<Uuid>,
    #[serde(default)]
    pub external_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    pub embedding_status: String,
    pub embedding_error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

pub fn default_memory_type() -> String {
    "conversation".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct GraphNodeDto {
    pub id: Uuid,
    pub name: String,
    pub canonical_name: String,
    pub node_type: String,
    pub description: String,
    pub properties: Value,
    pub embedding_status: String,
    pub mention_count: i32,
    pub first_seen: DateTime<Utc>,
    pub last_seen: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct GraphEdgeDto {
    pub id: Uuid,
    pub source_id: Uuid,
    pub target_id: Uuid,
    pub relation: String,
    pub weight: f32,
    pub evidence_memory_id: Option<Uuid>,
    pub properties: Value,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct ActivityEvent {
    pub id: i64,
    pub event_type: String,
    pub agent: String,
    pub summary: String,
    pub payload: Value,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct ApiKeyDto {
    pub id: Uuid,
    pub name: String,
    pub key_prefix: String,
    pub scopes: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct HandoffInput {
    pub current_goal: Option<String>,
    pub key_decisions: Option<Vec<String>>,
    pub open_next_steps: Option<Vec<String>>,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntityInput {
    pub name: String,
    #[serde(default = "default_node_type")]
    pub node_type: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub properties: Option<Value>,
}

fn default_node_type() -> String {
    "entity".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelationInput {
    pub source: String,
    #[serde(default)]
    pub source_type: Option<String>,
    pub relation: String,
    pub target: String,
    #[serde(default)]
    pub target_type: Option<String>,
    #[serde(default)]
    pub weight: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttachmentInput {
    pub name: String,
    pub content_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoreTurnInput {
    #[serde(default, skip_serializing_if="Vec::is_empty")]
    pub attachments: Vec<AttachmentInput>,
    #[serde(default = "default_agent")]
    pub source_agent: String,
    #[serde(default = "default_topic")]
    pub topic: String,
    pub user_message: Option<String>,
    pub assistant_message: Option<String>,
    pub content: Option<String>,
    pub role: Option<String>,
    pub thread_id: Option<Uuid>,
    pub thread_title: Option<String>,
    pub date: Option<String>,
    pub model: Option<String>,
    pub summary: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub is_private: bool,
    #[serde(default)]
    pub pinned: bool,
    pub handoff: Option<HandoffInput>,
    #[serde(default)]
    pub entities: Vec<EntityInput>,
    #[serde(default)]
    pub relations: Vec<RelationInput>,
    pub metadata: Option<Value>,
    #[serde(default)]
    pub memory_type: Option<String>,
    #[serde(default)]
    pub source_connector_id: Option<Uuid>,
    #[serde(default)]
    pub external_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
}

fn default_agent() -> String {
    "unknown".to_string()
}

fn default_topic() -> String {
    "general".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoreTurnResult {
    pub thread_id: Uuid,
    pub topic_id: Uuid,
    pub memory_ids: Vec<Uuid>,
    pub graph_nodes_upserted: usize,
    pub graph_edges_upserted: usize,
    pub latency_ms: u64,
    #[serde(default)]
    pub skipped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchRequest {
    pub query: String,
    #[serde(default = "default_search_mode")]
    pub mode: String,
    pub agent: Option<String>,
    pub topic: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    #[serde(default)]
    pub pinned_only: bool,
    #[serde(default)]
    pub include_private: bool,
    pub limit: Option<i64>,
    #[serde(default)]
    pub memory_type: Option<String>,
}

fn default_search_mode() -> String {
    "hybrid".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub memory: Memory,
    pub thread_title: String,
    pub topic_name: String,
    pub topic_slug: String,
    pub topic_color: String,
    pub vector_score: f64,
    pub fts_score: f64,
    pub graph_score: f64,
    pub combined_score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResponse {
    pub results: Vec<SearchHit>,
    pub matched_nodes: Vec<GraphNodeDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResumeInput {
    pub topic: Option<String>,
    pub thread_id: Option<Uuid>,
    pub date: Option<String>,
    pub query: Option<String>,
    pub recent_turns: Option<i64>,
    pub target_agent: Option<String>,
    #[serde(default)]
    pub include_private: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResumeResponse {
    pub thread: Thread,
    pub topic: Option<Topic>,
    pub recent_memories: Vec<Memory>,
    pub graph_nodes: Vec<GraphNodeDto>,
    pub graph_edges: Vec<GraphEdgeDto>,
    pub handoff_brief: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphQueryInput {
    pub entity: Option<String>,
    pub node_id: Option<Uuid>,
    pub topic: Option<String>,
    pub agent: Option<String>,
    pub hops: Option<i32>,
    pub depth: Option<i32>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphQueryResponse {
    pub nodes: Vec<GraphNodeDto>,
    pub edges: Vec<GraphEdgeDto>,
    pub evidence_memories: Vec<Memory>,
}

// =============================================================================
// R1: Projects, Workspaces, Uncommitted Code Sync & Code Graph DTOs
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Project {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub repo_url: String,
    pub default_branch: String,
    pub metadata: Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct ProjectWithStats {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub repo_url: String,
    pub default_branch: String,
    pub metadata: Value,
    pub workspace_count: i64,
    pub file_count: i64,
    pub symbol_count: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateProjectRequest {
    pub name: String,
    pub slug: Option<String>,
    pub description: Option<String>,
    pub repo_url: Option<String>,
    pub default_branch: Option<String>,
    pub metadata: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProjectRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub repo_url: Option<String>,
    pub default_branch: Option<String>,
    pub metadata: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Workspace {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub machine_name: String,
    pub local_path: String,
    pub branch: String,
    pub base_commit: String,
    pub last_snapshot_id: Option<Uuid>,
    pub metadata: Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct WorkspaceWithProject {
    pub id: Uuid,
    pub project_id: Uuid,
    pub project_name: String,
    pub project_slug: String,
    pub name: String,
    pub machine_name: String,
    pub local_path: String,
    pub branch: String,
    pub base_commit: String,
    pub last_snapshot_id: Option<Uuid>,
    pub file_count: i64,
    pub symbol_count: i64,
    pub metadata: Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateWorkspaceRequest {
    pub name: String,
    pub machine_name: String,
    pub local_path: Option<String>,
    pub branch: Option<String>,
    pub base_commit: Option<String>,
    pub metadata: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct WorkspaceSnapshot {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    pub parent_snapshot_id: Option<Uuid>,
    pub machine_name: String,
    pub branch: String,
    pub base_commit: String,
    pub message: String,
    pub file_count: i32,
    pub changed_count: i32,
    pub manifest: Value,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct WorkspaceFileSummary {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    pub snapshot_id: Option<Uuid>,
    pub file_path: String,
    pub blob_hash: String,
    pub byte_size: i32,
    pub is_binary: bool,
    pub language: String,
    pub change_kind: String,
    pub is_deleted: bool,
    pub line_count: i32,
    pub ast_summary: Value,
    pub graph_node_id: Option<Uuid>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct CodeSymbolDto {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    pub file_id: Uuid,
    pub file_path: String,
    pub symbol_name: String,
    pub qualified_name: String,
    pub symbol_kind: String,
    pub language: String,
    pub signature: String,
    pub start_line: i32,
    pub end_line: i32,
    pub exported: bool,
    pub parent_symbol: Option<String>,
    pub graph_node_id: Option<Uuid>,
    pub metadata: Value,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushFileItem {
    pub path: String,
    pub content: String,
    #[serde(default = "default_utf8")]
    pub encoding: String,
    #[serde(default = "default_modified")]
    pub change_kind: String,
}

fn default_utf8() -> String {
    "utf8".to_string()
}

fn default_modified() -> String {
    "modified".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushWorkspaceRequest {
    pub machine_name: Option<String>,
    pub branch: Option<String>,
    pub base_commit: Option<String>,
    pub message: Option<String>,
    pub parent_snapshot_id: Option<Uuid>,
    #[serde(default = "default_true")]
    pub incremental: bool,
    #[serde(default)]
    pub files: Vec<PushFileItem>,
    #[serde(default)]
    pub deleted_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushWorkspaceResponse {
    pub snapshot: WorkspaceSnapshot,
    pub files_synced: usize,
    pub files_deleted: usize,
    pub symbols_indexed: usize,
    pub graph_nodes_upserted: usize,
    pub graph_edges_upserted: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullWorkspaceQuery {
    pub source_workspace_id: Option<Uuid>,
    pub snapshot_id: Option<Uuid>,
    pub since_snapshot_id: Option<Uuid>,
    pub path_prefix: Option<String>,
    #[serde(default)]
    pub include_deleted: bool,
    #[serde(default)]
    pub metadata_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullFileItem {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    pub encoding: String,
    pub blob_hash: String,
    pub byte_size: i32,
    pub is_binary: bool,
    pub language: String,
    pub change_kind: String,
    pub is_deleted: bool,
    pub line_count: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullWorkspaceResponse {
    pub workspace: Workspace,
    pub source_workspace_id: Uuid,
    pub snapshot: Option<WorkspaceSnapshot>,
    pub files: Vec<PullFileItem>,
    pub deleted_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncWorkspaceResponse {
    pub snapshot: WorkspaceSnapshot,
    pub files_synced: usize,
    pub files_deleted: usize,
    pub symbols_indexed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeFileQuery {
    pub workspace_id: Uuid,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeSearchQuery {
    pub q: Option<String>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub language: Option<String>,
    pub symbol_kind: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeFileResponse {
    pub content_omitted: bool,
    pub is_binary: bool,
    pub file: WorkspaceFileSummary,
    pub content: String,
    pub symbols: Vec<CodeSymbolDto>,
    pub outgoing_dependencies: Vec<GraphEdgeDto>,
    pub incoming_dependencies: Vec<GraphEdgeDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeSearchResponse {
    pub files: Vec<WorkspaceFileSummary>,
    pub symbols: Vec<CodeSymbolDto>,
}

// =============================================================================
// R2: Knowledge Graph Drill-Down & Filter DTOs
// =============================================================================

#[derive(Debug, Clone, Deserialize)]
pub struct GraphFilterQuery {
    pub agent: Option<String>,
    pub topic: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub node_type: Option<String>,
    pub q: Option<String>,
    pub limit: Option<i64>,
    pub category: Option<String>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub root_id: Option<Uuid>,
    pub hops: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeFilePreview {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub file_path: String,
    pub language: String,
    pub line_count: i32,
    pub content_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(dead_code)]
pub struct GraphNodeDetailResponse {
    pub node: GraphNodeDto,
    pub neighbors: Vec<GraphNodeDto>,
    pub edges: Vec<GraphEdgeDto>,
    pub evidence_memories: Vec<Memory>,
    pub code_file: Option<CodeFilePreview>,
    pub code_symbols: Vec<CodeSymbolDto>,
}

// =============================================================================
// R3: Workflows, Task Runs & Scheduled Tasks DTOs
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Workflow {
    pub id: Uuid,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub name: String,
    pub description: String,
    pub graph_spec: Value,
    pub is_active: bool,
    #[serde(default = "default_workflow_category")]
    pub category: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub default_provider_id: Option<Uuid>,
    #[serde(default)]
    pub default_model: String,
    #[serde(default)]
    pub default_agent_cli: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

pub fn default_workflow_category() -> String {
    "general".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateWorkflowRequest {
    pub name: String,
    pub description: Option<String>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub graph_spec: Value,
    pub is_active: Option<bool>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub default_provider_id: Option<Uuid>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub default_agent_cli: Option<String>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UpdateWorkflowRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub project_id: Option<Option<Uuid>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub workspace_id: Option<Option<Uuid>>,
    pub graph_spec: Option<Value>,
    pub is_active: Option<bool>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub default_provider_id: Option<Option<Uuid>>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub default_agent_cli: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RunWorkflowRequest {
    pub prompt: Option<String>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub input: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunAgentRequest {
    pub title: Option<String>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub agent_type: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub file_paths: Vec<String>,
    #[serde(default)]
    pub allow_disk_fallback: bool,
    pub command: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct TaskRun {
    pub id: Uuid,
    pub run_kind: String,
    pub workflow_id: Option<Uuid>,
    pub schedule_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub agent_type: String,
    pub title: String,
    pub prompt: String,
    pub status: String,
    pub context_source: String,
    pub graph_hits: i32,
    pub disk_reads: i32,
    pub result_summary: String,
    pub logs: String,
    pub output: Value,
    pub error: Option<String>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct TaskRunNode {
    pub id: Uuid,
    pub run_id: Uuid,
    pub node_key: String,
    pub node_type: String,
    pub title: String,
    pub depends_on: Vec<String>,
    pub status: String,
    pub config: Value,
    pub input_data: Value,
    pub output_data: Value,
    pub logs: String,
    pub graph_hits: i32,
    pub disk_reads: i32,
    pub error: Option<String>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct ScheduledTask {
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub workflow_id: Option<Uuid>,
    pub schedule_kind: String,
    pub cron_expr: Option<String>,
    pub interval_seconds: Option<i32>,
    pub run_at: Option<DateTime<Utc>>,
    pub task_template: Value,
    pub enabled: bool,
    pub last_run_at: Option<DateTime<Utc>>,
    pub next_run_at: Option<DateTime<Utc>>,
    pub last_run_id: Option<Uuid>,
    pub run_count: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateScheduleRequest {
    pub name: String,
    pub description: Option<String>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub workflow_id: Option<Uuid>,
    #[serde(default = "default_schedule_kind")]
    pub schedule_kind: String,
    pub cron_expr: Option<String>,
    pub interval_seconds: Option<i32>,
    pub run_at: Option<DateTime<Utc>>,
    pub task_template: Option<Value>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_schedule_kind() -> String {
    "interval".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UpdateScheduleRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub workflow_id: Option<Uuid>,
    pub schedule_kind: Option<String>,
    pub cron_expr: Option<String>,
    pub interval_seconds: Option<i32>,
    pub run_at: Option<DateTime<Utc>>,
    pub task_template: Option<Value>,
    pub enabled: Option<bool>,
}

// =============================================================================
// R4: Ingestion Connectors & Typed Memory Ingestion DTOs
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct IngestionConnector {
    pub id: Uuid,
    pub name: String,
    pub connector_type: String,
    pub topic_slug: String,
    pub config: Value,
    pub enabled: bool,
    pub last_sync_at: Option<DateTime<Utc>>,
    pub last_status: String,
    pub last_error: Option<String>,
    pub items_ingested: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateConnectorRequest {
    pub name: String,
    pub connector_type: String,
    pub topic_slug: Option<String>,
    #[serde(default = "default_json_obj")]
    pub config: Value,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_json_obj() -> Value {
    serde_json::json!({})
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UpdateConnectorRequest {
    pub name: Option<String>,
    pub connector_type: Option<String>,
    pub topic_slug: Option<String>,
    pub config: Option<Value>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct IngestionRun {
    pub id: Uuid,
    pub connector_id: Option<Uuid>,
    pub connector_type: String,
    pub status: String,
    pub items_processed: i32,
    pub memories_created: i32,
    pub memories_skipped: i32,
    pub nodes_created: i32,
    pub edges_created: i32,
    pub error: Option<String>,
    pub started_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestEmailRequest {
    pub format: Option<String>,
    pub content: Option<String>,
    pub messages: Option<Vec<Value>>,
    pub topic: Option<String>,
    pub connector_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestPlaudRequest {
    pub recordings: Option<Vec<Value>>,
    pub recording: Option<Value>,
    pub topic: Option<String>,
    pub connector_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestMcpRequest {
    pub source_name: Option<String>,
    pub mcp_url: Option<String>,
    pub bearer_token: Option<String>,
    #[serde(default)]
    pub fetch_live: bool,
    pub items: Option<Vec<Value>>,
    pub topic: Option<String>,
    pub connector_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestResponse {
    pub items_processed: usize,
    pub memories_created: usize,
    pub memories_skipped: usize,
    pub nodes_created: usize,
    pub edges_created: usize,
    pub memory_ids: Vec<Uuid>,
}

// =============================================================================
// Microsoft 365 OAuth 2.0 & Device Code DTOs
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct M365OAuthStartRequest {
    pub connector_id: Option<Uuid>,
    pub name: Option<String>,
    pub topic_slug: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    pub tenant_id: Option<String>,
    pub client_secret: Option<String>,
    pub redirect_uri: Option<String>,
    pub folder: Option<String>,
    pub auth_base_url: Option<String>,
    pub graph_base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct M365OAuthStartResponse {
    pub connector_id: Uuid,
    pub auth_url: String,
    pub state: String,
    pub redirect_uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct M365DeviceStartRequest {
    pub connector_id: Option<Uuid>,
    pub name: Option<String>,
    pub topic_slug: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    pub tenant_id: Option<String>,
    pub folder: Option<String>,
    pub auth_base_url: Option<String>,
    pub graph_base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct M365DeviceStartResponse {
    pub connector_id: Uuid,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: Option<String>,
    pub expires_in: u64,
    pub interval: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct M365DevicePollRequest {
    pub connector_id: Uuid,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct M365DevicePollResponse {
    pub status: String,
    pub connector_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GmailOAuthStartRequest {
    pub connector_id: Option<Uuid>,
    pub name: Option<String>,
    pub topic_slug: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub redirect_uri: Option<String>,
    pub query: Option<String>,
    pub auth_base_url: Option<String>,
    pub token_url: Option<String>,
    pub api_base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GmailOAuthStartResponse {
    pub connector_id: Uuid,
    pub auth_url: String,
    pub state: String,
    pub redirect_uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GmailOAuthExchangeRequest {
    pub connector_id: Option<Uuid>,
    pub code_or_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GmailOAuthExchangeResponse {
    pub status: String,
    pub connector_id: Uuid,
    pub account_email: String,
}

// =============================================================================
// Plaud MCP OAuth 2.1 (Dynamic Client Registration + PKCE) DTOs
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PlaudOAuthStartRequest {
    pub connector_id: Option<Uuid>,
    pub name: Option<String>,
    pub topic_slug: Option<String>,
    pub mcp_url: Option<String>,
    pub redirect_uri: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub max_items: Option<u64>,
    pub auth_base_url: Option<String>,
    pub token_url: Option<String>,
    pub registration_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaudOAuthStartResponse {
    pub connector_id: Uuid,
    pub auth_url: String,
    pub state: String,
    pub redirect_uri: String,
    pub mcp_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaudOAuthExchangeRequest {
    pub connector_id: Option<Uuid>,
    pub code_or_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaudOAuthExchangeResponse {
    pub status: String,
    pub connector_id: Uuid,
    pub account_email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_name: Option<String>,
}

// =============================================================================
// Executive Summary Dashboard DTOs
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct DashboardGoalItem {
    pub thread_id: Uuid,
    pub title: String,
    pub current_goal: String,
    pub last_agent: String,
    pub topic_name: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardDecisionItem {
    pub text: String,
    pub thread_id: Uuid,
    pub thread_title: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardActionItem {
    pub text: String,
    pub thread_id: Option<Uuid>,
    pub source_title: String,
    pub source_kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct MemoryTypeCount {
    pub memory_type: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardDigest {
    pub headline: String,
    pub total_memories: i64,
    pub memories_last_7d: i64,
    pub active_threads_count: i64,
    pub active_goals: Vec<DashboardGoalItem>,
    pub recent_decisions: Vec<DashboardDecisionItem>,
    pub open_action_items: Vec<DashboardActionItem>,
    pub memory_types: Vec<MemoryTypeCount>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardResponse {
    pub digest: DashboardDigest,
    pub continue_threads: Vec<ThreadListItem>,
    pub projects: Vec<ProjectWithStats>,
    pub recent_workspaces: Vec<WorkspaceWithProject>,
    pub workflows_count: i64,
    pub upcoming_schedules: Vec<ScheduledTask>,
    pub recent_runs: Vec<TaskRun>,
    pub connectors: Vec<IngestionConnector>,
    pub recent_activity: Vec<ActivityEvent>,
}
