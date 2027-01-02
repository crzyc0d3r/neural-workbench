import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type FormEvent } from 'react';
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
  Pencil,
  X,
  ExternalLink,
  KeyRound,
  ChevronUp,
  Archive,
  Braces,
  ChevronRight,
  Pause,
  Plug,
  Search,
  Check,
  Server,
} from 'lucide-react';
import { api } from '../lib/api';
import {
  ConnectorHistory, HistorySummary, connectorBatchSize, historyActive,
} from '../components/connectors/ConnectorHistory';
import { ConnectorEditor } from '../components/connectors/ConnectorEditor';
import { IncomingRecords } from '../components/connectors/IncomingRecords';
import { formatDateTime, formatRelativeTime } from '../lib/agents';
import { CopyButton } from '../components/CopyButton';
import type {
  ConnectorDefinition,
  IngestResponse,
  IngestionConnectorDto,
  IngestionRunDto,
  M365DeviceStartResponse,
  SyncJob,
} from '../types/api';

interface ConnectorsViewProps {
  refreshSignal: number;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
}

type DirectIngestTab = 'email' | 'plaud' | 'mcp';
type GmailAuthTab = 'app_password' | 'oauth';

const DEFAULT_PLAUD_MCP_URL = 'https://mcp.plaud.ai/mcp';

const M365_FOLDERS = ['Inbox', 'SentItems', 'Archive'] as const;

function MicrosoftLogo({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 21 21" className={className} aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" rx="1" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" rx="1" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" rx="1" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" rx="1" />
    </svg>
  );
}

function GoogleLogo({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#EA4335"
        d="M12 10.2v3.9h5.4c-.2 1.3-1.6 3.8-5.4 3.8-3.3 0-6-2.7-6-6s2.7-6 6-6c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.8 3.4 14.6 2.5 12 2.5 6.8 2.5 2.5 6.8 2.5 12s4.3 9.5 9.5 9.5c5.5 0 9.1-3.8 9.1-9.2 0-.6-.1-1.1-.2-1.6H12z"
      />
    </svg>
  );
}

function connectorKind(connector: IngestionConnectorDto) {
  if (connector.connector_type.startsWith('custom:')) return 'custom';
  if (connector.connector_type === 'email_imap' && String(connector.config?.host).toLowerCase() === 'imap.gmail.com') {
    return 'email_gmail';
  }
  return connector.connector_type;
}

function ConnectorIcon({ kind }: { kind: string }) {
  const icons: Record<string, ComponentType<{ className?: string }>> = {
    email_m365: MicrosoftLogo, email_gmail: GoogleLogo, email_imap: Mail, email_mbox: Archive,
    mcp_source: Server, custom: Braces, plaud: Mic,
  };
  const Icon = Object.hasOwn(icons, kind) ? icons[kind] : Plug;
  return (
    <span className="shrink-0 size-9 flex items-center justify-center rounded-lg border ui-divider bg-[var(--bg-subtle)] text-[var(--accent)]">
      <Icon className="size-[18px]" />
    </span>
  );
}

function needsAttention(connector: IngestionConnectorDto) {
  return connector.enabled && Boolean(connector.last_error || /pending|error|failed/i.test(connector.last_status));
}

function RunStatus({ status }: { status: string }) {
  const ok = /^(ok|connected|completed|authorized)$/.test(status);
  const color = ok ? 'var(--success)' : /error|failed/.test(status) ? 'var(--danger)'
    : /pending|running/.test(status) ? 'var(--warning)' : 'var(--text-muted)';
  const label = status === 'ok' ? 'Healthy' : status === 'never' ? 'Ready' :
    status.startsWith('pending') ? 'Sign in' : status.replaceAll('_', ' ');
  return (
    <span className="inline-flex items-center gap-2 text-xs whitespace-nowrap capitalize" title={status}>
      <span className="size-1.5 rounded-full" style={{ backgroundColor: color }} />
      {label}
    </span>
  );
}

export function ConnectorsView({ refreshSignal, onNotify, onDataMutated }: ConnectorsViewProps) {
  const [connectors, setConnectors] = useState<IngestionConnectorDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedConnectorId, setSelectedConnectorId] = useState<string>('');
  const [runs, setRuns] = useState<IngestionRunDto[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [historyId, setHistoryId] = useState('');
  const [jobs, setJobs] = useState<SyncJob[]>();
  const jobsByConnector = useMemo(() => new Map(jobs?.map(job => [job.connector_id, job])), [jobs]);
  const historyConnector = connectors.find(c => c.id === historyId);
  const pollInterval = historyId || jobs?.some(job => historyActive(job) && job.status !== 'paused')
    ? 3000 : jobs ? 15000 : 0;
  const [syncingId, setSyncingId] = useState<string | null>(null);

  // =========================================================================
  // 1. Zero-Azure-ID Microsoft 365 Modal State
  // =========================================================================
  const [showM365Modal, setShowM365Modal] = useState(false);
  const [m365ConnectorId, setM365ConnectorId] = useState<string | undefined>(undefined);
  const [m365Name, setM365Name] = useState('Microsoft 365');
  const [m365Folder, setM365Folder] = useState('Inbox');
  const [m365Topic, setM365Topic] = useState('m365-email');
  // Optional corporate Azure overrides (tucked inside collapsed <details>)
  const [m365CustomClientId, setM365CustomClientId] = useState('');
  const [m365CustomTenantId, setM365CustomTenantId] = useState('');
  const [m365CustomClientSecret, setM365CustomClientSecret] = useState('');

  const [m365Starting, setM365Starting] = useState(false);
  const [m365Error, setM365Error] = useState<string | null>(null);
  const [deviceFlow, setDeviceFlow] = useState<M365DeviceStartResponse | null>(null);
  const [devicePolling, setDevicePolling] = useState(false);
  const [m365WaitingPopup, setM365WaitingPopup] = useState(false);
  const [m365Connected, setM365Connected] = useState<{
    connectorId: string;
    accountEmail: string;
    accountName?: string | null;
  } | null>(null);

  // =========================================================================
  // 2. Effortless Google Gmail Modal State (2-Field App Password + OAuth Tab)
  // =========================================================================
  const [googleClientConfigured, setGoogleClientConfigured] = useState(false);
  const [showGmailModal, setShowGmailModal] = useState(false);
  const [gmailTab, setGmailTab] = useState<GmailAuthTab>('app_password');
  const [gmailConnectorId, setGmailConnectorId] = useState<string | undefined>(undefined);
  const [gmailExistingHasClientId, setGmailExistingHasClientId] = useState(false);
  const [gmailAddress, setGmailAddress] = useState('');
  const [gmailAppPassword, setGmailAppPassword] = useState('');
  const [gmailTopic, setGmailTopic] = useState('gmail-email');
  const [gmailQuery, setGmailQuery] = useState('');
  const [gmailCustomClientId, setGmailCustomClientId] = useState('');
  const [gmailCustomClientSecret, setGmailCustomClientSecret] = useState('');
  const [gmailSaving, setGmailSaving] = useState(false);
  const [gmailWaitingPopup, setGmailWaitingPopup] = useState(false);
  const [gmailOAuthStarted, setGmailOAuthStarted] = useState(false);
  const [gmailPasteCodeOrUrl, setGmailPasteCodeOrUrl] = useState('');
  const [gmailExchanging, setGmailExchanging] = useState(false);
  const [gmailError, setGmailError] = useState<string | null>(null);
  const [gmailConnected, setGmailConnected] = useState<{
    connectorId: string;
    accountEmail: string;
  } | null>(null);

  // =========================================================================
  // Plaud MCP OAuth 2.1 + Streamable HTTP Modal State
  const [showPlaudModal, setShowPlaudModal] = useState(false);
  const [plaudConnectorId, setPlaudConnectorId] = useState<string | undefined>(undefined);
  const [plaudName, setPlaudName] = useState('Plaud Voice Notes');
  const [plaudTopic, setPlaudTopic] = useState('plaud-notes');
  const [plaudMcpUrl, setPlaudMcpUrl] = useState(DEFAULT_PLAUD_MCP_URL);
  const [plaudBearerToken, setPlaudBearerToken] = useState('');
  const [plaudMaxItems, setPlaudMaxItems] = useState('50');
  const [plaudEnabled, setPlaudEnabled] = useState(true);
  const [plaudSaving, setPlaudSaving] = useState(false);
  const [plaudWaitingPopup, setPlaudWaitingPopup] = useState(false);
  const [plaudOAuthStarted, setPlaudOAuthStarted] = useState(false);
  const [plaudPasteCodeOrUrl, setPlaudPasteCodeOrUrl] = useState('');
  const [plaudExchanging, setPlaudExchanging] = useState(false);
  const [plaudError, setPlaudError] = useState<string | null>(null);
  const [plaudConnected, setPlaudConnected] = useState<{
    connectorId: string;
    accountEmail: string;
    accountName?: string | null;
  } | null>(null);

  // =========================================================================
  // 4. Collapsible Direct File / Fixture Import Drawer
  // =========================================================================
  const [showDirectIngest, setShowDirectIngest] = useState(false);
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
  const oauthPopupRef = useRef<Window | null>(null);
  const pollInFlightRef = useRef(false);

  const isRemoteHttp = useMemo(
    () =>
      typeof window !== 'undefined' &&
      window.location.protocol === 'http:' &&
      window.location.hostname !== 'localhost' &&
      window.location.hostname !== '127.0.0.1',
    [],
  );

  const m365RedirectUri = useMemo(
    () =>
      typeof window === 'undefined'
        ? '/api/connectors/m365/oauth/callback'
        : `${window.location.origin}/api/connectors/m365/oauth/callback`,
    [],
  );
  const gmailRedirectUri = useMemo(() => {
    if (typeof window === 'undefined') return '/api/connectors/gmail/oauth/callback';
    if (isRemoteHttp) {
      return `http://localhost:${window.location.port || '8787'}/api/connectors/gmail/oauth/callback`;
    }
    return `${window.location.origin}/api/connectors/gmail/oauth/callback`;
  }, [isRemoteHttp]);

  const plaudRedirectUri = useMemo(
    () =>
      typeof window === 'undefined'
        ? '/api/connectors/plaud/oauth/callback'
        : `${window.location.origin}/api/connectors/plaud/oauth/callback`,
    [],
  );

  const catalogRef = useRef<HTMLInputElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const requestId = useRef(0);
  const historyRequestId = useRef(0);
  const [catalog, setCatalog] = useState<ConnectorDefinition[]>([]);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ definition: ConnectorDefinition; existing?: IngestionConnectorDto } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [runError, setRunError] = useState('');

  const inventoryPending = useRef(false);
  const loadConnectors = useCallback(async (silent = false) => {
    if (silent && inventoryPending.current) return [];
    const id = ++requestId.current;
    inventoryPending.current = true;
    if (!silent) setLoading(true);
    try {
      const { connectors: list, catalog, oauth_defaults, sync_jobs } = await api.getConnectorInventory();
      if (id === requestId.current) {
        setConnectors(list);
        setJobs(sync_jobs);
        setCatalog(catalog);
        setGoogleClientConfigured(Boolean(oauth_defaults?.google_client_id_configured));
        setLoadError('');
      }
      return list;
    } catch (err) {
      if (id === requestId.current) setLoadError(err instanceof Error ? err.message : 'Try again.');
      return [];
    } finally {
      if (id === requestId.current) {
        inventoryPending.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadConnectors();
  }, [loadConnectors, refreshSignal]);

  useEffect(() => {
    if (!pollInterval) return;
    const poll = () => {
      if (!document.hidden) void loadConnectors(true);
    };
    const timer = window.setInterval(poll, pollInterval);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [pollInterval, loadConnectors]);

  function historyChanged(result?: SyncJob) {
    if (result) {
      // A GET started before the mutation cannot replace its response.
      ++requestId.current;
      inventoryPending.current = false;
      setLoading(false);
      setJobs(current => [...(current ?? []).filter(job => job.connector_id !== result.connector_id), result]);
      onDataMutated();
    } else {
      void loadConnectors();
    }
  }

  const loadRuns = useCallback(async (connectorId: string) => {
    const id = ++historyRequestId.current;
    setRunError('');
    if (!connectorId) {
      setRuns([]);
      setRunsLoading(false);
      return;
    }
    setRunsLoading(true);
    try {
      const list = await api.listConnectorRuns(connectorId);
      if (id === historyRequestId.current) setRuns(list);
    } catch (err) {
      if (id === historyRequestId.current) {
        setRuns([]);
        setRunError(err instanceof Error ? err.message : 'Could not load history.');
      }
    } finally {
      if (id === historyRequestId.current) setRunsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRuns(selectedConnectorId);
  }, [selectedConnectorId, loadRuns, refreshSignal]);

  const closeAllModals = useCallback(() => {
    setShowM365Modal(false);
    setDevicePolling(false);
    setM365WaitingPopup(false);
    setShowGmailModal(false);
    setGmailWaitingPopup(false);
    setShowPlaudModal(false);
    setPlaudWaitingPopup(false);
    setEditor(null);
    setHistoryId('');
  }, []);

  // Dismiss any open modal cleanly on Escape
  useEffect(() => {
    if (!showM365Modal && !showGmailModal && !showPlaudModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeAllModals();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showM365Modal, showGmailModal, showPlaudModal, closeAllModals]);

  // Listen for OAuth popup callbacks (`brain_m365_oauth_complete`, `brain_gmail_oauth_complete`, `brain_plaud_oauth_complete`)
  useEffect(() => {
    const handleMessage = (ev: MessageEvent) => {
      const data = ev.data as
        | {
            type?: string;
            ok?: boolean;
            connector_id?: string;
            account_email?: string;
            account_name?: string;
            error?: string;
          }
        | undefined;
      if (!data || !data.type) return;

      if (
        data.type !== 'brain_m365_oauth_complete' &&
        data.type !== 'brain_gmail_oauth_complete' &&
        data.type !== 'brain_plaud_oauth_complete'
      ) {
        return;
      }

      try {
        if (oauthPopupRef.current && !oauthPopupRef.current.closed) {
          oauthPopupRef.current.close();
        }
      } catch {
        // ignore cross-origin popup close errors
      }
      oauthPopupRef.current = null;

      if (data.type === 'brain_m365_oauth_complete') {
        setM365WaitingPopup(false);
        if (data.ok) {
          const email = data.account_email || 'Microsoft 365 Account';
          const cid = data.connector_id || m365ConnectorId || '';
          setM365Error(null);
          if (cid) {
            setM365ConnectorId(cid);
            setSelectedConnectorId(cid);
          }
          setM365Connected({
            connectorId: cid,
            accountEmail: email,
            accountName: data.account_name ?? null,
          });
          onNotify('success', `Connected Microsoft 365 as ${email}.`);
          onDataMutated();
          void loadConnectors();
        } else {
          const errMsg = data.error || 'Microsoft 365 sign-in did not complete.';
          setM365Error(errMsg);
          onNotify('error', errMsg);
        }
      } else if (data.type === 'brain_gmail_oauth_complete') {
        setGmailWaitingPopup(false);
        if (data.ok) {
          const email = data.account_email || 'Gmail Account';
          const cid = data.connector_id || gmailConnectorId || '';
          setGmailError(null);
          if (cid) {
            setGmailConnectorId(cid);
            setSelectedConnectorId(cid);
          }
          setGmailConnected({
            connectorId: cid,
            accountEmail: email,
          });
          onNotify('success', `Connected Gmail as ${email}.`);
          onDataMutated();
          void loadConnectors();
        } else {
          const errMsg = data.error || 'Google sign-in did not complete.';
          setGmailError(errMsg);
          onNotify('error', errMsg);
        }
      } else if (data.type === 'brain_plaud_oauth_complete') {
        setPlaudWaitingPopup(false);
        if (data.ok) {
          const email = data.account_email || 'Plaud Account';
          const cid = data.connector_id || plaudConnectorId || '';
          setPlaudError(null);
          if (cid) {
            setPlaudConnectorId(cid);
            setSelectedConnectorId(cid);
          }
          setPlaudConnected({
            connectorId: cid,
            accountEmail: email,
            accountName: data.account_name ?? null,
          });
          onNotify('success', `Connected Plaud MCP as ${email}.`);
          onDataMutated();
          void loadConnectors();
        } else {
          const errMsg = data.error || 'Plaud MCP sign-in did not complete.';
          setPlaudError(errMsg);
          onNotify('error', errMsg);
        }
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [gmailConnectorId, loadConnectors, m365ConnectorId, onDataMutated, onNotify, plaudConnectorId]);

  // Automatic live polling for Microsoft 365 Device Code flow
  const executeDevicePollOnce = useCallback(
    async (connectorId: string) => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await api.pollM365DeviceCode(connectorId);
        if (res.status === 'connected') {
          const email = res.account_email || 'Microsoft 365 Account';
          setDevicePolling(false);
          setDeviceFlow(null);
          setM365Error(null);
          setM365Connected({
            connectorId: res.connector_id || connectorId,
            accountEmail: email,
            accountName: res.account_name ?? null,
          });
          setSelectedConnectorId(res.connector_id || connectorId);
          onNotify('success', `Connected Microsoft 365 as ${email}.`);
          onDataMutated();
          await loadConnectors();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Device code check failed';
        setDevicePolling(false);
        setM365Error(msg);
      } finally {
        pollInFlightRef.current = false;
      }
    },
    [loadConnectors, onDataMutated, onNotify],
  );

  useEffect(() => {
    if (!showM365Modal || !deviceFlow || !devicePolling || m365Connected) return;
    const intervalMs = Math.max(2, deviceFlow.interval || 5) * 1000;
    const timer = window.setInterval(() => {
      void executeDevicePollOnce(deviceFlow.connector_id);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [showM365Modal, deviceFlow, devicePolling, m365Connected, executeDevicePollOnce]);

  // =========================================================================
  // Openers for Each Friendly Dialog
  // =========================================================================
  const openM365Modal = (existing?: IngestionConnectorDto) => {
    closeAllModals();
    setM365Error(null);
    setDeviceFlow(null);
    setDevicePolling(false);
    setM365WaitingPopup(false);
    setM365Connected(null);
    setM365CustomClientSecret('');

    if (existing) {
      const cfg = existing.config || {};
      setM365ConnectorId(existing.id);
      setM365Name(existing.name || 'Microsoft 365');
      setM365Folder(String(cfg.folder || 'Inbox'));
      setM365Topic(existing.topic_slug || 'm365-email');
      setM365CustomClientId('');
      setM365CustomTenantId('');
    } else {
      setM365ConnectorId(undefined);
      setM365Name('Microsoft 365');
      setM365Folder('Inbox');
      setM365Topic('m365-email');
      setM365CustomClientId('');
      setM365CustomTenantId('');
    }
    setShowM365Modal(true);
  };

  const openGmailModal = (existing?: IngestionConnectorDto) => {
    closeAllModals();
    setGmailError(null);
    setGmailConnected(null);
    setGmailWaitingPopup(false);
    setGmailOAuthStarted(false);
    setGmailPasteCodeOrUrl('');
    setGmailExchanging(false);
    setGmailAppPassword('');
    setGmailCustomClientSecret('');

    if (existing) {
      const cfg = existing.config || {};
      const existingClientId = String(cfg.client_id || '').trim();
      setGmailConnectorId(existing.id);
      setGmailExistingHasClientId(Boolean(existingClientId));
      setGmailTopic(existing.topic_slug || 'gmail-email');
      setGmailAddress(String(cfg.username || cfg.account_email || ''));
      setGmailQuery(String(cfg.query || ''));
      setGmailCustomClientId(existingClientId);
      setGmailTab(existing.connector_type === 'email_gmail' ? 'oauth' : 'app_password');
    } else {
      setGmailConnectorId(undefined);
      setGmailExistingHasClientId(false);
      setGmailTopic('gmail-email');
      setGmailAddress('');
      setGmailQuery('');
      setGmailCustomClientId('');
      setGmailTab('app_password');
    }
    setShowGmailModal(true);
  };

  const openPlaudModal = (existing?: IngestionConnectorDto) => {
    closeAllModals();
    setPlaudError(null);
    setPlaudConnected(null);
    setPlaudWaitingPopup(false);
    setPlaudOAuthStarted(false);
    setPlaudPasteCodeOrUrl('');
    setPlaudExchanging(false);
    setPlaudBearerToken('');

    if (existing) {
      const cfg = existing.config || {};
      setPlaudConnectorId(existing.id);
      setPlaudName(existing.name || 'Plaud Voice Notes');
      setPlaudTopic(existing.topic_slug || 'plaud-notes');
      setPlaudMcpUrl(String(cfg.mcp_url || DEFAULT_PLAUD_MCP_URL));
      setPlaudMaxItems(String(cfg.max_items || 50));
      setPlaudEnabled(existing.enabled);
    } else {
      setPlaudConnectorId(undefined);
      setPlaudName('Plaud Voice Notes');
      setPlaudTopic('plaud-notes');
      setPlaudMcpUrl(DEFAULT_PLAUD_MCP_URL);
      setPlaudMaxItems('50');
      setPlaudEnabled(true);
    }
    setShowPlaudModal(true);
  };

  const openConnector = (kind: string, existing?: IngestionConnectorDto) => {
    closeAllModals();
    if (kind === 'email_m365') return openM365Modal(existing);
    if (kind === 'email_gmail') return openGmailModal(existing);
    if (kind === 'plaud') return openPlaudModal(existing);
    openSettings(kind, existing);
  };

  const openSettings = (kind: string, existing?: IngestionConnectorDto) => {
    const definition = catalog.find((item) => item.connector_type === kind) || {
      connector_type: kind,
      label: kind,
      category: 'Integration',
      description: 'Update this connector’s settings.',
      default_topic: existing?.topic_slug || 'imported-sources',
      mode: 'sync',
      fields: [],
    };
    setEditor({ definition, existing });
  };

  const toggleEnabled = async (connector: IngestionConnectorDto) => {
    setBusyId(connector.id);
    try {
      const updated = await api.updateConnector(connector.id, { enabled: !connector.enabled });
      setConnectors((prev) => prev.map((c) => c.id === updated.id ? updated : c));
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not change connector status.');
    } finally {
      setBusyId(null);
    }
  };

  // =========================================================================
  // Action Handlers: M365, Gmail, Standard Email, Sync, Delete
  // =========================================================================
  const handleStartM365SignIn = async () => {
    setM365Starting(true);
    setM365Error(null);
    setM365Connected(null);
    try {
      // Zero Azure Client ID required — backend uses built-in Microsoft public client ID!
      const res = await api.startM365DeviceCode({
        connector_id: m365ConnectorId,
        name: m365Name.trim() || 'Microsoft 365',
        folder: m365Folder || 'Inbox',
        topic_slug: m365Topic.trim() || 'm365-email',
        ...(m365CustomClientId.trim() ? { client_id: m365CustomClientId.trim() } : {}),
        ...(m365CustomTenantId.trim() ? { tenant_id: m365CustomTenantId.trim() } : {}),
      });
      setM365ConnectorId(res.connector_id);
      setSelectedConnectorId(res.connector_id);
      setDeviceFlow(res);
      setDevicePolling(true);
      await loadConnectors();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not start Microsoft 365 sign-in';
      setM365Error(msg);
      onNotify('error', msg);
    } finally {
      setM365Starting(false);
    }
  };

  const handleStartM365CorporateRedirect = async () => {
    setM365Starting(true);
    setM365Error(null);
    setM365Connected(null);
    try {
      const res = await api.startM365OAuth({
        connector_id: m365ConnectorId,
        name: m365Name.trim() || 'Microsoft 365',
        folder: m365Folder || 'Inbox',
        topic_slug: m365Topic.trim() || 'm365-email',
        redirect_uri: m365RedirectUri,
        ...(m365CustomClientId.trim() ? { client_id: m365CustomClientId.trim() } : {}),
        ...(m365CustomTenantId.trim() ? { tenant_id: m365CustomTenantId.trim() } : {}),
        ...(m365CustomClientSecret.trim() ? { client_secret: m365CustomClientSecret.trim() } : {}),
      });
      setM365ConnectorId(res.connector_id);
      setSelectedConnectorId(res.connector_id);

      const w = 560;
      const h = 700;
      const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
      const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
      oauthPopupRef.current = window.open(
        res.auth_url,
        'brain_m365_oauth',
        `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`,
      );
      setM365WaitingPopup(true);
      await loadConnectors();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not start Microsoft OAuth redirect';
      setM365Error(msg);
      onNotify('error', msg);
    } finally {
      setM365Starting(false);
    }
  };

  const handleConnectGmailAppPassword = async (e: FormEvent) => {
    e.preventDefault();
    const email = gmailAddress.trim();
    // Strip spaces from Google's 16-char `xxxx xxxx xxxx xxxx` App Password display
    const cleanedPass = gmailAppPassword.replace(/\s+/g, '');
    if (!email) {
      setGmailError('Enter your Gmail address.');
      return;
    }
    if (!gmailConnectorId && !cleanedPass) {
      setGmailError('Enter your 16-character Google App Password.');
      return;
    }

    setGmailSaving(true);
    setGmailError(null);
    let savedId = gmailConnectorId;
    try {
      const cfg: Record<string, unknown> = {
        host: 'imap.gmail.com',
        port: 993,
        tls: true,
        username: email,
        folder: 'INBOX',
      };
      if (cleanedPass) {
        cfg.password = cleanedPass;
      }

      let saved: IngestionConnectorDto;
      if (gmailConnectorId) {
        saved = await api.updateConnector(gmailConnectorId, {
          name: `Gmail (${email})`,
          connector_type: 'email_imap',
          topic_slug: gmailTopic.trim() || 'gmail-email',
          config: cfg,
          enabled: true,
        });
      } else {
        saved = await api.createConnector({
          name: `Gmail (${email})`,
          connector_type: 'email_imap',
          topic_slug: gmailTopic.trim() || 'gmail-email',
          config: cfg,
          enabled: true,
        });
      }

      savedId = saved.id;
      setGmailConnectorId(saved.id);
      setSelectedConnectorId(saved.id);

      // Verify credentials immediately before closing the dialog!
      const run = await api.syncConnector(saved.id);
      if (run.status === 'failed') {
        throw new Error(
          run.error ||
            'Google rejected the login. Make sure you pasted a 16-character Google App Password rather than your normal Google password.',
        );
      }

      await Promise.all([loadConnectors(), loadRuns(saved.id)]);
      onDataMutated();
      onNotify('success', `Connected Gmail (${email}): ${run.memories_created} emails synced.`);
      setGmailConnected({ connectorId: saved.id, accountEmail: email });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to connect Gmail';
      setGmailError(msg);
      // Quietly refresh list/runs in background while keeping modal open for 1-click fix
      void loadConnectors();
      if (savedId) {
        void loadRuns(savedId);
      }
    } finally {
      setGmailSaving(false);
    }
  };

  const needsGoogleClientIdInput = !googleClientConfigured && !gmailExistingHasClientId;

  const handleStartGmailOAuth = async () => {
    if (needsGoogleClientIdInput && !gmailCustomClientId.trim()) {
      setGmailError(
        'Enter your Google OAuth Client ID below, or switch to the Instant App Password tab (no Google Cloud setup needed).',
      );
      return;
    }
    setGmailSaving(true);
    setGmailError(null);
    try {
      const res = await api.startGmailOAuth({
        connector_id: gmailConnectorId,
        name: 'Google Gmail',
        topic_slug: gmailTopic.trim() || 'gmail-email',
        redirect_uri: gmailRedirectUri,
        query: gmailQuery.trim() || undefined,
        ...(gmailCustomClientId.trim() ? { client_id: gmailCustomClientId.trim() } : {}),
        ...(gmailCustomClientSecret.trim()
          ? { client_secret: gmailCustomClientSecret.trim() }
          : {}),
      });
      setGmailConnectorId(res.connector_id);
      setSelectedConnectorId(res.connector_id);
      setGmailOAuthStarted(true);

      const w = 540;
      const h = 680;
      const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
      const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
      oauthPopupRef.current = window.open(
        res.auth_url,
        'brain_gmail_oauth',
        `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`,
      );
      setGmailWaitingPopup(true);
      await loadConnectors();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not start Google OAuth';
      setGmailError(msg);
    } finally {
      setGmailSaving(false);
    }
  };

  const handleExchangeGmailOAuth = async () => {
    if (!gmailPasteCodeOrUrl.trim()) {
      setGmailError('Paste the redirect URL (http://localhost:8787/...) or authorization code first.');
      return;
    }
    setGmailExchanging(true);
    setGmailError(null);
    try {
      const res = await api.exchangeGmailOAuth({
        connector_id: gmailConnectorId,
        code_or_url: gmailPasteCodeOrUrl.trim(),
      });
      try {
        if (oauthPopupRef.current && !oauthPopupRef.current.closed) {
          oauthPopupRef.current.close();
        }
      } catch {
        // ignore cross-origin close
      }
      oauthPopupRef.current = null;
      setGmailWaitingPopup(false);
      setGmailOAuthStarted(false);
      setGmailPasteCodeOrUrl('');
      setGmailConnectorId(res.connector_id);
      setSelectedConnectorId(res.connector_id);
      setGmailConnected({
        connectorId: res.connector_id,
        accountEmail: res.account_email,
      });
      onDataMutated();
      onNotify('success', `Connected Gmail as ${res.account_email}.`);
      await loadConnectors();
      void handleSyncById(res.connector_id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to complete Google sign-in';
      setGmailError(msg);
    } finally {
      setGmailExchanging(false);
    }
  };

  const handleStartPlaudOAuth = async () => {
    setPlaudSaving(true);
    setPlaudError(null);
    setPlaudConnected(null);
    try {
      const mcpEndpoint = plaudMcpUrl.trim() || DEFAULT_PLAUD_MCP_URL;
      const maxItemsNum = Math.min(200, Math.max(1, Number(plaudMaxItems) || 50));
      const res = await api.startPlaudOAuth({
        connector_id: plaudConnectorId,
        name: plaudName.trim() || 'Plaud Voice Notes',
        topic_slug: plaudTopic.trim() || 'plaud-notes',
        mcp_url: mcpEndpoint,
        redirect_uri: plaudRedirectUri,
        max_items: maxItemsNum,
      });
      setPlaudConnectorId(res.connector_id);
      setSelectedConnectorId(res.connector_id);
      setPlaudOAuthStarted(true);

      const w = 540;
      const h = 700;
      const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
      const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
      oauthPopupRef.current = window.open(
        res.auth_url,
        'brain_plaud_oauth',
        `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`,
      );
      setPlaudWaitingPopup(true);
      await loadConnectors();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not start Plaud MCP sign-in';
      setPlaudError(msg);
      onNotify('error', msg);
    } finally {
      setPlaudSaving(false);
    }
  };

  const handleExchangePlaudOAuth = async () => {
    if (!plaudPasteCodeOrUrl.trim()) {
      setPlaudError('Paste the redirect URL (/api/connectors/plaud/oauth/callback?code=...) or authorization code first.');
      return;
    }
    setPlaudExchanging(true);
    setPlaudError(null);
    try {
      const res = await api.exchangePlaudOAuth({
        connector_id: plaudConnectorId,
        code_or_url: plaudPasteCodeOrUrl.trim(),
      });
      try {
        if (oauthPopupRef.current && !oauthPopupRef.current.closed) {
          oauthPopupRef.current.close();
        }
      } catch {
        // ignore cross-origin close
      }
      oauthPopupRef.current = null;
      setPlaudWaitingPopup(false);
      setPlaudOAuthStarted(false);
      setPlaudPasteCodeOrUrl('');
      setPlaudConnectorId(res.connector_id);
      setSelectedConnectorId(res.connector_id);
      setPlaudConnected({
        connectorId: res.connector_id,
        accountEmail: res.account_email,
        accountName: res.account_name ?? null,
      });
      onDataMutated();
      onNotify('success', `Connected Plaud MCP as ${res.account_email}.`);
      await loadConnectors();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to complete Plaud MCP sign-in';
      setPlaudError(msg);
    } finally {
      setPlaudExchanging(false);
    }
  };

  const handleSavePlaudSettings = async (e: FormEvent) => {
    e.preventDefault();
    setPlaudSaving(true);
    setPlaudError(null);
    try {
      const resolvedName = plaudName.trim() || 'Plaud Voice Notes';
      const resolvedTopic = plaudTopic.trim() || 'plaud-notes';
      const mcpEndpoint = plaudMcpUrl.trim() || DEFAULT_PLAUD_MCP_URL;
      const maxItemsNum = Math.min(200, Math.max(1, Number(plaudMaxItems) || 50));
      const cfg: Record<string, unknown> = {
        mcp_url: mcpEndpoint,
        max_items: maxItemsNum,
      };
      if (plaudBearerToken.trim() && plaudBearerToken.trim() !== '***') {
        cfg.bearer_token = plaudBearerToken.trim();
      }

      if (plaudConnectorId) {
        await api.updateConnector(plaudConnectorId, {
          name: resolvedName,
          topic_slug: resolvedTopic,
          config: cfg,
          enabled: plaudEnabled,
        });
        onNotify('success', `Updated "${resolvedName}".`);
      } else {
        const created = await api.createConnector({
          name: resolvedName,
          connector_type: 'plaud',
          topic_slug: resolvedTopic,
          config: cfg,
          enabled: plaudEnabled,
        });
        setPlaudConnectorId(created.id);
        setSelectedConnectorId(created.id);
        onNotify('success', `Configured Plaud MCP connector "${created.name}".`);
      }
      closeAllModals();
      await loadConnectors();
      onDataMutated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save Plaud MCP connector';
      setPlaudError(msg);
    } finally {
      setPlaudSaving(false);
    }
  };

  const handleSyncNow = async (c: IngestionConnectorDto) => {
    if (historyActive(jobsByConnector.get(c.id))) {
      setHistoryId(c.id);
      return;
    }
    setSyncingId(c.id);
    setSelectedConnectorId(c.id);
    try {
      const run = await api.syncConnector(c.id);
      onNotify(
        run.status === 'failed' ? 'error' : 'success',
        run.status === 'failed'
          ? `Sync failed: ${run.error || 'unknown error'}`
          : `One batch from ${c.name} · ${run.memories_created} new · ${run.memories_skipped} skipped.`,
      );
      onDataMutated();
      await Promise.all([loadConnectors(), loadRuns(c.id)]);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Sync failed');
      await Promise.all([loadConnectors(), loadRuns(c.id)]);
    } finally {
      setSyncingId(null);
    }
  };

  const handleSyncById = async (connectorId: string) => {
    const existing = connectors.find((item) => item.id === connectorId);
    if (existing) {
      await handleSyncNow(existing);
      return;
    }
    const latest = await loadConnectors();
    const found = latest.find((item) => item.id === connectorId);
    if (found) {
      await handleSyncNow(found);
    }
  };

  const handleDeleteConnector = async (c: IngestionConnectorDto) => {
    if (!window.confirm(`Remove “${c.name}” and its run history? Imported memories will be kept.`)) return;
    setBusyId(c.id);
    try {
      await api.deleteConnector(c.id);
      setSelectedConnectorId('');
      onNotify('info', `Removed "${c.name}".`);
      onDataMutated();
      await loadConnectors();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete connector');
    } finally {
      setBusyId(null);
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
      } else if (mcpFetchLive) {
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
            source_name:
              (obj.source_name as string | undefined) || mcpSourceName.trim() || 'external-mcp',
            items: Array.isArray(obj.items) ? (obj.items as Record<string, unknown>[]) : [obj],
            topic: (obj.topic as string | undefined) || topic,
          });
        } else {
          throw new Error('MCP items payload must be a JSON object or array.');
        }
      }

      setIngestResult(res);
      onNotify(
        'success',
        `Imported ${res.memories_created} memories (${res.memories_skipped} duplicates skipped).`,
      );
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Import failed');
    } finally {
      setIngesting(false);
    }
  };

  const attention = connectors.filter(c => needsAttention(c) || jobsByConnector.get(c.id)?.status === 'failed').length;
  const enabled = connectors.filter((c) => c.enabled).length;
  const filtered = connectors.filter((c) => {
    const label = catalog.find((def) => def.connector_type === connectorKind(c))?.label;
    const matches = [label, c.name, c.connector_type, c.topic_slug, c.config?.account_email, c.config?.username]
      .some((value) => String(value || '').toLowerCase().includes(query.trim().toLowerCase()));
    return matches && (status === 'all' || (status === 'enabled' && c.enabled) ||
      (status === 'paused' && !c.enabled) || (status === 'jobs' && historyActive(jobsByConnector.get(c.id))) ||
      (status === 'attention' && (needsAttention(c) || jobsByConnector.get(c.id)?.status === 'failed')));
  });
  const available = catalog.filter((def) => [def.label, def.category, def.description, def.connector_type]
    .some((field) => field.toLowerCase().includes(catalogQuery.trim().toLowerCase())));

  return (
    <div className="ui-canvas h-full overflow-y-auto" data-testid="connectors-view" ref={viewRef}>
      <header className="page-heading">
        <div>
          <h1>Connectors</h1>
          <p className="text-[13px] text-[var(--text-secondary)]">
            {connectors.length ? `${enabled} enabled · ${connectors.length - enabled} paused`
              : 'Bring data from your tools into shared memory.'}
            {attention > 0 && <span className="text-[var(--warning)]"> · {attention} {attention === 1 ? 'needs' : 'need'} attention</span>}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button type="button" className="ui-btn-secondary !px-2.5" title="Refresh connectors" aria-label="Refresh connectors"
            onClick={() => { void loadConnectors(); void loadRuns(selectedConnectorId); }}>
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
          <button type="button" className="ui-btn-secondary" aria-expanded={showDirectIngest} data-testid="toggle-direct-ingest"
            onClick={() => setShowDirectIngest((show) => !show)}>
            <Upload size={15} /> Import data
          </button>
          <button type="button" disabled={!catalog.length} className="ui-btn-primary" data-testid="new-connector-btn" onClick={() => {
            setCatalogQuery('');
            catalogRef.current?.scrollIntoView({ block: 'start' });
            catalogRef.current?.focus({ preventScroll: true });
          }}>
            <Plus size={16} /> Add connector
          </button>
        </div>
      </header>
      <div className="page-body space-y-6">
        {loadError && (
          <div role="alert" className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] p-4 text-[var(--danger)]">
            Could not refresh connectors. {loadError}
          </div>
        )}
        {showDirectIngest && (
          <section className="ui-card overflow-hidden">
            <div className="px-5 py-4 flex flex-wrap gap-3 items-center justify-between">
              <h2 className="font-semibold">One-time import</h2>
              <div className="flex flex-wrap items-center gap-2">
                {(
                  [
                    { id: 'email', label: '.MBOX / .EML', icon: Mail },
                    { id: 'plaud', label: 'Plaud JSON', icon: Mic },
                    { id: 'mcp', label: 'MCP JSON', icon: Cpu },
                  ] as const
                ).map((t) => {
                  const Icon = t.icon;
                  const active = showDirectIngest && ingestTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      data-testid={`ingest-tab-${t.id}`}
                      onClick={() => {
                        setIngestTab(t.id);
                        setIngestResult(null);
                      }}
                      className={
                        active
                          ? 'ui-btn-primary !py-1.5 !px-3 !text-xs'
                          : 'ui-btn-secondary !py-1.5 !px-3 !text-xs'
                      }
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{t.label}</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setShowDirectIngest((v) => !v)}
                  className="ui-btn-ghost !p-1.5"
                  aria-label="Toggle file import drawer"
                >
                  <ChevronUp className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-5 space-y-4">
                <form onSubmit={handleDirectIngest} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                    <div className="sm:col-span-2">
                      <label className="ui-label">Memory Topic (optional)</label>
                      <input
                        type="text"
                        value={ingestTopic}
                        onChange={(e) => setIngestTopic(e.target.value)}
                        placeholder="e.g. client-emails, voice-notes"
                        className="ui-input"
                      />
                    </div>

                    <div>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".mbox,.eml,.json,.txt"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void handleFixtureFileUpload(f);
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="ui-btn-secondary w-full"
                      >
                        <Upload className="h-3.5 w-3.5 text-[var(--accent)]" />
                        <span>Choose File</span>
                      </button>
                    </div>
                  </div>

                  {ingestTab === 'email' && (
                    <div className="space-y-2.5">
                      <div className="flex items-center gap-2 text-xs">
                        <span className="font-medium text-[var(--text-secondary)]">Format:</span>
                        <button
                          type="button"
                          onClick={() => setEmailFormat('mbox')}
                          className={
                            emailFormat === 'mbox'
                              ? 'ui-btn-primary !py-1 !px-2.5 !text-xs'
                              : 'ui-btn-secondary !py-1 !px-2.5 !text-xs'
                          }
                        >
                          MBOX
                        </button>
                        <button
                          type="button"
                          onClick={() => setEmailFormat('eml')}
                          className={
                            emailFormat === 'eml'
                              ? 'ui-btn-primary !py-1 !px-2.5 !text-xs'
                              : 'ui-btn-secondary !py-1 !px-2.5 !text-xs'
                          }
                        >
                          EML
                        </button>
                      </div>
                      <textarea
                        rows={8}
                        value={emailPayload}
                        onChange={(e) => setEmailPayload(e.target.value)}
                        placeholder="Paste MBOX or EML email content here, or choose a file above..."
                        className="ui-textarea font-mono !text-xs"
                      />
                    </div>
                  )}

                  {ingestTab === 'plaud' && (
                    <textarea
                      rows={8}
                      value={plaudPayload}
                      onChange={(e) => setPlaudPayload(e.target.value)}
                      placeholder='{"recording_id": "plaud-001", "title": "Meeting Sync", "transcript": "..."}'
                      className="ui-textarea font-mono !text-xs"
                    />
                  )}

                  {ingestTab === 'mcp' && (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                        <div>
                          <label className="ui-label">Source Name</label>
                          <input
                            type="text"
                            value={mcpSourceName}
                            onChange={(e) => setMcpSourceName(e.target.value)}
                            placeholder="e.g. linear-mcp, notion-mcp"
                            className="ui-input"
                          />
                        </div>
                        <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)] pb-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={mcpFetchLive}
                            onChange={(e) => setMcpFetchLive(e.target.checked)}
                            className="rounded accent-[var(--accent)]"
                          />
                          <span>Fetch live from MCP HTTP URL</span>
                        </label>
                      </div>

                      {mcpFetchLive ? (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <input
                            type="url"
                            value={mcpLiveUrl}
                            onChange={(e) => setMcpLiveUrl(e.target.value)}
                            placeholder="https://mcp.example.com/mcp"
                            className="ui-input"
                          />
                          <input
                            type="password"
                            value={mcpLiveToken}
                            onChange={(e) => setMcpLiveToken(e.target.value)}
                            placeholder="Bearer token (optional)"
                            className="ui-input"
                          />
                        </div>
                      ) : (
                        <textarea
                          rows={7}
                          value={mcpItemsPayload}
                          onChange={(e) => setMcpItemsPayload(e.target.value)}
                          placeholder='{"source_name": "linear-mcp", "items": [{"external_id": "lin-42", "title": "...", "content": "..."}]}'
                          className="ui-textarea font-mono !text-xs"
                        />
                      )}
                    </div>
                  )}

                  <p className="text-xs text-[var(--text-secondary)]">
                    {ingestTab === 'email'
                      ? 'This import saves original attachments with each message. Limit 16 files and 64 MiB combined per message.'
                      : ingestTab === 'mcp' && mcpFetchLive
                      ? 'A one-time live fetch skips binary files. To keep originals, enable attachment retention on a saved connector.'
                      : <>Submitted files are saved with the memory. Each <code>attachments</code> entry needs
                        {' '}<code>name</code> and <code>content_base64</code>. Limit 16 files and 64 MiB combined per record.</>}
                  </p>
                  <div className="flex items-center justify-end">
                    <button
                      type="submit"
                      disabled={ingesting}
                      data-testid="submit-direct-ingest"
                      className="ui-btn-primary"
                    >
                      {ingesting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Upload className="h-4 w-4" />
                      )}
                      <span>Import into Memory</span>
                    </button>
                  </div>
                </form>

                {ingestResult && (
                  <div className="rounded-xl bg-[var(--success-soft)] border border-[var(--success-border)] p-3.5 text-xs flex items-start gap-2.5">
                    <CheckCircle2 className="h-4 w-4 text-[var(--success)] shrink-0 mt-0.5" />
                    <div className="space-y-0.5">
                      <div className="font-semibold text-[var(--text-primary)]">Import Complete</div>
                      <div className="text-[var(--text-secondary)]">
                        {ingestResult.memories_created} imported · {ingestResult.memories_skipped}{' '}
                        duplicates skipped · {ingestResult.nodes_created} graph entities linked
                      </div>
                    </div>
                  </div>
                )}
            </div>
          </section>
        )}
        {loading && !connectors.length && !catalog.length && (
          <p className="flex gap-2 items-center text-[var(--text-secondary)]"><Loader2 size={16} className="animate-spin" /> Loading connectors…</p>
        )}
        {connectors.length > 0 && (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-semibold text-[15px]">
                Your connectors <span className="ml-1 font-normal text-[var(--text-muted)]">{filtered.length}</span>
              </h2>
              <div className="flex flex-wrap gap-2 items-center">
                <label className="relative min-w-0 flex-1">
                  <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input type="search" value={query} onChange={(e) => setQuery(e.target.value)}
                    aria-label="Search connectors" placeholder="Search connectors" className="ui-input !pl-9 !text-[13px]" />
                </label>
                <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter connector status" className="ui-select !w-auto !text-[13px]">
                  <option value="all">All statuses</option>
                  <option value="enabled">Enabled</option>
                  <option value="paused">Paused</option>
                  {jobs && <option value="jobs">Active history jobs</option>}
                  <option value="attention">Needs attention</option>
                </select>
              </div>
            </div>
            <div className="ui-card overflow-hidden divide-y divide-[var(--border-subtle)]">
              {!filtered.length && (
                <div className="flex items-center justify-center gap-3 py-6 text-[var(--text-secondary)]">
                  No matches
                  <button className="ui-btn-secondary" onClick={() => { setQuery(''); setStatus('all'); }}>Clear filters</button>
                </div>
              )}
              {filtered.map((c) => {
                const kind = connectorKind(c);
                const definition = catalog.find((def) => def.connector_type === kind);
                const push = kind === 'custom' || definition?.mode === 'push';
                const current = c.id === selectedConnectorId;
                const job = !push ? jobsByConnector.get(c.id) : undefined;
                const active = historyActive(job);
                const blocked = active || syncingId === c.id || busyId === c.id;
                const countLabel = c.items_ingested === 1 ? 'item' : 'items';
                const account = String(c.config?.account_email || c.config?.username || '');
                const provider = kind === 'custom' ? c.connector_type : definition?.label || c.connector_type;
                const reauth = kind === 'email_m365' ? 'Microsoft 365' : kind === 'email_gmail' ? 'Google Gmail' : kind === 'plaud' ? 'Plaud MCP' : null;
                const status = syncingId === c.id ? 'running' : !c.enabled ? (push ? 'paused' : 'auto_paused') : c.last_error ? 'error' : c.last_status || 'idle';
                return (
                  <div key={c.id} data-testid="connector-row" className="min-w-0">
                    <div className={`flex flex-wrap sm:flex-nowrap items-center sm:gap-2 pr-3 sm:pr-4 ${current ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'}`}>
                      <button className="cursor-pointer py-3.5 pl-3 sm:pl-4 flex-1 min-w-0 flex gap-3 items-center text-left"
                        aria-expanded={current} onClick={() => setSelectedConnectorId(current ? '' : c.id)}>
                        <ChevronRight size={15} className={`shrink-0 text-[var(--text-muted)] transition-transform ${current ? 'rotate-90' : ''}`} />
                        <ConnectorIcon kind={kind} />
                        <span className="flex-1 min-w-0">
                          <span className="font-medium text-[14px] block truncate" title={c.name}>{c.name}</span>
                          <span className="block text-xs mt-1 text-[var(--text-secondary)] truncate">
                            {provider} · {account && !c.name.includes(account) ? account : c.topic_slug}
                          </span>
                          <span className="sm:hidden"><RunStatus status={status} /></span>
                        </span>
                        <span className="hidden sm:inline-block w-24"><RunStatus status={status} /></span>
                        <span className="hidden lg:block w-24 text-[13px] tabular-nums">
                          {c.items_ingested.toLocaleString()} <span className="text-xs text-[var(--text-secondary)]">{countLabel}</span>
                        </span>
                        <span title={c.last_sync_at ? formatDateTime(c.last_sync_at) : undefined}
                          className="hidden xl:block w-32 text-xs text-[var(--text-secondary)]">
                          {c.last_sync_at ? formatRelativeTime(c.last_sync_at) : push ? 'No deliveries' : 'Never synced'}
                        </span>
                      </button>
                      <div className="flex items-center gap-1 w-full sm:w-[248px] justify-end pb-3 sm:p-0">
                        {reauth && (
                          <button type="button" className="ui-btn-ghost !p-2" disabled={blocked} title={`Reconnect ${reauth} account`} aria-label={`Reconnect ${reauth} account`}
                            onClick={() => openConnector(kind, c)}>
                            <KeyRound size={15} /><span className="sr-only">Re-authenticate</span>
                          </button>
                        )}
                        <button type="button" className="ui-btn-ghost !p-2" disabled={blocked} title="Edit connector" aria-label={`Edit ${c.name}`}
                          onClick={() => openSettings(kind === 'custom' ? kind : c.connector_type, c)}>
                          <Pencil size={15} />
                        </button>
                        {!push && jobs && (
                          <button type="button" data-testid="connector-history" className="ui-btn-secondary !px-2.5" aria-haspopup="dialog"
                            title="Backfill history, sync changes or reindex records" aria-label={`History for ${c.name}`}
                            disabled={syncingId === c.id || busyId === c.id}
                            onClick={() => setHistoryId(c.id)}>
                            <History size={14} />History
                          </button>
                        )}
                        {push ? (
                          <button className="ui-btn-secondary !p-2 sm:w-20 sm:!px-3" aria-label="View incoming records" title="View incoming records"
                            onClick={() => setSelectedConnectorId(current ? '' : c.id)}>
                            <Braces size={15} /> <span className="hidden sm:inline">Input</span>
                          </button>
                        ) : (
                          <button className="ui-btn-secondary !px-2.5" disabled={!!syncingId || blocked} title="Run a single sync batch" aria-label={`Sync ${c.name}`}
                            onClick={() => void handleSyncNow(c)}>
                            <RefreshCw size={14} className={syncingId === c.id ? 'animate-spin' : ''} /> Sync
                          </button>
                        )}
                      </div>
                    </div>
                    {job && (active || job.status === 'failed' || job.follow_updates || current) && (
                      <HistorySummary job={job} onOpen={() => setHistoryId(c.id)} />
                    )}
                    {current && (
                      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)] p-4 sm:p-5 border-t ui-divider">
                        <div className="min-w-0 space-y-4">
                          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-[13px] break-words [&_dt]:text-[var(--text-secondary)]">
                            <dt>Topic</dt><dd>{c.topic_slug}</dd>
                            <dt>Imported</dt><dd>{c.items_ingested.toLocaleString()} {countLabel}</dd>
                            {definition?.fields.some(field => field.key === 'retain_attachments') && <>
                              <dt>Original attachments</dt>
                              <dd>{c.config?.retain_attachments === true ? 'Kept with memories' : 'Off · Edit to enable'}</dd>
                            </>}
                            <dt>Last run</dt><dd>{c.last_sync_at ? formatDateTime(c.last_sync_at) : 'Never'}</dd>
                            <dt>{push ? 'Input' : 'Automatic sync'}</dt>
                            <dd>{c.enabled ? 'Enabled' : 'Paused'}{job?.follow_updates && job.status === 'completed' && ' · Incremental'}</dd>
                          </dl>
                          {!push && jobs && (
                            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                              <strong>Sync</strong> runs one batch{c.connector_type !== 'email_mbox' && ` of up to ${connectorBatchSize(c)}`}.{' '}
                              <strong>History</strong> scans multiple batches, imports older records or rebuilds embeddings.
                              {active && ' Finish or cancel the history job to change settings.'}
                            </p>
                          )}
                          {c.last_error && (
                            <p className="text-xs text-[var(--danger)] break-words">{c.last_error}</p>
                          )}
                          <div className="flex gap-2 flex-wrap">
                            <button className="ui-btn-secondary" disabled={blocked} onClick={() => void toggleEnabled(c)}>
                              {c.enabled ? <Pause size={14} /> : <Play size={14} />}{c.enabled ? 'Pause' : 'Resume'} {push ? 'input' : 'auto-sync'}
                            </button>
                            <button className="ui-btn-danger" disabled={blocked} onClick={() => void handleDeleteConnector(c)}>
                              <Trash2 size={14} />Remove
                            </button>
                          </div>
                          {push && <IncomingRecords connector={c} onRun={() => { void loadConnectors(); void loadRuns(c.id); onDataMutated(); }} />}
                        </div>
                        <section className="min-w-0">
                          <div className="flex gap-2 items-center justify-between">
                            <h3 className="text-[13px] font-semibold flex gap-2 items-center"><History size={15} />Run history</h3>
                            <button className="ui-btn-ghost !p-1.5" aria-label="Refresh run history" onClick={() => void loadRuns(c.id)}>
                              <RefreshCw size={14} className={runsLoading ? 'animate-spin' : ''} />
                            </button>
                          </div>
                          <div className="max-h-72 overflow-auto divide-y divide-[var(--border-subtle)]">
                            {runError && <p className="text-[var(--danger)] py-2 text-xs">{runError}</p>}
                            {!runError && !runsLoading && !runs.length && (
                              <p className="text-xs text-[var(--text-secondary)] py-2">{push ? 'No deliveries yet. Send JSON to start.' : 'No runs yet. Select Sync to start.'}</p>
                            )}
                            {runs.filter((run) => run.connector_id === c.id).map((r) => (
                              <div key={r.id} className="py-3 text-xs space-y-1.5">
                                <div className="flex justify-between items-center flex-wrap gap-1">
                                  <RunStatus status={r.status} />
                                  <span className="text-[var(--text-secondary)]">{formatDateTime(r.started_at)}</span>
                                </div>
                                <p className="text-[var(--text-secondary)] tabular-nums">
                                  {r.items_processed} checked · {r.memories_created} imported · {r.memories_skipped} skipped · {r.nodes_created} {r.nodes_created === 1 ? 'node' : 'nodes'} · {r.edges_created} {r.edges_created === 1 ? 'edge' : 'edges'}
                                </p>
                                {r.error && <p className="text-[var(--danger)] break-words">{r.error}</p>}
                              </div>
                            ))}
                          </div>
                        </section>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {catalog.length > 0 && (
          <section className="space-y-3">
            <div className="flex gap-3 flex-wrap items-center justify-between">
              <h2 className="font-semibold text-[15px]">{connectors.length ? 'Connector catalog' : 'Choose a connector'}</h2>
              <label className="relative min-w-0">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                <input ref={catalogRef} type="search" value={catalogQuery} onChange={(e) => setCatalogQuery(e.target.value)}
                  className="ui-input !pl-9 !text-[13px] scroll-mt-6" placeholder="Search catalog" aria-label="Search catalog" />
              </label>
            </div>
            <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))]">
              {available.map((def) => (
                <button key={def.connector_type} type="button"
                  data-testid={`catalog-${def.connector_type}`}
                  aria-label={`Connect ${def.label}`}
                  onClick={() => openConnector(def.connector_type)}
                  className="ui-card ui-card-hover cursor-pointer p-4 text-left flex flex-col gap-3 hover:!border-[var(--accent-border)]">
                  <span className="flex items-center w-full gap-3">
                    <ConnectorIcon kind={def.connector_type} />
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold">{def.label}</span>
                      <span className="block text-xs text-[var(--text-muted)]">{def.category}</span>
                    </span>
                    <Plus size={16} className="ml-auto shrink-0 text-[var(--text-muted)]" />
                  </span>
                  <span className="text-[13px] text-[var(--text-secondary)]">{def.description}</span>
                </button>
              ))}
            </div>
            {!available.length && (
              <p className="text-[var(--text-secondary)]">No matching connector. <button className="ui-btn-secondary" onClick={() => setCatalogQuery('')}>Show all</button></p>
            )}
          </section>
        )}
        {!loading && !loadError && !catalog.length && (
          <p className="text-[var(--text-secondary)]">The connected server has no connector catalog. Update Brain to add connectors.</p>
        )}
      </div>

      {historyConnector && (
        <ConnectorHistory key={historyConnector.id} connector={historyConnector}
          job={jobsByConnector.get(historyConnector.id)} refreshError={!!loadError}
          onClose={() => setHistoryId('')} onRefresh={historyChanged} />
      )}
      {editor && (
        <ConnectorEditor {...editor} onClose={() => setEditor(null)} onSave={(saved) => {
          setEditor(null);
          setQuery('');
          setStatus('all');
          setSelectedConnectorId(saved.id);
          setConnectors((prev) => editor.existing
            ? prev.map((c) => c.id === saved.id ? saved : c)
            : [saved, ...prev.filter((c) => c.id !== saved.id)]);
          onNotify('success', `Saved ${saved.name}.`);
          onDataMutated();
          if (!editor.existing) viewRef.current?.scrollTo({ top: 0 });
        }} />
      )}

      {/* =====================================================================
          MODAL 1: Zero-Azure-ID Microsoft 365 Sign-In Dialog
         ===================================================================== */}
      {showM365Modal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-xs"
          onClick={closeAllModals}
        >
          <div
            data-testid="m365-wizard-modal"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[92vh] overflow-y-auto ui-card shadow-[var(--shadow-float)] flex flex-col"
          >
            <div className="px-6 py-4 border-b border-[var(--border-subtle)] flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex items-center justify-center shrink-0">
                  <MicrosoftLogo className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Connect Microsoft 365
                  </h2>
                  <p className="text-xs text-[var(--text-secondary)]">
                    Sign in with your personal Outlook/Hotmail or work/school Microsoft 365 account
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeAllModals}
                className="ui-btn-ghost !p-1.5"
                aria-label="Close Microsoft 365 dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-6 space-y-5">
              {/* Connected Confirmation State */}
              {m365Connected ? (
                <div
                  data-testid="m365-connected-banner"
                  className="rounded-xl bg-emerald-50 dark:bg-emerald-500/14 border border-emerald-300 dark:border-emerald-400/35 p-5 space-y-4"
                >
                  <div className="flex items-start gap-3">
                    <div className="h-9 w-9 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0">
                      <Check className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
                        Connected as {m365Connected.accountEmail}
                      </div>
                      <p className="text-xs text-emerald-800/90 dark:text-emerald-300/85 mt-1 leading-relaxed">
                        Your Microsoft 365 mailbox is linked and will stay signed in automatically.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={closeAllModals}
                      className="ui-btn-secondary !text-xs"
                    >
                      Done
                    </button>
                    {m365Connected.connectorId && (
                      <button
                        type="button"
                        data-testid="m365-sync-now-btn"
                        disabled={syncingId === m365Connected.connectorId}
                        onClick={async () => {
                          await handleSyncById(m365Connected.connectorId);
                          closeAllModals();
                        }}
                        className="ui-btn-primary !text-xs"
                      >
                        {syncingId === m365Connected.connectorId ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Play className="h-3.5 w-3.5" />
                        )}
                        <span>Sync Inbox Now</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {/* Simple Mail Folder selector */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="ui-label">Account Label</label>
                      <input
                        type="text"
                        data-testid="m365-name-input"
                        value={m365Name}
                        onChange={(e) => setM365Name(e.target.value)}
                        placeholder="Microsoft 365"
                        className="ui-input"
                      />
                    </div>
                    <div>
                      <label className="ui-label">Mail Folder to Sync</label>
                      <select
                        data-testid="m365-folder-select"
                        value={m365Folder}
                        onChange={(e) => setM365Folder(e.target.value)}
                        className="ui-select"
                      >
                        {M365_FOLDERS.map((f) => (
                          <option key={f} value={f}>
                            {f === 'SentItems' ? 'Sent Items' : f}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Step Card: Either Initial Big 1-Click Sign-In Button OR Active Device Code */}
                  {!deviceFlow ? (
                    <div className="ui-subtle p-5 text-center space-y-3.5">
                      <p className="text-xs text-[var(--text-secondary)] max-w-sm mx-auto leading-relaxed">
                        Click below to get a one-time Microsoft sign-in code — works on any browser, Tailscale, or remote machine with zero setup.
                      </p>
                      <button
                        type="button"
                        data-testid="m365-start-device-btn"
                        disabled={m365Starting}
                        onClick={() => void handleStartM365SignIn()}
                        className="ui-btn-primary !py-2.5 !px-5 !text-sm w-full sm:w-auto"
                      >
                        {m365Starting ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <MicrosoftLogo className="h-4 w-4" />
                        )}
                        <span>Sign in with Microsoft 365</span>
                      </button>
                    </div>
                  ) : (
                    <div className="rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] p-5 space-y-4">
                      <div className="space-y-1.5 text-center">
                        <div className="text-xs font-medium text-[var(--text-secondary)]">
                          1. Copy this one-time code, then paste it on Microsoft&apos;s sign-in page:
                        </div>
                        <div className="flex items-center justify-center gap-3 pt-1">
                          <span
                            data-testid="m365-user-code"
                            className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-strong)] px-4 py-2 text-2xl font-bold font-mono tracking-widest text-[var(--text-primary)] select-all shadow-xs"
                          >
                            {deviceFlow.user_code}
                          </span>
                          <CopyButton
                            text={deviceFlow.user_code}
                            label="Copy"
                            copiedLabel="Copied"
                            size="md"
                          />
                        </div>
                      </div>

                      <div className="flex justify-center">
                        <a
                          data-testid="m365-open-devicelogin-btn"
                          href={
                            deviceFlow.verification_uri_complete ||
                            deviceFlow.verification_uri ||
                            'https://login.microsoft.com/device'
                          }
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ui-btn-primary !py-2.5 !px-5 !text-sm w-full justify-center no-underline"
                        >
                          <MicrosoftLogo className="h-4 w-4" />
                          <span>Open Microsoft Sign-In</span>
                          <ExternalLink className="h-4 w-4" />
                        </a>
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-3 border-t border-[var(--border-subtle)] text-xs">
                        <span className="inline-flex items-center gap-2 text-[var(--text-secondary)]">
                          {devicePolling ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                              <span>Waiting for you to sign in at Microsoft...</span>
                            </>
                          ) : (
                            <span>Check paused</span>
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setDevicePolling(true);
                            void executeDevicePollOnce(deviceFlow.connector_id);
                          }}
                          className="ui-btn-ghost !py-1 !px-2 !text-xs"
                        >
                          Check Now
                        </button>
                      </div>
                    </div>
                  )}

                  {m365Error && (
                    <div className="rounded-xl bg-[var(--danger-soft)] border border-[var(--danger-border)] p-3.5 text-xs text-[var(--danger)] flex items-start gap-2.5">
                      <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                      <span className="break-words">{m365Error}</span>
                    </div>
                  )}

                  {/* Collapsed Corporate IT Override Accordion */}
                  <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs">
                    <summary className="cursor-pointer font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] select-none">
                      Using a custom corporate Azure App Registration? (Optional)
                    </summary>
                    <div className="pt-3.5 pb-1 space-y-3 border-t border-[var(--border-subtle)] mt-2.5">
                      <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                        Leave blank for normal personal or work accounts. Only fill this in if your company IT department requires a custom internal Entra App ID.
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="ui-label">Custom Azure Client ID</label>
                          <input
                            type="text"
                            data-testid="m365-client-id-input"
                            value={m365CustomClientId}
                            onChange={(e) => setM365CustomClientId(e.target.value)}
                            placeholder="Optional override"
                            className="ui-input font-mono !text-xs"
                          />
                        </div>
                        <div>
                          <label className="ui-label">Custom Entra Tenant ID</label>
                          <input
                            type="text"
                            data-testid="m365-tenant-id-input"
                            value={m365CustomTenantId}
                            onChange={(e) => setM365CustomTenantId(e.target.value)}
                            placeholder="common"
                            className="ui-input font-mono !text-xs"
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="ui-label">Client Secret (Web Redirect only)</label>
                          <input
                            type="password"
                            value={m365CustomClientSecret}
                            onChange={(e) => setM365CustomClientSecret(e.target.value)}
                            placeholder="Optional"
                            className="ui-input !text-xs"
                          />
                        </div>
                        <div>
                          <label className="ui-label">Memory Topic</label>
                          <input
                            type="text"
                            data-testid="m365-topic-input"
                            value={m365Topic}
                            onChange={(e) => setM365Topic(e.target.value)}
                            placeholder="m365-email"
                            className="ui-input font-mono !text-xs"
                          />
                        </div>
                      </div>
                      <div className="space-y-1.5">
                        <label className="ui-label">Browser Redirect URI (PKCE)</label>
                        <div className="flex items-center gap-2">
                          <code
                            data-testid="m365-redirect-uri"
                            className="flex-1 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] font-mono text-[var(--text-secondary)] overflow-x-auto"
                          >
                            {m365RedirectUri}
                          </code>
                          <CopyButton text={m365RedirectUri} label="Copy" size="xs" />
                        </div>
                      </div>
                      <div className="flex items-center justify-end pt-1">
                        <button
                          type="button"
                          data-testid="m365-start-oauth-btn"
                          disabled={m365Starting}
                          onClick={() => void handleStartM365CorporateRedirect()}
                          className="ui-btn-secondary !py-1.5 !text-xs"
                        >
                          {m365WaitingPopup ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <ExternalLink className="h-3.5 w-3.5" />
                          )}
                          <span>Sign in via Browser Redirect (PKCE)</span>
                        </button>
                      </div>
                    </div>
                  </details>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 2: Effortless Google Gmail Dialog (2-Field App Password + OAuth)
         ===================================================================== */}
      {showGmailModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-xs"
          onClick={closeAllModals}
        >
          <div
            data-testid="gmail-wizard-modal"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[92vh] overflow-y-auto ui-card shadow-[var(--shadow-float)] flex flex-col"
          >
            <div className="px-6 py-4 border-b border-[var(--border-subtle)] flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex items-center justify-center shrink-0">
                  <GoogleLogo className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Connect Google Gmail
                  </h2>
                  <p className="text-xs text-[var(--text-secondary)]">
                    Connect your Gmail inbox in seconds — no raw tokens required
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeAllModals}
                className="ui-btn-ghost !p-1.5"
                aria-label="Close Gmail dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-6 space-y-5">
              {gmailConnected ? (
                <div className="rounded-xl bg-emerald-50 dark:bg-emerald-500/14 border border-emerald-300 dark:border-emerald-400/35 p-5 space-y-4">
                  <div className="flex items-start gap-3">
                    <div className="h-9 w-9 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0">
                      <Check className="h-5 w-5" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
                        Connected as {gmailConnected.accountEmail}
                      </div>
                      <p className="text-xs text-emerald-800/90 dark:text-emerald-300/85 mt-1">
                        Your Google Gmail account is linked to Brain.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={closeAllModals}
                      className="ui-btn-secondary !text-xs"
                    >
                      Done
                    </button>
                    {gmailConnected.connectorId && (
                      <button
                        type="button"
                        disabled={syncingId === gmailConnected.connectorId}
                        onClick={async () => {
                          await handleSyncById(gmailConnected.connectorId);
                          closeAllModals();
                        }}
                        className="ui-btn-primary !text-xs"
                      >
                        <Play className="h-3.5 w-3.5" />
                        <span>Sync Inbox Now</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {/* Clean 2-Tab Switcher */}
                  <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-[var(--bg-subtle)] p-1">
                    <button
                      type="button"
                      onClick={() => {
                        setGmailTab('app_password');
                        setGmailError(null);
                      }}
                      className={`py-2 px-3 rounded-lg text-xs font-medium transition-all cursor-pointer ${
                        gmailTab === 'app_password'
                          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs font-semibold'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      Instant App Password
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setGmailTab('oauth');
                        setGmailError(null);
                      }}
                      className={`py-2 px-3 rounded-lg text-xs font-medium transition-all cursor-pointer ${
                        gmailTab === 'oauth'
                          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs font-semibold'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      Google OAuth 2.0
                    </button>
                  </div>

                  {gmailTab === 'app_password' ? (
                    <form onSubmit={handleConnectGmailAppPassword} className="space-y-4">
                      <div className="rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)] leading-relaxed">
                        No Google Cloud setup required. Note: Google blocks regular account passwords — click{' '}
                        <a
                          href="https://myaccount.google.com/apppasswords"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-semibold text-[var(--accent)] hover:underline"
                        >
                          Create a Google App Password
                        </a>
                        , name it <code className="font-mono">Brain</code>, and paste the 16-letter code below.
                      </div>

                      <div>
                        <label className="ui-label">Gmail Address</label>
                        <input
                          type="email"
                          required
                          value={gmailAddress}
                          onChange={(e) => setGmailAddress(e.target.value)}
                          placeholder="you@gmail.com"
                          className="ui-input"
                        />
                      </div>

                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-1 mb-1.5">
                          <label className="text-xs font-medium text-[var(--text-secondary)]">
                            Google App Password
                          </label>
                          <a
                            href="https://myaccount.google.com/apppasswords"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline"
                          >
                            <span>Create a Google App Password in 10 seconds</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                        <input
                          type="password"
                          required={!gmailConnectorId}
                          value={gmailAppPassword}
                          onChange={(e) => setGmailAppPassword(e.target.value)}
                          placeholder={
                            gmailConnectorId
                              ? 'Paste 16-character App Password (or leave blank to keep)'
                              : 'xxxx xxxx xxxx xxxx (16 characters)'
                          }
                          className="ui-input font-mono"
                        />
                      </div>

                      {gmailError && (
                        <div className="rounded-xl bg-[var(--danger-soft)] border border-[var(--danger-border)] p-3 text-xs text-[var(--danger)] flex items-start gap-2">
                          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                          <span className="break-words">{gmailError}</span>
                        </div>
                      )}

                      <div className="flex items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={closeAllModals}
                          className="ui-btn-ghost"
                        >
                          Cancel
                        </button>
                        <button type="submit" disabled={gmailSaving} className="ui-btn-primary">
                          {gmailSaving ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <GoogleLogo className="h-4 w-4" />
                          )}
                          <span>{gmailSaving ? 'Verifying & syncing...' : 'Connect Gmail'}</span>
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="space-y-4">
                      {needsGoogleClientIdInput && (
                        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5 space-y-3">
                          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                            Google Cloud Console setup: <strong>Enable Gmail API</strong> &rarr;{' '}
                            <strong>Credentials</strong> &rarr;{' '}
                            <strong>Create OAuth client ID (Web application)</strong> &rarr; paste the Authorized Redirect URI below.
                          </p>

                          <div>
                            <label className="ui-label">Authorized Redirect URI</label>
                            <div className="flex items-center gap-2">
                              <code className="flex-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] font-mono text-[var(--text-primary)] overflow-x-auto">
                                {gmailRedirectUri}
                              </code>
                              <CopyButton text={gmailRedirectUri} label="Copy" size="xs" />
                            </div>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <div>
                              <label className="ui-label">
                                Google Client ID <span className="text-[var(--danger)]">*</span>
                              </label>
                              <input
                                type="text"
                                value={gmailCustomClientId}
                                onChange={(e) => setGmailCustomClientId(e.target.value)}
                                placeholder="xxxx.apps.googleusercontent.com"
                                className="ui-input font-mono !text-xs"
                              />
                            </div>
                            <div>
                              <label className="ui-label">Google Client Secret</label>
                              <input
                                type="password"
                                value={gmailCustomClientSecret}
                                onChange={(e) => setGmailCustomClientSecret(e.target.value)}
                                placeholder="GOCSPX-..."
                                className="ui-input !text-xs"
                              />
                            </div>
                          </div>
                        </div>
                      )}

                      <div>
                        <label className="ui-label">Gmail Search Filter (optional)</label>
                        <input
                          type="text"
                          value={gmailQuery}
                          onChange={(e) => setGmailQuery(e.target.value)}
                          placeholder="e.g. in:inbox newer_than:30d"
                          className="ui-input"
                        />
                      </div>

                      <div className="ui-subtle p-4 text-center space-y-3">
                        <p className="text-xs text-[var(--text-secondary)]">
                          {needsGoogleClientIdInput && !gmailCustomClientId.trim()
                            ? 'Enter your Google Client ID above to sign in with OAuth 2.0, or use the Instant App Password tab.'
                            : 'Sign in directly with Google OAuth 2.0 read-only Gmail access.'}
                        </p>
                        <button
                          type="button"
                          disabled={
                            gmailSaving ||
                            (needsGoogleClientIdInput && !gmailCustomClientId.trim())
                          }
                          onClick={() => void handleStartGmailOAuth()}
                          className="ui-btn-primary !py-2.5 !px-5"
                        >
                          {gmailSaving || gmailWaitingPopup ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <GoogleLogo className="h-4 w-4" />
                          )}
                          <span>
                            {gmailWaitingPopup
                              ? 'Waiting for Google sign-in...'
                              : 'Sign in with Google'}
                          </span>
                        </button>
                      </div>

                      {(gmailWaitingPopup || (isRemoteHttp && gmailOAuthStarted)) && (
                        <div className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3.5 space-y-2.5">
                          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                            Using a remote Tailscale browser? After clicking <strong>Allow</strong> in Google, if the popup lands on{' '}
                            <code className="font-mono text-[11px]">http://localhost...</code>, copy the full URL from the popup&apos;s address bar and paste it below:
                          </p>
                          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                            <input
                              type="text"
                              data-testid="gmail-oauth-paste-input"
                              value={gmailPasteCodeOrUrl}
                              onChange={(e) => setGmailPasteCodeOrUrl(e.target.value)}
                              placeholder="Paste http://localhost:8787/api/connectors/gmail/oauth/callback?code=..."
                              className="ui-input font-mono !text-xs flex-1"
                            />
                            <button
                              type="button"
                              data-testid="gmail-oauth-exchange-btn"
                              disabled={gmailExchanging || !gmailPasteCodeOrUrl.trim()}
                              onClick={() => void handleExchangeGmailOAuth()}
                              className="ui-btn-primary !py-2 !px-3.5 !text-xs shrink-0"
                            >
                              {gmailExchanging && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                              <span>Complete Sign-In</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {gmailError && (
                        <div className="rounded-xl bg-[var(--danger-soft)] border border-[var(--danger-border)] p-3 text-xs text-[var(--danger)] flex items-start gap-2">
                          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                          <span className="break-words">{gmailError}</span>
                        </div>
                      )}

                      {!needsGoogleClientIdInput && (
                        <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs">
                          <summary className="cursor-pointer font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] select-none">
                            Custom Google Cloud OAuth Client ID (Optional)
                          </summary>
                          <div className="pt-3 pb-1 space-y-3 border-t border-[var(--border-subtle)] mt-2.5">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                              <div>
                                <label className="ui-label">Google Client ID</label>
                                <input
                                  type="text"
                                  value={gmailCustomClientId}
                                  onChange={(e) => setGmailCustomClientId(e.target.value)}
                                  placeholder="Optional if GOOGLE_CLIENT_ID set"
                                  className="ui-input font-mono !text-xs"
                                />
                              </div>
                              <div>
                                <label className="ui-label">Google Client Secret</label>
                                <input
                                  type="password"
                                  value={gmailCustomClientSecret}
                                  onChange={(e) => setGmailCustomClientSecret(e.target.value)}
                                  placeholder="Optional"
                                  className="ui-input !text-xs"
                                />
                              </div>
                            </div>
                            <div>
                              <label className="ui-label">Authorized Redirect URI</label>
                              <div className="flex items-center gap-2">
                                <code className="flex-1 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] font-mono text-[var(--text-secondary)] overflow-x-auto">
                                  {gmailRedirectUri}
                                </code>
                                <CopyButton text={gmailRedirectUri} label="Copy" size="xs" />
                              </div>
                            </div>
                          </div>
                        </details>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 3: Official Plaud MCP Dialog (1-Click OAuth 2.1 + DCR + PKCE)
         ===================================================================== */}
      {showPlaudModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-xs"
          onClick={closeAllModals}
        >
          <div
            data-testid="plaud-wizard-modal"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[92vh] overflow-y-auto ui-card shadow-[var(--shadow-float)] flex flex-col"
          >
            <div className="px-6 py-4 border-b border-[var(--border-subtle)] flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-xl bg-fuchsia-50 dark:bg-fuchsia-500/15 border border-fuchsia-200 dark:border-fuchsia-400/30 text-fuchsia-600 dark:text-fuchsia-300 flex items-center justify-center shrink-0">
                  <Mic className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Connect Plaud Voice Notes (MCP)
                  </h2>
                  <p className="text-xs text-[var(--text-secondary)]">
                    Official Plaud Model Context Protocol — sync transcripts, summaries &amp; action items
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeAllModals}
                className="ui-btn-ghost !p-1.5"
                aria-label="Close Plaud MCP dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-6 space-y-5">
              {plaudConnected ? (
                <div className="rounded-xl bg-emerald-50 dark:bg-emerald-500/14 border border-emerald-300 dark:border-emerald-400/35 p-5 space-y-4">
                  <div className="flex items-start gap-3">
                    <div className="h-9 w-9 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0">
                      <Check className="h-5 w-5" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
                        Connected as {plaudConnected.accountEmail}
                      </div>
                      <p className="text-xs text-emerald-800/90 dark:text-emerald-300/85 mt-1">
                        Your Plaud account is linked to Brain over the official MCP protocol (
                        <code className="font-mono text-[11px]">{plaudMcpUrl}</code>).
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={closeAllModals}
                      className="ui-btn-secondary !text-xs"
                    >
                      Done
                    </button>
                    {plaudConnected.connectorId && (
                      <button
                        type="button"
                        disabled={syncingId === plaudConnected.connectorId}
                        onClick={async () => {
                          await handleSyncById(plaudConnected.connectorId);
                          closeAllModals();
                        }}
                        className="ui-btn-primary !text-xs"
                      >
                        <Play className="h-3.5 w-3.5" />
                        <span>Sync Recordings Now</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)] leading-relaxed">
                    Connects directly to{' '}
                    <code className="font-mono text-[11px] text-[var(--text-primary)]">
                      https://mcp.plaud.ai/mcp
                    </code>{' '}
                    using OAuth 2.1 Dynamic Client Registration &amp; PKCE — no API keys or manual CLI setup needed. Ensure{' '}
                    <strong>Private Cloud Sync</strong> is enabled in your Plaud mobile/web app.
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="ui-label">Account Label</label>
                      <input
                        type="text"
                        data-testid="plaud-name-input"
                        value={plaudName}
                        onChange={(e) => setPlaudName(e.target.value)}
                        placeholder="Plaud Voice Notes"
                        className="ui-input"
                      />
                    </div>
                    <div>
                      <label className="ui-label">Memory Topic</label>
                      <input
                        type="text"
                        data-testid="plaud-topic-input"
                        value={plaudTopic}
                        onChange={(e) => setPlaudTopic(e.target.value)}
                        placeholder="plaud-notes"
                        className="ui-input font-mono !text-xs"
                      />
                    </div>
                  </div>

                  <div className="ui-subtle p-4 text-center space-y-3">
                    <p className="text-xs text-[var(--text-secondary)]">
                      Authorize Brain with your Plaud account for read-only MCP access to your synced recordings, transcripts, and notes.
                    </p>
                    <button
                      type="button"
                      data-testid="plaud-start-oauth-btn"
                      disabled={plaudSaving}
                      onClick={() => void handleStartPlaudOAuth()}
                      className="ui-btn-primary !py-2.5 !px-5"
                    >
                      {plaudSaving || plaudWaitingPopup ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Mic className="h-4 w-4" />
                      )}
                      <span>
                        {plaudWaitingPopup
                          ? 'Waiting for Plaud sign-in...'
                          : plaudConnectorId
                            ? 'Sign in / Reconnect with Plaud'
                            : 'Sign in with Plaud'}
                      </span>
                    </button>
                  </div>

                  {(plaudWaitingPopup || plaudOAuthStarted) && (
                    <div className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3.5 space-y-2.5">
                      <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                        If the Plaud sign-in popup didn&apos;t automatically close after clicking <strong>Authorize</strong>, paste the redirect URL from the popup&apos;s address bar below:
                      </p>
                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                        <input
                          type="text"
                          data-testid="plaud-oauth-paste-input"
                          value={plaudPasteCodeOrUrl}
                          onChange={(e) => setPlaudPasteCodeOrUrl(e.target.value)}
                          placeholder="Paste /api/connectors/plaud/oauth/callback?code=..."
                          className="ui-input font-mono !text-xs flex-1"
                        />
                        <button
                          type="button"
                          data-testid="plaud-oauth-exchange-btn"
                          disabled={plaudExchanging || !plaudPasteCodeOrUrl.trim()}
                          onClick={() => void handleExchangePlaudOAuth()}
                          className="ui-btn-primary !py-2 !px-3.5 !text-xs shrink-0"
                        >
                          {plaudExchanging && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                          <span>Complete Sign-In</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {plaudError && (
                    <div className="rounded-xl bg-[var(--danger-soft)] border border-[var(--danger-border)] p-3 text-xs text-[var(--danger)] flex items-start gap-2">
                      <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                      <span className="break-words">{plaudError}</span>
                    </div>
                  )}

                  <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs">
                    <summary className="cursor-pointer font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] select-none">
                      Custom Plaud MCP Endpoint or Bearer Token (Optional)
                    </summary>
                    <form onSubmit={handleSavePlaudSettings} className="pt-3 pb-1 space-y-3 border-t border-[var(--border-subtle)] mt-2.5">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <div className="sm:col-span-2">
                          <label className="ui-label">Plaud MCP Server URL</label>
                          <input
                            type="url"
                            data-testid="plaud-mcp-url-input"
                            value={plaudMcpUrl}
                            onChange={(e) => setPlaudMcpUrl(e.target.value)}
                            placeholder={DEFAULT_PLAUD_MCP_URL}
                            className="ui-input font-mono !text-xs"
                          />
                        </div>
                        <div>
                          <label className="ui-label">Recordings per batch</label>
                          <input
                            type="number"
                            min={1}
                            max={200}
                            value={plaudMaxItems}
                            onChange={(e) => setPlaudMaxItems(e.target.value)}
                            placeholder="50"
                            className="ui-input !text-xs"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="ui-label">
                          {plaudConnectorId
                            ? 'Bearer Token (leave blank to keep OAuth session)'
                            : 'Bearer Token (optional — for custom/local MCP proxy)'}
                        </label>
                        <input
                          type="password"
                          data-testid="plaud-bearer-token-input"
                          value={plaudBearerToken}
                          onChange={(e) => setPlaudBearerToken(e.target.value)}
                          placeholder="Optional static MCP bearer token"
                          className="ui-input !text-xs"
                        />
                      </div>

                      {plaudConnectorId && (
                        <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={plaudEnabled}
                            onChange={(e) => setPlaudEnabled(e.target.checked)}
                            className="rounded accent-[var(--accent)]"
                          />
                          <span>Automatic sync enabled</span>
                        </label>
                      )}

                      <div className="flex items-center justify-end gap-2 pt-1">
                        <button
                          type="submit"
                          data-testid="plaud-save-direct-btn"
                          disabled={plaudSaving}
                          className="ui-btn-secondary !py-1.5 !text-xs"
                        >
                          {plaudSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                          <span>{plaudConnectorId ? 'Save Settings' : 'Connect Custom MCP Endpoint'}</span>
                        </button>
                      </div>
                    </form>
                  </details>
                </>
              )}
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
