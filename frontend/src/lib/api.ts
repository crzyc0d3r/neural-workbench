import type {
  AnalyticsResponse,
  ApiKeyDto,
  AuthMeResponse,
  CreateApiKeyResponse,
  EntityInput,
  GraphNodeDetailResponse,
  GraphResponse,
  HandoffInput,
  HandoffPromptResponse,
  ImportRequest,
  ImportResponse,
  LoginResponse,
  MemoryDto,
  RelationInput,
  SearchRequest,
  SearchResponse,
  SetupConfigsResponse,
  StatusResponse,
  StoreTurnResult,
  ThreadDetailResponse,
  ThreadDto,
  TimelineResponse,
  TopicDto,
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
    };
  },

  // Timeline
  async getTimeline(params?: {
    from?: string;
    to?: string;
    agent?: string;
    topic?: string;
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
};
