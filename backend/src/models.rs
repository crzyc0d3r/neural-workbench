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
    pub embedding_status: String,
    pub embedding_error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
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
pub struct StoreTurnInput {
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
