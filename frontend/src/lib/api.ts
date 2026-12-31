import type {
  AnalyticsResponse,
  ApiKeyDto,
  AuthMeResponse,
  CodeFileResponse,
  CodeSearchResponse,
  CreateApiKeyResponse,
  EntityInput,
  GraphNodeDetailResponse,
  GraphResponse,
  HandoffInput,
  HandoffPromptResponse,
  ImportRequest,
  ImportResponse,
  IngestResponse,
  IngestionConnectorDto,
  IngestionRunDto,
  LoginResponse,
  MemoryDto,
  ProjectDetailResponse,
  ProjectDto,
  PullWorkspaceResponse,
  PushWorkspacePayload,
  PushWorkspaceResponse,
  RelationInput,
  ScheduledTaskDto,
  SearchRequest,
  SearchResponse,
  SetupConfigsResponse,
  StatusResponse,
  StoreTurnResult,
  SyncWorkspaceResponse,
  TaskRunDetailResponse,
  TaskRunDto,
  ThreadDetailResponse,
  ThreadDto,
  TimelineResponse,
  TopicDto,
  WorkflowDto,
  WorkflowGraphSpec,
  WorkspaceDetailResponse,
  WorkspaceDto,
  WorkspaceFileDto,
  WorkspaceSnapshotDto,
} from '../types/api';

const TOKEN_STORAGE_KEY = 'brain_auth_token';

let onUnauthorizedCallback: (() => void) | null = null;

export function setOnUnauthorized(cb: (() => void) | null): void {
  onUnauthorizedCallback = cb;
}

export function getAuthToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setAuthToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function getWebSocketUrl(ticket?: string | null): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${protocol}//${window.location.host}/ws`;
  return ticket ? `${base}?ticket=${encodeURIComponent(ticket)}` : base;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      qs.set(k, String(v));
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const token = getAuthToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(path, {
    ...init,
    headers,
  });

  if (res.status === 401) {
    if (onUnauthorizedCallback && !path.startsWith('/api/auth/')) {
      onUnauthorizedCallback();
    }
  }

  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    if (isJson) {
      try {
        const body = (await res.json()) as { error?: string; message?: string };
        message = body.error || body.message || message;
      } catch {
        // ignore parse failure
      }
    } else {
      try {
        const text = await res.text();
        if (text) message = text.slice(0, 240);
      } catch {
        // ignore
      }
    }
    throw new ApiError(message, res.status);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  if (isJson) {
    return (await res.json()) as T;
  }
  return (await res.text()) as unknown as T;
}

function normalizeStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)));
  }
  return [];
}

function normalizeThread(t: Partial<ThreadDto>): ThreadDto {
  return {
    id: t.id || '',
    topic_id: t.topic_id ?? null,
    topic_name: t.topic_name ?? null,
    topic_slug: t.topic_slug ?? null,
    topic_color: t.topic_color ?? null,
    title: t.title || 'Untitled Thread',
    date_bucket: t.date_bucket || new Date().toISOString().slice(0, 10),
    summary: t.summary || '',
    current_goal: t.current_goal || '',
    key_decisions: normalizeStringArray(t.key_decisions),
    open_next_steps: normalizeStringArray(t.open_next_steps),
    active_agents: normalizeStringArray(t.active_agents),
    last_agent: t.last_agent || 'unknown',
    is_private: Boolean(t.is_private),
    memory_count: t.memory_count,
    metadata: t.metadata || {},
    created_at: t.created_at || new Date().toISOString(),
    updated_at: t.updated_at || t.created_at || new Date().toISOString(),
  };
}

export const api = {
  // Auth
  async getAuthMe(): Promise<AuthMeResponse> {
    return request<AuthMeResponse>('/api/auth/me');
  },

  async login(passcode: string): Promise<string> {
    const res = await request<LoginResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    });
    const token = res.token || res.access_token || res.session_token || '';
    if (!token) {
      throw new ApiError('Server did not return a session token', 500);
    }
    setAuthToken(token);
    return token;
  },

  async requestWsTicket(): Promise<string> {
    const res = await request<{ ticket: string }>('/api/auth/ws-ticket', {
      method: 'POST',
    });
    return res.ticket;
  },

  async listApiKeys(): Promise<ApiKeyDto[]> {
    const res = await request<ApiKeyDto[] | { keys?: ApiKeyDto[]; api_keys?: ApiKeyDto[] }>('/api/auth/keys');
    if (Array.isArray(res)) return res;
    return res.keys || res.api_keys || [];
  },

  async createApiKey(name: string, scopes: string[] = ['mcp', 'api']): Promise<CreateApiKeyResponse> {
    return request<CreateApiKeyResponse>('/api/auth/keys', {
      method: 'POST',
      body: JSON.stringify({ name, scopes }),
    });
  },

  async revokeApiKey(id: string): Promise<void> {
    await request<void>(`/api/auth/keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Status & Health
  async getStatus(): Promise<StatusResponse> {
    return request<StatusResponse>('/api/status');
  },

  // Graph
  async getGraph(params?: {
    agent?: string;
    topic?: string;
    from?: string;
    to?: string;
    node_type?: string;
    q?: string;
    limit?: number;
    category?: 'all' | 'memory' | 'code' | string;
    project_id?: string;
    workspace_id?: string;
    root_id?: string;
    hops?: number;
  }): Promise<GraphResponse> {
    const qs = buildQuery(params || {});
    const res = await request<GraphResponse>(`/api/graph${qs}`);
    return {
      nodes: Array.isArray(res.nodes) ? res.nodes : [],
      edges: Array.isArray(res.edges) ? res.edges : [],
    };
  },

  async getGraphNode(id: string): Promise<GraphNodeDetailResponse> {
    const res = await request<GraphNodeDetailResponse>(`/api/graph/node/${encodeURIComponent(id)}`);
    return {
      node: res.node,
      neighbors: Array.isArray(res.neighbors) ? res.neighbors : [],
      edges: Array.isArray(res.edges) ? res.edges : [],
      evidence_memories: Array.isArray(res.evidence_memories) ? res.evidence_memories : [],
      code_file: res.code_file ?? null,
      code_symbols: Array.isArray(res.code_symbols) ? res.code_symbols : [],
    };
  },

  // Timeline
  async getTimeline(params?: {
    from?: string;
    to?: string;
    agent?: string;
    topic?: string;
    memory_type?: string;
  }): Promise<TimelineResponse> {
    const qs = buildQuery(params || {});
    const res = await request<TimelineResponse>(`/api/timeline${qs}`);
    return {
      heatmap: Array.isArray(res.heatmap) ? res.heatmap : [],
      days: Array.isArray(res.days) ? res.days : [],
    };
  },

  // Topics
  async listTopics(): Promise<TopicDto[]> {
    const res = await request<TopicDto[] | { topics?: TopicDto[] }>('/api/topics');
    if (Array.isArray(res)) return res;
    return res.topics || [];
  },

  async createTopic(payload: { name: string; slug?: string; description?: string; color?: string }): Promise<TopicDto> {
    return request<TopicDto>('/api/topics', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // Threads
  async listThreads(params?: {
    date?: string;
    topic?: string;
    agent?: string;
    q?: string;
    memory_type?: string;
    include_private?: boolean;
    limit?: number;
  }): Promise<ThreadDto[]> {
    const qs = buildQuery(params || {});
    const res = await request<ThreadDto[] | { threads?: ThreadDto[] }>(`/api/threads${qs}`);
    const list = Array.isArray(res) ? res : res.threads || [];
    return list.map(normalizeThread);
  },

  async getThread(id: string): Promise<ThreadDetailResponse> {
    const res = await request<ThreadDetailResponse>(`/api/threads/${encodeURIComponent(id)}`);
    return {
      thread: normalizeThread(res.thread),
      topic: res.topic ?? null,
      memories: Array.isArray(res.memories) ? res.memories : [],
      linked_nodes: Array.isArray(res.linked_nodes) ? res.linked_nodes : [],
    };
  },

  async updateThread(
    id: string,
    patch: Partial<{
      title: string;
      summary: string;
      current_goal: string;
      key_decisions: string[];
      open_next_steps: string[];
      is_private: boolean;
      topic_id: string | null;
    }>,
  ): Promise<ThreadDto> {
    const res = await request<ThreadDto | { thread: ThreadDto }>(`/api/threads/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    const raw = 'thread' in res && res.thread ? res.thread : (res as ThreadDto);
    return normalizeThread(raw);
  },

  async deleteThread(id: string): Promise<void> {
    await request<void>(`/api/threads/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async mergeThreads(payload: {
    source_thread_ids: string[];
    target_thread_id: string;
    new_title?: string;
  }): Promise<ThreadDto> {
    const res = await request<ThreadDto | { thread: ThreadDto }>('/api/threads/merge', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const raw = 'thread' in res && res.thread ? res.thread : (res as ThreadDto);
    return normalizeThread(raw);
  },

  async generateHandoffPrompt(
    threadId: string,
    options?: { target_agent?: string; recent_turns?: number },
  ): Promise<string> {
    const res = await request<HandoffPromptResponse | string>(
      `/api/threads/${encodeURIComponent(threadId)}/handoff-prompt`,
      {
        method: 'POST',
        body: JSON.stringify(options || {}),
      },
    );
    if (typeof res === 'string') return res;
    return res.prompt || res.handoff_prompt || res.handoff_brief || res.markdown || JSON.stringify(res, null, 2);
  },

  // Memories (StoreTurnInput -> StoreTurnResult)
  async createMemory(payload: {
    thread_id?: string;
    topic?: string;
    thread_title?: string;
    date?: string;
    role?: string;
    content?: string;
    user_message?: string;
    assistant_message?: string;
    summary?: string;
    source_agent: string;
    model?: string;
    tags?: string[];
    pinned?: boolean;
    is_private?: boolean;
    handoff?: HandoffInput;
    entities?: EntityInput[];
    relations?: RelationInput[];
    memory_type?: string;
    external_id?: string;
    project_id?: string;
    workspace_id?: string;
  }): Promise<StoreTurnResult> {
    return request<StoreTurnResult>('/api/memories', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async updateMemory(
    id: string,
    patch: Partial<{
      content: string;
      summary: string;
      pinned: boolean;
      is_private: boolean;
      tags: string[];
      role: string;
    }>,
  ): Promise<MemoryDto> {
    const res = await request<MemoryDto | { memory: MemoryDto }>(`/api/memories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return 'memory' in res && res.memory ? res.memory : (res as MemoryDto);
  },

  async deleteMemory(id: string): Promise<void> {
    await request<void>(`/api/memories/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Search
  async search(payload: SearchRequest): Promise<SearchResponse> {
    const res = await request<SearchResponse>('/api/search', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return {
      results: Array.isArray(res.results) ? res.results : [],
      matched_nodes: Array.isArray(res.matched_nodes) ? res.matched_nodes : [],
    };
  },

  // Analytics
  async getAnalytics(): Promise<AnalyticsResponse> {
    const res = await request<AnalyticsResponse>('/api/analytics');
    return {
      totals: res.totals || {},
      by_agent: Array.isArray(res.by_agent) ? res.by_agent : [],
      by_date: Array.isArray(res.by_date) ? res.by_date : [],
      top_topics: Array.isArray(res.top_topics) ? res.top_topics : [],
      embedding_health: res.embedding_health,
      recent_activity: Array.isArray(res.recent_activity) ? res.recent_activity : [],
    };
  },

  // Import / Export / Restore
  async importData(payload: ImportRequest): Promise<ImportResponse> {
    return request<ImportResponse>('/api/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async exportData(
    format: 'json' | 'markdown',
    options?: { include_private?: boolean },
  ): Promise<{ content: string; filename: string; mime: string }> {
    const headers = new Headers();
    const token = getAuthToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);

    const qs = buildQuery({
      format,
      include_private: options?.include_private ? true : undefined,
    });
    const res = await fetch(`/api/export${qs}`, { headers });
    if (!res.ok) {
      throw new ApiError(`Export failed (${res.status})`, res.status);
    }
    const content = await res.text();
    const stamp = new Date().toISOString().slice(0, 10);
    return {
      content,
      filename: format === 'json' ? `brain-backup-${stamp}.json` : `brain-export-${stamp}.md`,
      mime: format === 'json' ? 'application/json' : 'text/markdown',
    };
  },

  async restoreSnapshot(snapshot: unknown): Promise<ImportResponse> {
    return request<ImportResponse>('/api/restore', {
      method: 'POST',
      body: typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot),
    });
  },

  // Setup Hub
  async getSetupConfigs(url?: string, signal?: AbortSignal): Promise<SetupConfigsResponse> {
    const qs = buildQuery({ url });
    return request<SetupConfigsResponse>(`/api/setup/configs${qs}`, { signal });
  },

  // R1: Projects, Workspaces, Uncommitted Code Sync & Code Graph
  async listProjects(): Promise<ProjectDto[]> {
    const res = await request<{ projects?: ProjectDto[] } | ProjectDto[]>('/api/projects');
    return Array.isArray(res) ? res : res.projects || [];
  },

  async createProject(payload: {
    name: string;
    slug?: string;
    description?: string;
    repo_url?: string;
    default_branch?: string;
    metadata?: Record<string, unknown>;
  }): Promise<ProjectDto> {
    return request<ProjectDto>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getProject(id: string): Promise<ProjectDetailResponse> {
    return request<ProjectDetailResponse>(`/api/projects/${encodeURIComponent(id)}`);
  },

  async updateProject(
    id: string,
    payload: Partial<{
      name: string;
      description: string;
      repo_url: string;
      default_branch: string;
      metadata: Record<string, unknown>;
    }>,
  ): Promise<ProjectDto> {
    return request<ProjectDto>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async deleteProject(id: string): Promise<void> {
    await request<void>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async listWorkspaces(params?: { project_id?: string; machine_name?: string }): Promise<WorkspaceDto[]> {
    const qs = buildQuery(params || {});
    const res = await request<{ workspaces?: WorkspaceDto[] } | WorkspaceDto[]>(`/api/workspaces${qs}`);
    return Array.isArray(res) ? res : res.workspaces || [];
  },

  async createWorkspace(
    projectId: string,
    payload: {
      name: string;
      machine_name: string;
      local_path?: string;
      branch?: string;
      base_commit?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<WorkspaceDto> {
    return request<WorkspaceDto>(`/api/projects/${encodeURIComponent(projectId)}/workspaces`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getWorkspace(id: string): Promise<WorkspaceDetailResponse> {
    return request<WorkspaceDetailResponse>(`/api/workspaces/${encodeURIComponent(id)}`);
  },

  async deleteWorkspace(id: string): Promise<void> {
    await request<void>(`/api/workspaces/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async pushWorkspace(id: string, payload: PushWorkspacePayload): Promise<PushWorkspaceResponse> {
    return request<PushWorkspaceResponse>(`/api/workspaces/${encodeURIComponent(id)}/push`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async pullWorkspace(
    id: string,
    params?: {
      source_workspace_id?: string;
      snapshot_id?: string;
      since_snapshot_id?: string;
      path_prefix?: string;
      include_deleted?: boolean;
    },
  ): Promise<PullWorkspaceResponse> {
    const qs = buildQuery(params || {});
    return request<PullWorkspaceResponse>(`/api/workspaces/${encodeURIComponent(id)}/pull${qs}`);
  },

  async syncWorkspaceFrom(id: string, sourceId: string): Promise<SyncWorkspaceResponse> {
    return request<SyncWorkspaceResponse>(
      `/api/workspaces/${encodeURIComponent(id)}/sync-from/${encodeURIComponent(sourceId)}`,
      { method: 'POST' },
    );
  },

  async listWorkspaceSnapshots(id: string): Promise<WorkspaceSnapshotDto[]> {
    const res = await request<{ snapshots?: WorkspaceSnapshotDto[] } | WorkspaceSnapshotDto[]>(
      `/api/workspaces/${encodeURIComponent(id)}/snapshots`,
    );
    return Array.isArray(res) ? res : res.snapshots || [];
  },

  async listWorkspaceFiles(id: string): Promise<WorkspaceFileDto[]> {
    const res = await request<{ files?: WorkspaceFileDto[] } | WorkspaceFileDto[]>(
      `/api/workspaces/${encodeURIComponent(id)}/files`,
    );
    return Array.isArray(res) ? res : res.files || [];
  },

  async getCodeFile(workspaceId: string, path: string): Promise<CodeFileResponse> {
    const qs = buildQuery({ workspace_id: workspaceId, path });
    return request<CodeFileResponse>(`/api/code/file${qs}`);
  },

  async searchCode(params: {
    q?: string;
    project_id?: string;
    workspace_id?: string;
    language?: string;
    symbol_kind?: string;
    limit?: number;
  }): Promise<CodeSearchResponse> {
    const qs = buildQuery(params);
    return request<CodeSearchResponse>(`/api/code/search${qs}`);
  },

  // R3: Workflows, Remote Agents & Scheduled Tasks
  async listWorkflows(): Promise<WorkflowDto[]> {
    const res = await request<{ workflows?: WorkflowDto[] } | WorkflowDto[]>('/api/workflows');
    return Array.isArray(res) ? res : res.workflows || [];
  },

  async createWorkflow(payload: {
    name: string;
    description?: string;
    project_id?: string;
    workspace_id?: string;
    graph_spec: WorkflowGraphSpec;
    is_active?: boolean;
  }): Promise<WorkflowDto> {
    return request<WorkflowDto>('/api/workflows', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getWorkflow(id: string): Promise<WorkflowDto> {
    return request<WorkflowDto>(`/api/workflows/${encodeURIComponent(id)}`);
  },

  async deleteWorkflow(id: string): Promise<void> {
    await request<void>(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async runWorkflow(
    id: string,
    payload?: {
      prompt?: string;
      project_id?: string;
      workspace_id?: string;
      input?: Record<string, unknown>;
    },
  ): Promise<TaskRunDto> {
    return request<TaskRunDto>(`/api/workflows/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
  },

  async runAgent(payload: {
    title?: string;
    project_id?: string;
    workspace_id?: string;
    agent_type?: string;
    prompt: string;
    file_paths?: string[];
    allow_disk_fallback?: boolean;
    command?: string;
  }): Promise<TaskRunDto> {
    return request<TaskRunDto>('/api/agents/run', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async listRuns(params?: { workspace_id?: string; status?: string; limit?: number }): Promise<TaskRunDto[]> {
    const qs = buildQuery(params || {});
    const res = await request<{ runs?: TaskRunDto[] } | TaskRunDto[]>(`/api/runs${qs}`);
    return Array.isArray(res) ? res : res.runs || [];
  },

  async getRun(id: string): Promise<TaskRunDetailResponse> {
    return request<TaskRunDetailResponse>(`/api/runs/${encodeURIComponent(id)}`);
  },

  async cancelRun(id: string): Promise<void> {
    await request<void>(`/api/runs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    });
  },

  async listSchedules(): Promise<ScheduledTaskDto[]> {
    const res = await request<{ schedules?: ScheduledTaskDto[] } | ScheduledTaskDto[]>('/api/schedules');
    return Array.isArray(res) ? res : res.schedules || [];
  },

  async createSchedule(payload: {
    name: string;
    description?: string;
    project_id?: string;
    workspace_id?: string;
    workflow_id?: string;
    schedule_kind?: 'interval' | 'cron' | 'once' | string;
    cron_expr?: string;
    interval_seconds?: number;
    run_at?: string;
    task_template?: Record<string, unknown>;
    enabled?: boolean;
  }): Promise<ScheduledTaskDto> {
    return request<ScheduledTaskDto>('/api/schedules', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async updateSchedule(
    id: string,
    payload: Partial<{
      name: string;
      description: string;
      project_id: string | null;
      workspace_id: string | null;
      workflow_id: string | null;
      schedule_kind: string;
      cron_expr: string | null;
      interval_seconds: number | null;
      run_at: string | null;
      task_template: Record<string, unknown>;
      enabled: boolean;
    }>,
  ): Promise<ScheduledTaskDto> {
    return request<ScheduledTaskDto>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async deleteSchedule(id: string): Promise<void> {
    await request<void>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async triggerSchedule(id: string): Promise<{ schedule: ScheduledTaskDto; run: TaskRunDto }> {
    return request<{ schedule: ScheduledTaskDto; run: TaskRunDto }>(
      `/api/schedules/${encodeURIComponent(id)}/trigger`,
      { method: 'POST' },
    );
  },

  // R4: Ingestion Connectors & Typed Memory Ingestion
  async listConnectors(): Promise<IngestionConnectorDto[]> {
    const res = await request<{ connectors?: IngestionConnectorDto[] } | IngestionConnectorDto[]>('/api/connectors');
    return Array.isArray(res) ? res : res.connectors || [];
  },

  async createConnector(payload: {
    name: string;
    connector_type: string;
    topic_slug?: string;
    config?: Record<string, unknown>;
    enabled?: boolean;
  }): Promise<IngestionConnectorDto> {
    return request<IngestionConnectorDto>('/api/connectors', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async updateConnector(
    id: string,
    payload: Partial<{
      name: string;
      topic_slug: string;
      config: Record<string, unknown>;
      enabled: boolean;
    }>,
  ): Promise<IngestionConnectorDto> {
    return request<IngestionConnectorDto>(`/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async deleteConnector(id: string): Promise<void> {
    await request<void>(`/api/connectors/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async syncConnector(id: string): Promise<IngestionRunDto> {
    return request<IngestionRunDto>(`/api/connectors/${encodeURIComponent(id)}/sync`, {
      method: 'POST',
    });
  },

  async listConnectorRuns(id: string): Promise<IngestionRunDto[]> {
    const res = await request<{ runs?: IngestionRunDto[] } | IngestionRunDto[]>(
      `/api/connectors/${encodeURIComponent(id)}/runs`,
    );
    return Array.isArray(res) ? res : res.runs || [];
  },

  async ingestEmail(payload: {
    format?: 'mbox' | 'eml' | 'json' | string;
    content?: string;
    messages?: Record<string, unknown>[];
    topic?: string;
    connector_id?: string;
    project_id?: string;
    workspace_id?: string;
  }): Promise<IngestResponse> {
    return request<IngestResponse>('/api/ingest/email', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async ingestPlaud(payload: {
    recordings?: Record<string, unknown>[];
    recording?: Record<string, unknown>;
    topic?: string;
    connector_id?: string;
    project_id?: string;
    workspace_id?: string;
  }): Promise<IngestResponse> {
    return request<IngestResponse>('/api/ingest/plaud', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async ingestMcp(payload: {
    source_name?: string;
    mcp_url?: string;
    bearer_token?: string;
    fetch_live?: boolean;
    items?: Record<string, unknown>[];
    topic?: string;
    connector_id?: string;
    project_id?: string;
    workspace_id?: string;
  }): Promise<IngestResponse> {
    return request<IngestResponse>('/api/ingest/mcp', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
};
