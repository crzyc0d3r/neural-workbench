import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Mail,
  Mic,
  Cpu,
  Plus,
  RefreshCw,
  Trash2,
  Play,
  History,
  Upload,
  CheckCircle2,
  AlertCircle,
  Loader2,
  ShieldCheck,
  Pencil,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDateTime, formatRelativeTime } from '../lib/agents';
import type {
  IngestResponse,
  IngestionConnectorDto,
  IngestionRunDto,
} from '../types/api';

interface ConnectorsViewProps {
  refreshSignal: number;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
}

type DirectIngestTab = 'email' | 'plaud' | 'mcp';

const CONNECTOR_TYPE_LABELS: Record<string, string> = {
  email_imap: 'Email (IMAP)',
  email_gmail: 'Email (Gmail OAuth)',
  email_mbox: 'Email (MBOX)',
  plaud: 'Plaud Recordings',
  mcp_source: 'External MCP Server',
};

const SECRET_KEYS = new Set([
  'password',
  'app_password',
  'access_token',
  'refresh_token',
  'client_secret',
  'api_key',
  'bearer_token',
]);

export function ConnectorsView({ refreshSignal, onNotify, onDataMutated }: ConnectorsViewProps) {
  const [connectors, setConnectors] = useState<IngestionConnectorDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedConnectorId, setSelectedConnectorId] = useState<string>('');
  const [runs, setRuns] = useState<IngestionRunDto[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);

  // Create / Edit Connector Modal/Form
  const [showForm, setShowForm] = useState(false);
  const [editingConnector, setEditingConnector] = useState<IngestionConnectorDto | null>(null);
  const [connName, setConnName] = useState('');
  const [connType, setConnType] = useState('email_imap');
  const [connTopic, setConnTopic] = useState('imported-sources');
  const [connEnabled, setConnEnabled] = useState(true);
  const [savingConnector, setSavingConnector] = useState(false);

  // Type-specific config fields
  const [imapHost, setImapHost] = useState('imap.gmail.com');
  const [imapPort, setImapPort] = useState('993');
  const [imapUser, setImapUser] = useState('');
  const [imapPassword, setImapPassword] = useState('');
  const [imapFolder, setImapFolder] = useState('INBOX');
  const [imapTls, setImapTls] = useState(true);

  const [gmailAccessToken, setGmailAccessToken] = useState('');
  const [gmailClientId, setGmailClientId] = useState('');
  const [gmailClientSecret, setGmailClientSecret] = useState('');
  const [gmailRefreshToken, setGmailRefreshToken] = useState('');
  const [gmailQuery, setGmailQuery] = useState('');

  const [mboxPath, setMboxPath] = useState('');
  const [plaudApiUrl, setPlaudApiUrl] = useState('https://api.plaud.ai/v1/recordings');
  const [plaudApiKey, setPlaudApiKey] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpBearerToken, setMcpBearerToken] = useState('');
  const [mcpToolName, setMcpToolName] = useState('');

  // Direct Fixture / Payload Upload
  const [ingestTab, setIngestTab] = useState<DirectIngestTab>('email');
  const [ingestTopic, setIngestTopic] = useState('');
  const [emailFormat, setEmailFormat] = useState<'mbox' | 'eml'>('mbox');
  const [emailPayload, setEmailPayload] = useState('');
  const [plaudPayload, setPlaudPayload] = useState('');
  const [mcpSourceName, setMcpSourceName] = useState('external-mcp');
  const [mcpItemsPayload, setMcpItemsPayload] = useState('');
  const [mcpLiveUrl, setMcpLiveUrl] = useState('');
  const [mcpLiveToken, setMcpLiveToken] = useState('');
  const [mcpFetchLive, setMcpFetchLive] = useState(false);

  const [ingesting, setIngesting] = useState(false);
  const [ingestResult, setIngestResult] = useState<IngestResponse | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadConnectors = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.listConnectors();
      setConnectors(list);
      setSelectedConnectorId((prev) => {
        if (prev && list.some((c) => c.id === prev)) return prev;
        return list[0]?.id || '';
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load connectors');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadConnectors();
  }, [loadConnectors, refreshSignal]);

  const loadRuns = useCallback(async (connectorId: string) => {
    if (!connectorId) {
      setRuns([]);
      return;
    }
    setRunsLoading(true);
    try {
      const list = await api.listConnectorRuns(connectorId);
      setRuns(list);
    } catch {
      setRuns([]);
    } finally {
      setRunsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRuns(selectedConnectorId);
  }, [selectedConnectorId, loadRuns]);

  const resetFormFields = () => {
    setEditingConnector(null);
    setConnName('');
    setConnType('email_imap');
    setConnTopic('imported-sources');
    setConnEnabled(true);
    setImapHost('imap.gmail.com');
    setImapPort('993');
    setImapUser('');
    setImapPassword('');
    setImapFolder('INBOX');
    setImapTls(true);
    setGmailAccessToken('');
    setGmailClientId('');
    setGmailClientSecret('');
    setGmailRefreshToken('');
    setGmailQuery('');
    setMboxPath('');
    setPlaudApiUrl('https://api.plaud.ai/v1/recordings');
    setPlaudApiKey('');
    setMcpUrl('');
    setMcpBearerToken('');
    setMcpToolName('');
  };

  const openEditForm = (c: IngestionConnectorDto) => {
    resetFormFields();
    setEditingConnector(c);
    setConnName(c.name);
    setConnType(c.connector_type);
    setConnTopic(c.topic_slug || 'imported-sources');
    setConnEnabled(c.enabled);
    const cfg = c.config || {};
    setImapHost(String(cfg.host || 'imap.gmail.com'));
    setImapPort(String(cfg.port || 993));
    setImapUser(String(cfg.username || ''));
    setImapFolder(String(cfg.folder || 'INBOX'));
    setImapTls(cfg.tls !== false);
    setGmailClientId(String(cfg.client_id || ''));
    setGmailQuery(String(cfg.query || ''));
    setMboxPath(String(cfg.mbox_path || ''));
    setPlaudApiUrl(String(cfg.api_url || 'https://api.plaud.ai/v1/recordings'));
    setMcpUrl(String(cfg.mcp_url || ''));
    setMcpToolName(String(cfg.tool_name || ''));
    setShowForm(true);
  };

  const buildConfigPayload = (): Record<string, unknown> => {
    const cfg: Record<string, unknown> = {};
    if (connType === 'email_imap') {
      cfg.host = imapHost.trim();
      cfg.port = Number(imapPort) || 993;
      cfg.username = imapUser.trim();
      cfg.folder = imapFolder.trim() || 'INBOX';
      cfg.tls = imapTls;
      if (imapPassword.trim() && imapPassword.trim() !== '***') {
        cfg.password = imapPassword.trim();
      }
    } else if (connType === 'email_gmail') {
      if (gmailClientId.trim()) cfg.client_id = gmailClientId.trim();
      if (gmailQuery.trim()) cfg.query = gmailQuery.trim();
      if (gmailAccessToken.trim() && gmailAccessToken.trim() !== '***') {
        cfg.access_token = gmailAccessToken.trim();
      }
      if (gmailClientSecret.trim() && gmailClientSecret.trim() !== '***') {
        cfg.client_secret = gmailClientSecret.trim();
      }
      if (gmailRefreshToken.trim() && gmailRefreshToken.trim() !== '***') {
        cfg.refresh_token = gmailRefreshToken.trim();
      }
    } else if (connType === 'email_mbox') {
      if (mboxPath.trim()) cfg.mbox_path = mboxPath.trim();
    } else if (connType === 'plaud') {
      if (plaudApiUrl.trim()) cfg.api_url = plaudApiUrl.trim();
      if (plaudApiKey.trim() && plaudApiKey.trim() !== '***') {
        cfg.api_key = plaudApiKey.trim();
      }
    } else if (connType === 'mcp_source') {
      cfg.mcp_url = mcpUrl.trim();
      if (mcpToolName.trim()) cfg.tool_name = mcpToolName.trim();
      if (mcpBearerToken.trim() && mcpBearerToken.trim() !== '***') {
        cfg.bearer_token = mcpBearerToken.trim();
      }
    }
    return cfg;
  };

  const handleSaveConnector = async (e: FormEvent) => {
    e.preventDefault();
    if (!connName.trim()) return;
    setSavingConnector(true);
    try {
      const config = buildConfigPayload();
      if (editingConnector) {
        await api.updateConnector(editingConnector.id, {
          name: connName.trim(),
          topic_slug: connTopic.trim() || 'imported-sources',
          config,
          enabled: connEnabled,
        });
        onNotify('success', `Updated connector "${connName.trim()}".`);
      } else {
        const created = await api.createConnector({
          name: connName.trim(),
          connector_type: connType,
          topic_slug: connTopic.trim() || 'imported-sources',
          config,
          enabled: connEnabled,
        });
        setSelectedConnectorId(created.id);
        onNotify('success', `Created connector "${created.name}".`);
      }
      setShowForm(false);
      resetFormFields();
      await loadConnectors();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to save connector');
    } finally {
      setSavingConnector(false);
    }
  };

  const handleSyncNow = async (c: IngestionConnectorDto) => {
    setSyncingId(c.id);
    setSelectedConnectorId(c.id);
    try {
      const run = await api.syncConnector(c.id);
      onNotify(
        run.status === 'failed' ? 'error' : 'success',
        run.status === 'failed'
          ? `Sync failed: ${run.error || 'unknown error'}`
          : `Synced ${c.name}: ${run.memories_created} created, ${run.memories_skipped} skipped.`,
      );
      onDataMutated();
      await Promise.all([loadConnectors(), loadRuns(c.id)]);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Sync failed');
    } finally {
      setSyncingId(null);
    }
  };

  const handleDeleteConnector = async (c: IngestionConnectorDto) => {
    try {
      await api.deleteConnector(c.id);
      onNotify('info', `Deleted connector "${c.name}".`);
      await loadConnectors();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete connector');
    }
  };

  const handleFixtureFileUpload = async (file: File) => {
    const text = await file.text();
    const lower = file.name.toLowerCase();
    if (ingestTab === 'email') {
      setEmailPayload(text);
      if (lower.endsWith('.eml')) setEmailFormat('eml');
      else if (lower.endsWith('.mbox')) setEmailFormat('mbox');
    } else if (ingestTab === 'plaud') {
      setPlaudPayload(text);
    } else {
      setMcpItemsPayload(text);
    }
  };

  const handleDirectIngest = async (e: FormEvent) => {
    e.preventDefault();
    setIngesting(true);
    setIngestResult(null);
    try {
      let res: IngestResponse;
      const topic = ingestTopic.trim() || undefined;
      if (ingestTab === 'email') {
        if (!emailPayload.trim()) {
          throw new Error('Paste or upload MBOX/EML content first.');
        }
        res = await api.ingestEmail({
          format: emailFormat,
          content: emailPayload,
          topic,
        });
      } else if (ingestTab === 'plaud') {
        if (!plaudPayload.trim()) {
          throw new Error('Paste or upload a Plaud JSON payload first.');
        }
        const parsed = JSON.parse(plaudPayload) as unknown;
        if (Array.isArray(parsed)) {
          res = await api.ingestPlaud({
            recordings: parsed as Record<string, unknown>[],
            topic,
          });
        } else if (parsed && typeof parsed === 'object') {
          const obj = parsed as Record<string, unknown>;
          if (Array.isArray(obj.recordings)) {
            res = await api.ingestPlaud({
              recordings: obj.recordings as Record<string, unknown>[],
              topic: (obj.topic as string | undefined) || topic,
            });
          } else {
            res = await api.ingestPlaud({
              recording: obj,
              topic,
            });
          }
        } else {
          throw new Error('Plaud payload must be a JSON object or array.');
        }
      } else {
        if (mcpFetchLive) {
          if (!mcpLiveUrl.trim()) {
            throw new Error('Provide an external MCP server URL when fetch_live is enabled.');
          }
          res = await api.ingestMcp({
            source_name: mcpSourceName.trim() || 'external-mcp',
            mcp_url: mcpLiveUrl.trim(),
            bearer_token: mcpLiveToken.trim() || undefined,
            fetch_live: true,
            topic,
          });
        } else {
          if (!mcpItemsPayload.trim()) {
            throw new Error('Paste or upload MCP items JSON first.');
          }
          const parsed = JSON.parse(mcpItemsPayload) as unknown;
          if (Array.isArray(parsed)) {
            res = await api.ingestMcp({
              source_name: mcpSourceName.trim() || 'external-mcp',
              items: parsed as Record<string, unknown>[],
              topic,
            });
          } else if (parsed && typeof parsed === 'object') {
            const obj = parsed as Record<string, unknown>;
            res = await api.ingestMcp({
              source_name: (obj.source_name as string | undefined) || mcpSourceName.trim() || 'external-mcp',
              items: Array.isArray(obj.items)
                ? (obj.items as Record<string, unknown>[])
                : [obj],
              topic: (obj.topic as string | undefined) || topic,
            });
          } else {
            throw new Error('MCP items payload must be a JSON object or array.');
          }
        }
      }

      setIngestResult(res);
      onNotify(
        'success',
        `Ingested ${res.memories_created} memories (${res.memories_skipped} skipped as duplicates).`,
      );
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Ingestion failed');
    } finally {
      setIngesting(false);
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden" data-testid="connectors-view">
      <header className="shrink-0 border-b border-slate-800/80 bg-[#0c111d]/90 px-4 lg:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="pl-10 lg:pl-0">
          <h1 className="text-sm font-semibold text-slate-100 tracking-tight">
            Connectors & Typed Memory Ingestion
          </h1>
          <p className="text-[11px] text-slate-400">
            Configure Email (IMAP/Gmail/MBOX), Plaud, and External MCP sources or ingest fixtures directly
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="new-connector-btn"
            onClick={() => {
              resetFormFields();
              setShowForm((v) => !v);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs px-3 py-2 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Add Connector</span>
          </button>
          <button
            type="button"
            onClick={() => void loadConnectors()}
            className="p-2 rounded-xl bg-[#111827] border border-slate-800 text-slate-300 hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left Column: Connectors + Run History */}
          <div className="lg:col-span-6 space-y-5">
            {showForm && (
              <form
                onSubmit={handleSaveConnector}
                className="rounded-2xl bg-[#111827] border border-cyan-500/35 p-5 space-y-3.5 shadow-xl"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-cyan-400" />
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                      {editingConnector ? 'Edit Connector' : 'New Ingestion Connector'}
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowForm(false)}
                    className="p-1 rounded text-slate-400 hover:text-slate-100 cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    required
                    value={connName}
                    onChange={(e) => setConnName(e.target.value)}
                    placeholder="Connector name"
                    className="rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                  />
                  <select
                    value={connType}
                    disabled={Boolean(editingConnector)}
                    onChange={(e) => setConnType(e.target.value)}
                    className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200 disabled:opacity-60"
                  >
                    <option value="email_imap">Email (IMAP)</option>
                    <option value="email_gmail">Email (Gmail OAuth)</option>
                    <option value="email_mbox">Email (MBOX)</option>
                    <option value="plaud">Plaud Recordings</option>
                    <option value="mcp_source">External MCP Server</option>
                  </select>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-center">
                  <input
                    type="text"
                    value={connTopic}
                    onChange={(e) => setConnTopic(e.target.value)}
                    placeholder="Target topic slug"
                    className="rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                  />
                  <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={connEnabled}
                      onChange={(e) => setConnEnabled(e.target.checked)}
                      className="rounded border-slate-700 bg-slate-900"
                    />
                    <span>Enabled</span>
                  </label>
                </div>

                {/* Type-specific secret-safe config fields */}
                {connType === 'email_imap' && (
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={imapHost}
                      onChange={(e) => setImapHost(e.target.value)}
                      placeholder="IMAP Host"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="number"
                      value={imapPort}
                      onChange={(e) => setImapPort(e.target.value)}
                      placeholder="Port (993)"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="text"
                      value={imapUser}
                      onChange={(e) => setImapUser(e.target.value)}
                      placeholder="Username / Email"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="password"
                      value={imapPassword}
                      onChange={(e) => setImapPassword(e.target.value)}
                      placeholder={
                        editingConnector ? 'Password (leave blank to keep)' : 'App Password'
                      }
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="text"
                      value={imapFolder}
                      onChange={(e) => setImapFolder(e.target.value)}
                      placeholder="Folder (INBOX)"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <label className="inline-flex items-center gap-2 text-xs text-slate-300 px-2">
                      <input
                        type="checkbox"
                        checked={imapTls}
                        onChange={(e) => setImapTls(e.target.checked)}
                      />
                      <span>Use TLS</span>
                    </label>
                  </div>
                )}

                {connType === 'email_gmail' && (
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="password"
                      value={gmailAccessToken}
                      onChange={(e) => setGmailAccessToken(e.target.value)}
                      placeholder="Access Token (optional if refresh)"
                      className="col-span-2 rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="text"
                      value={gmailClientId}
                      onChange={(e) => setGmailClientId(e.target.value)}
                      placeholder="OAuth Client ID"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="password"
                      value={gmailClientSecret}
                      onChange={(e) => setGmailClientSecret(e.target.value)}
                      placeholder="OAuth Client Secret"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="password"
                      value={gmailRefreshToken}
                      onChange={(e) => setGmailRefreshToken(e.target.value)}
                      placeholder="Refresh Token"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="text"
                      value={gmailQuery}
                      onChange={(e) => setGmailQuery(e.target.value)}
                      placeholder="Gmail query (e.g. is:unread)"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                  </div>
                )}

                {connType === 'email_mbox' && (
                  <input
                    type="text"
                    value={mboxPath}
                    onChange={(e) => setMboxPath(e.target.value)}
                    placeholder="Server MBOX path (optional)"
                    className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs font-mono text-slate-100"
                  />
                )}

                {connType === 'plaud' && (
                  <div className="grid grid-cols-1 gap-2">
                    <input
                      type="url"
                      value={plaudApiUrl}
                      onChange={(e) => setPlaudApiUrl(e.target.value)}
                      placeholder="Plaud API URL"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <input
                      type="password"
                      value={plaudApiKey}
                      onChange={(e) => setPlaudApiKey(e.target.value)}
                      placeholder={editingConnector ? 'API Key (leave blank to keep)' : 'Plaud API Key'}
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                  </div>
                )}

                {connType === 'mcp_source' && (
                  <div className="grid grid-cols-1 gap-2">
                    <input
                      type="url"
                      required
                      value={mcpUrl}
                      onChange={(e) => setMcpUrl(e.target.value)}
                      placeholder="External MCP URL (https://...)"
                      className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="password"
                        value={mcpBearerToken}
                        onChange={(e) => setMcpBearerToken(e.target.value)}
                        placeholder={
                          editingConnector ? 'Bearer Token (blank to keep)' : 'Bearer Token (optional)'
                        }
                        className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                      />
                      <input
                        type="text"
                        value={mcpToolName}
                        onChange={(e) => setMcpToolName(e.target.value)}
                        placeholder="Optional tool name"
                        className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                      />
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between pt-1">
                  <span className="text-[10px] text-slate-500">
                    Secrets are redacted as *** in all API responses.
                  </span>
                  <button
                    type="submit"
                    disabled={savingConnector}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs px-3.5 py-1.5 cursor-pointer"
                  >
                    {savingConnector && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>{editingConnector ? 'Update Connector' : 'Save Connector'}</span>
                  </button>
                </div>
              </form>
            )}

            {/* Configured Connectors List */}
            <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Configured Connectors ({connectors.length})
              </h2>

              {connectors.length === 0 ? (
                <p className="text-xs text-slate-500 py-4">
                  No connectors configured yet. Click &quot;Add Connector&quot; or ingest fixtures on the right.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {connectors.map((c) => {
                    const active = c.id === selectedConnectorId;
                    const visibleConfig = Object.entries(c.config || {}).filter(
                      ([k, v]) => v !== '' && v !== null && (!SECRET_KEYS.has(k) || v === '***'),
                    );
                    return (
                      <div
                        key={c.id}
                        onClick={() => setSelectedConnectorId(c.id)}
                        className={`rounded-xl border p-3.5 space-y-2 cursor-pointer transition-colors ${
                          active
                            ? 'bg-slate-800/75 border-cyan-500/35'
                            : 'bg-[#090d16] border-slate-800/80 hover:bg-slate-800/35'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold text-slate-100 truncate">
                                {c.name}
                              </span>
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 font-mono">
                                {CONNECTOR_TYPE_LABELS[c.connector_type] || c.connector_type}
                              </span>
                              {!c.enabled && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                                  paused
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5">
                              Topic: <span className="font-mono text-slate-300">{c.topic_slug}</span> ·{' '}
                              {c.items_ingested} items · Status:{' '}
                              <span
                                className={
                                  c.last_status === 'error' || c.last_status === 'failed'
                                    ? 'text-rose-300'
                                    : c.last_status === 'ok' || c.last_status === 'completed'
                                      ? 'text-emerald-300'
                                      : 'text-slate-300'
                                }
                              >
                                {c.last_status}
                              </span>
                              {c.last_sync_at && ` · ${formatRelativeTime(c.last_sync_at)}`}
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={syncingId === c.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleSyncNow(c);
                              }}
                              className="inline-flex items-center gap-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/35 px-2.5 py-1 text-[11px] font-semibold text-cyan-200 cursor-pointer"
                            >
                              {syncingId === c.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Play className="h-3 w-3" />
                              )}
                              <span>Sync Now</span>
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openEditForm(c);
                              }}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
                              title="Edit connector"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteConnector(c);
                              }}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
                              title="Delete connector"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {visibleConfig.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {visibleConfig.map(([k, v]) => (
                              <span
                                key={k}
                                className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#111827] border border-slate-800 text-slate-400"
                              >
                                {k}={typeof v === 'string' ? v : JSON.stringify(v)}
                              </span>
                            ))}
                          </div>
                        )}

                        {c.last_error && (
                          <div className="text-[11px] text-rose-300 flex items-center gap-1.5">
                            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{c.last_error}</span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Connector Sync Run History */}
            <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-cyan-400" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Sync Run History
                </h2>
              </div>
              {!selectedConnectorId ? (
                <p className="text-xs text-slate-500">Select a connector to view sync runs.</p>
              ) : runsLoading ? (
                <div className="flex items-center gap-2 text-xs text-slate-400 py-3">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
                  <span>Loading run history...</span>
                </div>
              ) : runs.length === 0 ? (
                <p className="text-xs text-slate-500">No sync runs recorded for this connector.</p>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto">
                  {runs.map((r) => (
                    <div
                      key={r.id}
                      className="rounded-xl bg-[#090d16] border border-slate-800 px-3 py-2 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold uppercase ${
                            r.status === 'completed'
                              ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                              : r.status === 'failed'
                                ? 'bg-rose-500/15 border-rose-400/30 text-rose-300'
                                : 'bg-cyan-500/15 border-cyan-400/30 text-cyan-300'
                          }`}
                        >
                          {r.status}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {formatDateTime(r.started_at)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-300 font-mono">
                        processed={r.items_processed} · created={r.memories_created} · skipped=
                        {r.memories_skipped} · nodes={r.nodes_created}
                      </div>
                      {r.error && <div className="text-[11px] text-rose-300">{r.error}</div>}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Right Column: Direct Fixture / Payload Upload */}
          <div className="lg:col-span-6 space-y-5">
            <section className="rounded-2xl bg-[#111827] border border-slate-800/90 p-5 space-y-4">
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Direct Fixture & Payload Ingestion
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Ingest realistic MBOX/EML emails, Plaud transcripts, or External MCP items as typed memories
                </p>
              </div>

              {/* Tabs */}
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { id: 'email', label: 'Email (MBOX/EML)', icon: Mail },
                    { id: 'plaud', label: 'Plaud JSON', icon: Mic },
                    { id: 'mcp', label: 'External MCP', icon: Cpu },
                  ] as const
                ).map((t) => {
                  const Icon = t.icon;
                  const active = ingestTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      data-testid={`ingest-tab-${t.id}`}
                      onClick={() => {
                        setIngestTab(t.id);
                        setIngestResult(null);
                      }}
                      className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition-colors cursor-pointer ${
                        active
                          ? 'bg-cyan-500/15 border-cyan-400/40 text-cyan-200'
                          : 'bg-[#090d16] border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{t.label}</span>
                    </button>
                  );
                })}
              </div>

              <form onSubmit={handleDirectIngest} className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    value={ingestTopic}
                    onChange={(e) => setIngestTopic(e.target.value)}
                    placeholder="Topic slug override (optional)"
                    className="rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                  />

                  <div className="flex items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleFixtureFileUpload(f);
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 text-xs text-slate-200 cursor-pointer"
                    >
                      <Upload className="h-3.5 w-3.5 text-cyan-300" />
                      <span>Load Fixture File</span>
                    </button>
                  </div>
                </div>

                {ingestTab === 'email' && (
                  <>
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-slate-400">Format:</span>
                      <button
                        type="button"
                        onClick={() => setEmailFormat('mbox')}
                        className={`px-2.5 py-1 rounded-md border text-[11px] cursor-pointer ${
                          emailFormat === 'mbox'
                            ? 'bg-cyan-500/20 border-cyan-400/35 text-cyan-200'
                            : 'bg-[#090d16] border-slate-800 text-slate-400'
                        }`}
                      >
                        MBOX
                      </button>
                      <button
                        type="button"
                        onClick={() => setEmailFormat('eml')}
                        className={`px-2.5 py-1 rounded-md border text-[11px] cursor-pointer ${
                          emailFormat === 'eml'
                            ? 'bg-cyan-500/20 border-cyan-400/35 text-cyan-200'
                            : 'bg-[#090d16] border-slate-800 text-slate-400'
                        }`}
                      >
                        EML (RFC 5322)
                      </button>
                    </div>
                    <textarea
                      rows={11}
                      value={emailPayload}
                      onChange={(e) => setEmailPayload(e.target.value)}
                      placeholder="Paste raw MBOX or EML content here..."
                      className="w-full rounded-xl bg-[#090d16] border border-slate-800 p-3 text-xs font-mono text-slate-200"
                    />
                  </>
                )}

                {ingestTab === 'plaud' && (
                  <textarea
                    rows={12}
                    value={plaudPayload}
                    onChange={(e) => setPlaudPayload(e.target.value)}
                    placeholder='Paste Plaud JSON (e.g. {"recording_id": "plaud-001", "title": "Architecture Sync", "transcript": "...", "action_items": [...]})'
                    className="w-full rounded-xl bg-[#090d16] border border-slate-800 p-3 text-xs font-mono text-slate-200"
                  />
                )}

                {ingestTab === 'mcp' && (
                  <div className="space-y-2.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-center">
                      <input
                        type="text"
                        value={mcpSourceName}
                        onChange={(e) => setMcpSourceName(e.target.value)}
                        placeholder="Source name (e.g. notion-mcp)"
                        className="rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                      />
                      <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={mcpFetchLive}
                          onChange={(e) => setMcpFetchLive(e.target.checked)}
                        />
                        <span>Fetch Live from MCP URL (admin)</span>
                      </label>
                    </div>

                    {mcpFetchLive ? (
                      <div className="grid grid-cols-1 gap-2">
                        <input
                          type="url"
                          value={mcpLiveUrl}
                          onChange={(e) => setMcpLiveUrl(e.target.value)}
                          placeholder="External MCP HTTP URL (https://...)"
                          className="rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                        />
                        <input
                          type="password"
                          value={mcpLiveToken}
                          onChange={(e) => setMcpLiveToken(e.target.value)}
                          placeholder="Bearer token (optional)"
                          className="rounded-lg bg-[#090d16] border border-slate-800 px-3 py-1.5 text-xs text-slate-100"
                        />
                      </div>
                    ) : (
                      <textarea
                        rows={10}
                        value={mcpItemsPayload}
                        onChange={(e) => setMcpItemsPayload(e.target.value)}
                        placeholder='Paste MCP items JSON (e.g. {"source_name": "linear-mcp", "items": [{"external_id": "lin-42", "title": "...", "content": "..."}]})'
                        className="w-full rounded-xl bg-[#090d16] border border-slate-800 p-3 text-xs font-mono text-slate-200"
                      />
                    )}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={ingesting}
                  data-testid="submit-direct-ingest"
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-slate-950 font-semibold text-xs py-2.5 cursor-pointer"
                >
                  {ingesting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Upload className="h-4 w-4" />
                  )}
                  <span>Ingest as Typed Memories</span>
                </button>
              </form>

              {ingestResult && (
                <div className="rounded-xl bg-emerald-500/10 border border-emerald-400/30 p-3.5 text-xs text-emerald-200 flex items-start gap-2.5">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <div className="font-semibold">Ingestion Complete</div>
                    <div className="font-mono text-[11px] text-emerald-300/90">
                      processed={ingestResult.items_processed} · created=
                      {ingestResult.memories_created} · skipped={ingestResult.memories_skipped} ·
                      nodes={ingestResult.nodes_created} · edges={ingestResult.edges_created}
                    </div>
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
