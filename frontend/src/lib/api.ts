import type { AnalysisQuery, CodeAnalysis } from '../types/intelligence';
import type { GraphSource, SourceLibrary, SourceInput, RenamePreview } from '../types/graph-tools';
import type {
  AttachmentDto,
  AnalyticsResponse,
  OperationsSnapshot,
  ApiKeyDto,
  AuthMeResponse,
  CodeFileResponse,
  CodeSearchResponse,
  ConnectorInventory,
  CreateApiKeyResponse,
  DashboardResponse,
  EntityInput,
  GmailOAuthExchangeRequest,
  GmailOAuthExchangeResponse,
  GmailOAuthStartRequest,
  GmailOAuthStartResponse,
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
  M365DevicePollResponse,
  M365DeviceStartRequest,
  M365DeviceStartResponse,
  M365OAuthStartRequest,
  M365OAuthStartResponse,
  MemoryDto,
  PlaudOAuthExchangeRequest,
  PlaudOAuthExchangeResponse,
  PlaudOAuthStartRequest,
  PlaudOAuthStartResponse,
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
  SyncJob,
  SyncJobRequest,
  SyncWorkspaceResponse,
  TaskRunDetailResponse,
  TaskRunDto,
  ThreadDetailResponse,
  ThreadDto,
  TimelineResponse,
  TopicDto,
  UpdateConnectorRequest,
  UpdateWorkflowRequest,
  CreateWorkflowRequest,
  TestWorkflowStepRequest,
  TestWorkflowStepResponse,
  WorkflowDbConnectionDto,
  WorkflowDto,
  WorkflowGraphSpec,
  WorkflowModelProviderDto,
  WorkflowProvidersCatalogResponse,
  WorkflowTemplateDto,
  WorkspaceDetailResponse,
  WorkspaceDto,
  WorkspaceFileDto,
  WorkspaceSnapshotDto,
  SnapshotComparison,
  SnapshotFilePair,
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

async function authenticatedResponse(path: string, init: RequestInit): Promise<Response> {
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
    const wwwAuth = (res.headers.get('www-authenticate') || '').toLowerCase();
    if (
      onUnauthorizedCallback &&
      !path.startsWith('/api/auth/') &&
      !path.startsWith('/api/connectors/') &&
      wwwAuth.includes('realm="brain"')
    ) {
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

  return res;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await authenticatedResponse(path, init);
  if (res.status === 204) return undefined as T;
  if (res.headers.get('content-type')?.includes('application/json')) {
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

  // Status, Health & Executive Dashboard
  async getStatus(): Promise<StatusResponse> {
    return request<StatusResponse>('/api/status');
  },

  async getDashboard(): Promise<DashboardResponse> {
    const res = await request<DashboardResponse>('/api/dashboard');
    const digest = res.digest || {
      headline: '',
      total_memories: 0,
      memories_last_7d: 0,
      active_threads_count: 0,
      active_goals: [],
      recent_decisions: [],
      open_action_items: [],
      memory_types: [],
    };
    return {
      digest: {
        headline: digest.headline || '',
        total_memories: digest.total_memories ?? 0,
        memories_last_7d: digest.memories_last_7d ?? 0,
        active_threads_count: digest.active_threads_count ?? 0,
        active_goals: Array.isArray(digest.active_goals) ? digest.active_goals : [],
        recent_decisions: Array.isArray(digest.recent_decisions) ? digest.recent_decisions : [],
        open_action_items: Array.isArray(digest.open_action_items) ? digest.open_action_items : [],
        memory_types: Array.isArray(digest.memory_types) ? digest.memory_types : [],
      },
      continue_threads: Array.isArray(res.continue_threads)
        ? res.continue_threads.map(normalizeThread)
        : [],
      projects: Array.isArray(res.projects) ? res.projects : [],
      recent_workspaces: Array.isArray(res.recent_workspaces) ? res.recent_workspaces : [],
      workflows_count: res.workflows_count ?? 0,
      upcoming_schedules: Array.isArray(res.upcoming_schedules) ? res.upcoming_schedules : [],
      recent_runs: Array.isArray(res.recent_runs) ? res.recent_runs : [],
      connectors: Array.isArray(res.connectors) ? res.connectors : [],
      recent_activity: Array.isArray(res.recent_activity) ? res.recent_activity : [],
    };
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

  async listAttachments(threadId: string, includePrivate: boolean, signal: AbortSignal) {
    const qs = buildQuery({ include_private: includePrivate || undefined });
    const res = await request<{ attachments: AttachmentDto[] }>(
      `/api/threads/${encodeURIComponent(threadId)}/attachments${qs}`, { signal, cache: 'no-store' },
    );
    return res.attachments;
  },

  async attachFile(threadId: string, memoryId: string | null, file: File, includePrivate: boolean) {
    const owner = memoryId ? `memories/${encodeURIComponent(memoryId)}` : `threads/${encodeURIComponent(threadId)}`;
    const qs = buildQuery({ name: file.name, include_private: includePrivate || undefined });
    return request<AttachmentDto>(`/api/${owner}/attachments${qs}`, {
      method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' },
    });
  },

  async attachmentBlob(id: string, includePrivate: boolean, signal?: AbortSignal) {
    const qs = buildQuery({ include_private: includePrivate || undefined });
    const response = await authenticatedResponse(`/api/attachments/${encodeURIComponent(id)}${qs}`, {
      signal, cache: 'no-store',
    });
    return response.blob();
  },

  async deleteAttachment(id: string, includePrivate: boolean) {
    const qs = buildQuery({ include_private: includePrivate || undefined });
    return request<{ deleted: boolean }>(`/api/attachments/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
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
  async getOperations(): Promise<OperationsSnapshot> {
    const data = await request<OperationsSnapshot>('/api/analytics/operations');
    if (!data?.traffic) throw new Error('This server does not provide operations telemetry');
    return data;
  },

  async getAnalytics(): Promise<AnalyticsResponse> {
    const res = await request<AnalyticsResponse>('/api/analytics');
    return {
      workload: res.workload,
      enrichment: res.enrichment,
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

  async uploadWorkspaceFile(id: string, path: string, file: File, expectedSnapshot?: string | null) {
    const qs = buildQuery({ path, expected_snapshot_id: expectedSnapshot ?? '00000000-0000-0000-0000-000000000000' });
    return request<PushWorkspaceResponse>(`/api/workspaces/${encodeURIComponent(id)}/blob${qs}`, {
      method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' },
    });
  },

  async workspaceBlob(id: string, path: string, snapshotId?: string | null, signal?: AbortSignal) {
    const qs = buildQuery({ path, snapshot_id: snapshotId });
    const response = await authenticatedResponse(`/api/workspaces/${encodeURIComponent(id)}/blob${qs}`, {
      signal, cache: 'no-store',
    });
    return response.blob();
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

  async snapshotHistory(id: string, before?: string) {
    const qs = buildQuery({ summary: true, before });
    return request<{ snapshots: WorkspaceSnapshotDto[]; has_more: boolean }>(
      `/api/workspaces/${encodeURIComponent(id)}/snapshots${qs}`,
    );
  },

  async snapshotChanges(id: string, snapshot: string, base_id?: string) {
    const qs = buildQuery({ base_id });
    return request<SnapshotComparison>(
      `/api/workspaces/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshot)}${qs}`,
    );
  },

  async snapshotFile(id: string, snapshot: string, path: string, base_id?: string) {
    const qs = buildQuery({ base_id, path });
    return request<SnapshotFilePair>(
      `/api/workspaces/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshot)}${qs}`,
    );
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

  analyzeCode(workspaceId: string, query: AnalysisQuery, signal?: AbortSignal) {
    const url = `/api/workspaces/${encodeURIComponent(workspaceId)}/intelligence`;
    return request<CodeAnalysis>(url + buildQuery({ ...query }), { signal });
  },

  renameSymbol(workspaceId: string, nodeId: string, newName: string, expectedSnapshot?: string) {
    return request<RenamePreview>(`/api/workspaces/${encodeURIComponent(workspaceId)}/rename`, {
      method: 'POST',
      body: JSON.stringify({
        node_id: nodeId, new_name: newName, apply: !!expectedSnapshot, expected_snapshot_id: expectedSnapshot,
      }),
    });
  },

  graphSources(workspaceId: string) {
    return request<SourceLibrary>(`/api/workspaces/${encodeURIComponent(workspaceId)}/media`);
  },

  graphSource(workspaceId: string, id: string) {
    return request<{ asset: GraphSource & { text: string } }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/media` + buildQuery({ id }),
    );
  },

  addGraphSource(workspaceId: string, input: SourceInput) {
    return request<{ asset: GraphSource }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/media`, {
      method: 'POST', body: JSON.stringify(input),
    });
  },

  deleteGraphSource(workspaceId: string, id: string) {
    return request<{ deleted: boolean }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/media` + buildQuery({ id }), {
      method: 'DELETE',
    });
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

  async createWorkflow(payload: CreateWorkflowRequest): Promise<WorkflowDto> {
    return request<WorkflowDto>('/api/workflows', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getWorkflow(id: string): Promise<WorkflowDto> {
    return request<WorkflowDto>(`/api/workflows/${encodeURIComponent(id)}`);
  },

  async updateWorkflow(id: string, payload: UpdateWorkflowRequest): Promise<WorkflowDto> {
    return request<WorkflowDto>(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async deleteWorkflow(id: string): Promise<void> {
    await request<void>(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async bulkDeleteWorkflows(ids: string[]): Promise<{ deleted_count: number }> {
    const res = await request<{ deleted_count?: number }>('/api/workflows/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
    return { deleted_count: res?.deleted_count ?? 0 };
  },

  async testWorkflowStep(payload: TestWorkflowStepRequest): Promise<TestWorkflowStepResponse> {
    const res = await request<Partial<TestWorkflowStepResponse>>('/api/workflows/test-step', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return {
      ok: Boolean(res?.ok),
      duration_ms: res?.duration_ms ?? 0,
      output: res?.output && typeof res.output === 'object' ? res.output : {},
      logs: res?.logs || '',
      resolved_config: res?.resolved_config,
      error: res?.error ?? null,
    };
  },

  // Workflow Model Providers, Local Servers & CLI Agents
  async getWorkflowProvidersCatalog(): Promise<WorkflowProvidersCatalogResponse> {
    const res = await request<Partial<WorkflowProvidersCatalogResponse>>('/api/workflow-providers');
    return {
      providers: Array.isArray(res?.providers)
        ? res.providers.map((p) => ({
            ...p,
            models: Array.isArray(p.models) ? p.models : [],
            has_api_key: Boolean(p.has_api_key),
            enabled: p.enabled ?? true,
            is_default: Boolean(p.is_default),
            base_url: p.base_url || '',
            default_model: p.default_model || '',
            cli_command: p.cli_command || '',
            cli_args: Array.isArray(p.cli_args) ? p.cli_args : [],
          }))
        : [],
      env_providers: Array.isArray(res?.env_providers) ? res.env_providers : [],
      local_servers: Array.isArray(res?.local_servers)
        ? res.local_servers.map((s) => {
            const kind = s.kind || s.provider_kind || 'openai_compatible';
            const name = s.name || s.label || kind;
            return {
              ...s,
              kind,
              name,
              provider_kind: kind,
              label: name,
              reachable: Boolean(s.reachable),
              models: Array.isArray(s.models) ? s.models : [],
            };
          })
        : [],
      detected_clis: Array.isArray(res?.detected_clis)
        ? res.detected_clis.map((c) => ({
            ...c,
            installed: Boolean(c.installed),
            binary_path: c.binary_path ?? c.path ?? null,
            path: c.path ?? c.binary_path ?? null,
          }))
        : [],
      provider_kinds: Array.isArray(res?.provider_kinds) ? res.provider_kinds : undefined,
    };
  },

  async createWorkflowProvider(payload: Record<string, unknown>): Promise<WorkflowModelProviderDto> {
    const res = await request<WorkflowModelProviderDto | { provider: WorkflowModelProviderDto }>(
      '/api/workflow-providers',
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return 'provider' in res && res.provider ? res.provider : (res as WorkflowModelProviderDto);
  },

  async updateWorkflowProvider(id: string, payload: Record<string, unknown>): Promise<WorkflowModelProviderDto> {
    const res = await request<WorkflowModelProviderDto | { provider: WorkflowModelProviderDto }>(
      `/api/workflow-providers/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    );
    return 'provider' in res && res.provider ? res.provider : (res as WorkflowModelProviderDto);
  },

  async deleteWorkflowProvider(id: string): Promise<void> {
    await request<void>(`/api/workflow-providers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async discoverWorkflowProviderModels(payload: {
    provider_id?: string;
    provider_kind?: string;
    base_url?: string;
    api_key?: string;
  }): Promise<{ ok: boolean; models: string[]; latency_ms: number; message: string }> {
    const res = await request<{ ok?: boolean; models?: string[]; latency_ms?: number; message?: string }>(
      '/api/workflow-providers/discover',
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return {
      ok: Boolean(res?.ok),
      models: Array.isArray(res?.models) ? res.models : [],
      latency_ms: res?.latency_ms ?? 0,
      message: res?.message || '',
    };
  },

  // Workflow Database Connections
  async listWorkflowDbConnections(): Promise<WorkflowDbConnectionDto[]> {
    const res = await request<{ connections?: WorkflowDbConnectionDto[] } | WorkflowDbConnectionDto[]>(
      '/api/workflow-db-connections',
    );
    return Array.isArray(res) ? res : res.connections || [];
  },

  async createWorkflowDbConnection(payload: Record<string, unknown>): Promise<WorkflowDbConnectionDto> {
    const res = await request<WorkflowDbConnectionDto | { connection: WorkflowDbConnectionDto }>(
      '/api/workflow-db-connections',
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return 'connection' in res && res.connection ? res.connection : (res as WorkflowDbConnectionDto);
  },

  async updateWorkflowDbConnection(id: string, payload: Record<string, unknown>): Promise<WorkflowDbConnectionDto> {
    const res = await request<WorkflowDbConnectionDto | { connection: WorkflowDbConnectionDto }>(
      `/api/workflow-db-connections/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    );
    return 'connection' in res && res.connection ? res.connection : (res as WorkflowDbConnectionDto);
  },

  async deleteWorkflowDbConnection(id: string): Promise<void> {
    await request<void>(`/api/workflow-db-connections/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async testWorkflowDbConnection(
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; message: string; sample?: unknown }> {
    const res = await request<{ ok?: boolean; message?: string; sample?: unknown }>(
      '/api/workflow-db-connections/test',
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return { ok: Boolean(res?.ok), message: res?.message || '', sample: res?.sample };
  },

  // Custom (user-saved) Workflow Templates
  async listCustomWorkflowTemplates(): Promise<WorkflowTemplateDto[]> {
    const res = await request<{ templates?: WorkflowTemplateDto[] } | WorkflowTemplateDto[]>(
      '/api/workflow-templates',
    );
    const list = Array.isArray(res) ? res : res.templates || [];
    return list.map((t) => ({
      ...t,
      category: t.category || 'custom',
      badge: t.badge || '',
      tagline: t.tagline || '',
      description: t.description || '',
      is_builtin: Boolean(t.is_builtin),
      required_capabilities: Array.isArray(t.required_capabilities) ? t.required_capabilities : [],
      graph_spec: {
        ...(t.graph_spec || {}),
        nodes: Array.isArray(t.graph_spec?.nodes) ? t.graph_spec.nodes : [],
        edges: Array.isArray(t.graph_spec?.edges) ? t.graph_spec.edges : [],
      },
    }));
  },

  async createCustomWorkflowTemplate(
    payload: Partial<WorkflowTemplateDto> & { name: string; graph_spec: WorkflowGraphSpec },
  ): Promise<WorkflowTemplateDto> {
    const res = await request<WorkflowTemplateDto | { template: WorkflowTemplateDto }>('/api/workflow-templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return 'template' in res && res.template ? res.template : (res as WorkflowTemplateDto);
  },

  async deleteCustomWorkflowTemplate(id: string): Promise<void> {
    await request<void>(`/api/workflow-templates/${encodeURIComponent(id)}`, {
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
  async getConnectorInventory(): Promise<ConnectorInventory> {
    const res = await request<ConnectorInventory | IngestionConnectorDto[]>('/api/connectors');
    return Array.isArray(res)
      ? { connectors: res, catalog: [] }
      : { ...res, connectors: res.connectors || [], catalog: res.catalog || [] };
  },

  async listConnectors(): Promise<IngestionConnectorDto[]> {
    return (await api.getConnectorInventory()).connectors;
  },

  async ingestConnector(id: string, payload: unknown): Promise<IngestionRunDto> {
    return request<IngestionRunDto>(`/api/connectors/${encodeURIComponent(id)}/ingest`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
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
    payload: UpdateConnectorRequest,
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

  async connectorHistory(id: string, payload: SyncJobRequest): Promise<SyncJob> {
    return request<SyncJob>(`/api/connectors/${encodeURIComponent(id)}/history`, {
      method: 'POST',
      body: JSON.stringify(payload),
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

  // Microsoft 365 Email OAuth 2.0 & Device Code Connector
  async startM365OAuth(payload: M365OAuthStartRequest): Promise<M365OAuthStartResponse> {
    return request<M365OAuthStartResponse>('/api/connectors/m365/oauth/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async startM365DeviceCode(payload: M365DeviceStartRequest): Promise<M365DeviceStartResponse> {
    return request<M365DeviceStartResponse>('/api/connectors/m365/device/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async pollM365DeviceCode(connectorId: string): Promise<M365DevicePollResponse> {
    return request<M365DevicePollResponse>('/api/connectors/m365/device/poll', {
      method: 'POST',
      body: JSON.stringify({ connector_id: connectorId }),
    });
  },

  // Google / Gmail OAuth 2.0 Connector
  async startGmailOAuth(payload: GmailOAuthStartRequest = {}): Promise<GmailOAuthStartResponse> {
    return request<GmailOAuthStartResponse>('/api/connectors/gmail/oauth/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async exchangeGmailOAuth(payload: GmailOAuthExchangeRequest): Promise<GmailOAuthExchangeResponse> {
    return request<GmailOAuthExchangeResponse>('/api/connectors/gmail/oauth/exchange', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // Plaud MCP OAuth 2.1 (Dynamic Client Registration + PKCE) Connector
  async startPlaudOAuth(payload: PlaudOAuthStartRequest = {}): Promise<PlaudOAuthStartResponse> {
    return request<PlaudOAuthStartResponse>('/api/connectors/plaud/oauth/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async exchangePlaudOAuth(payload: PlaudOAuthExchangeRequest): Promise<PlaudOAuthExchangeResponse> {
    return request<PlaudOAuthExchangeResponse>('/api/connectors/plaud/oauth/exchange', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
};
