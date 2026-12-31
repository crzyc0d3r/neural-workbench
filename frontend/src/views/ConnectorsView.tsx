import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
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
  ChevronDown,
  ChevronUp,
  Sparkles,
  Check,
  Server,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDateTime, formatRelativeTime } from '../lib/agents';
import { CopyButton } from '../components/CopyButton';
import type {
  IngestResponse,
  IngestionConnectorDto,
  IngestionRunDto,
  M365DeviceStartResponse,
} from '../types/api';

interface ConnectorsViewProps {
  refreshSignal: number;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
}

type DirectIngestTab = 'email' | 'plaud' | 'mcp';
type GmailAuthTab = 'app_password' | 'oauth';
type OtherModalKind = 'email' | 'mcp' | null;

const DEFAULT_PLAUD_MCP_URL = 'https://mcp.plaud.ai/mcp';

const CONNECTOR_TYPE_LABELS: Record<string, string> = {
  email_m365: 'Microsoft 365',
  email_gmail: 'Google Gmail (OAuth)',
  email_imap: 'Email (IMAP)',
  email_mbox: 'Email Archive (MBOX)',
  plaud: 'Plaud Voice Notes (MCP)',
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
  'code_verifier',
  'device_code',
  'oauth_state',
]);

const HIDDEN_CONFIG_DISPLAY_KEYS = new Set([
  'code_verifier',
  'device_code',
  'oauth_state',
  'token_expires_at',
  'client_id',
  'tenant_id',
  'auth_base_url',
  'token_url',
  'registration_url',
  'redirect_uri',
]);

const M365_FOLDERS = ['Inbox', 'SentItems', 'Archive'] as const;

function inferImapProvider(email: string): { label: string; host: string } | null {
  const at = email.lastIndexOf('@');
  if (at < 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  if (!domain) return null;
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    return { label: 'Gmail', host: 'imap.gmail.com' };
  }
  if (
    domain === 'outlook.com' ||
    domain === 'hotmail.com' ||
    domain === 'live.com' ||
    domain === 'msn.com' ||
    domain === 'office365.com'
  ) {
    return { label: 'Outlook / Hotmail', host: 'outlook.office365.com' };
  }
  if (domain === 'icloud.com' || domain === 'me.com' || domain === 'mac.com') {
    return { label: 'iCloud Mail', host: 'imap.mail.me.com' };
  }
  if (domain === 'yahoo.com' || domain === 'ymail.com') {
    return { label: 'Yahoo Mail', host: 'imap.mail.yahoo.com' };
  }
  if (domain === 'fastmail.com' || domain === 'fastmail.fm') {
    return { label: 'Fastmail', host: 'imap.fastmail.com' };
  }
  return null;
}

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

export function ConnectorsView({ refreshSignal, onNotify, onDataMutated }: ConnectorsViewProps) {
  const [connectors, setConnectors] = useState<IngestionConnectorDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedConnectorId, setSelectedConnectorId] = useState<string>('');
  const [runs, setRuns] = useState<IngestionRunDto[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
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
  // 3. Standard Email / Plaud / External MCP Modal State
  // =========================================================================
  const [otherModal, setOtherModal] = useState<OtherModalKind>(null);
  const [editingConnector, setEditingConnector] = useState<IngestionConnectorDto | null>(null);
  const [connName, setConnName] = useState('');
  const [connTopic, setConnTopic] = useState('imported-sources');
  const [connEnabled, setConnEnabled] = useState(true);
  const [savingConnector, setSavingConnector] = useState(false);

  // Standard Email (just Email + Password, auto-detecting IMAP host!)
  const [emailAddress, setEmailAddress] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [customImapHost, setCustomImapHost] = useState('');
  const [customImapPort, setCustomImapPort] = useState('993');
  const [customImapFolder, setCustomImapFolder] = useState('INBOX');
  const [customImapTls, setCustomImapTls] = useState(true);
  const [useMboxInstead, setUseMboxInstead] = useState(false);
  const [mboxPath, setMboxPath] = useState('');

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

  // External MCP
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpBearerToken, setMcpBearerToken] = useState('');
  const [mcpToolName, setMcpToolName] = useState('');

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

  const detectedProvider = useMemo(() => inferImapProvider(emailAddress), [emailAddress]);

  const loadConnectors = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.listConnectors();
      setConnectors(list);
      setSelectedConnectorId((prev) => {
        if (prev && list.some((c) => c.id === prev)) return prev;
        return list[0]?.id || '';
      });
      return list;
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load connectors');
      return [] as IngestionConnectorDto[];
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadConnectors();
    api
      .getConnectorOAuthDefaults()
      .then((defs) => setGoogleClientConfigured(Boolean(defs.google_client_id_configured)))
      .catch(() => {});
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

  const closeAllModals = useCallback(() => {
    setShowM365Modal(false);
    setDevicePolling(false);
    setM365WaitingPopup(false);
    setShowGmailModal(false);
    setGmailWaitingPopup(false);
    setShowPlaudModal(false);
    setPlaudWaitingPopup(false);
    setOtherModal(null);
    setEditingConnector(null);
  }, []);

  // Dismiss any open modal cleanly on Escape
  useEffect(() => {
    if (!showM365Modal && !showGmailModal && !showPlaudModal && !otherModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeAllModals();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showM365Modal, showGmailModal, showPlaudModal, otherModal, closeAllModals]);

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

  const openOtherModal = (kind: Exclude<OtherModalKind, null>, existing?: IngestionConnectorDto) => {
    closeAllModals();
    setEditingConnector(existing || null);
    setConnEnabled(existing ? existing.enabled : true);
    setEmailPassword('');
    setMcpBearerToken('');

    if (existing) {
      const cfg = existing.config || {};
      setConnName(existing.name);
      setConnTopic(existing.topic_slug || 'imported-sources');
      setEmailAddress(String(cfg.username || ''));
      setCustomImapHost(String(cfg.host || ''));
      setCustomImapPort(String(cfg.port || 993));
      setCustomImapFolder(String(cfg.folder || 'INBOX'));
      setCustomImapTls(cfg.tls !== false);
      setUseMboxInstead(existing.connector_type === 'email_mbox');
      setMboxPath(String(cfg.mbox_path || ''));
      setMcpUrl(String(cfg.mcp_url || ''));
      setMcpToolName(String(cfg.tool_name || ''));
    } else {
      setEmailAddress('');
      setCustomImapHost('');
      setCustomImapPort('993');
      setCustomImapFolder('INBOX');
      setCustomImapTls(true);
      setUseMboxInstead(false);
      setMboxPath('');
      setMcpUrl('');
      setMcpToolName('');
      if (kind === 'email') {
        setConnName('');
        setConnTopic('email');
      } else {
        setConnName('External MCP Feed');
        setConnTopic('mcp-sources');
      }
    }
    setOtherModal(kind);
  };

  const handleEditConnector = (c: IngestionConnectorDto) => {
    if (c.connector_type === 'email_m365') {
      openM365Modal(c);
    } else if (
      c.connector_type === 'email_gmail' ||
      (c.connector_type === 'email_imap' &&
        String(c.config?.host || '').toLowerCase() === 'imap.gmail.com')
    ) {
      openGmailModal(c);
    } else if (c.connector_type === 'plaud') {
      openPlaudModal(c);
    } else if (c.connector_type === 'mcp_source') {
      openOtherModal('mcp', c);
    } else {
      openOtherModal('email', c);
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

  const handleSaveOtherConnector = async (e: FormEvent) => {
    e.preventDefault();
    if (!otherModal) return;

    setSavingConnector(true);
    try {
      let connectorType = editingConnector?.connector_type || 'email_imap';
      let resolvedName = connName.trim();
      const cfg: Record<string, unknown> = {};

      if (otherModal === 'email') {
        if (useMboxInstead) {
          connectorType = 'email_mbox';
          if (mboxPath.trim()) cfg.mbox_path = mboxPath.trim();
          if (!resolvedName) resolvedName = 'Local MBOX Archive';
        } else {
          connectorType = 'email_imap';
          const email = emailAddress.trim();
          if (!email) throw new Error('Please enter your email address.');
          cfg.username = email;
          // Auto-detect IMAP host on client & server when custom host is blank!
          const host = customImapHost.trim() || detectedProvider?.host || '';
          if (host) cfg.host = host;
          cfg.port = Number(customImapPort) || 993;
          cfg.folder = customImapFolder.trim() || 'INBOX';
          cfg.tls = customImapTls;
          if (emailPassword.trim() && emailPassword.trim() !== '***') {
            cfg.password = emailPassword.trim();
          }
          if (!resolvedName) {
            resolvedName = detectedProvider ? `${detectedProvider.label} (${email})` : email;
          }
        }
      } else if (otherModal === 'mcp') {
        connectorType = 'mcp_source';
        if (!mcpUrl.trim()) throw new Error('Please enter the External MCP Server URL.');
        if (!resolvedName) resolvedName = 'External MCP Server';
        cfg.mcp_url = mcpUrl.trim();
        if (mcpToolName.trim()) cfg.tool_name = mcpToolName.trim();
        if (mcpBearerToken.trim() && mcpBearerToken.trim() !== '***') {
          cfg.bearer_token = mcpBearerToken.trim();
        }
      }

      if (editingConnector) {
        await api.updateConnector(editingConnector.id, {
          name: resolvedName,
          topic_slug: connTopic.trim() || 'imported-sources',
          config: cfg,
          enabled: connEnabled,
        });
        onNotify('success', `Updated "${resolvedName}".`);
      } else {
        const created = await api.createConnector({
          name: resolvedName,
          connector_type: connectorType,
          topic_slug: connTopic.trim() || 'imported-sources',
          config: cfg,
          enabled: connEnabled,
        });
        setSelectedConnectorId(created.id);
        onNotify('success', `Connected "${created.name}".`);
      }

      closeAllModals();
      await loadConnectors();
      onDataMutated();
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
          : `Synced ${c.name}: ${run.memories_created} new, ${run.memories_skipped} already up to date.`,
      );
      onDataMutated();
      await Promise.all([loadConnectors(), loadRuns(c.id)]);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Sync failed');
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
    try {
      await api.deleteConnector(c.id);
      onNotify('info', `Removed "${c.name}".`);
      onDataMutated();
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

  const m365Connectors = useMemo(
    () => connectors.filter((c) => c.connector_type === 'email_m365'),
    [connectors],
  );
  const selectedConnector = useMemo(
    () => connectors.find((c) => c.id === selectedConnectorId) || null,
    [connectors, selectedConnectorId],
  );

  const renderStatusBadge = (status: string) => {
    const norm = (status || 'idle').toLowerCase();
    if (norm === 'connected' || norm === 'ok' || norm === 'completed') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-400/30">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400" />
          {status}
        </span>
      );
    }
    if (norm === 'error' || norm === 'failed') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-400/30">
          <span className="h-1.5 w-1.5 rounded-full bg-rose-500 dark:bg-rose-400" />
          {status}
        </span>
      );
    }
    if (norm.includes('pending') || norm === 'running') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-400/30">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
          {status}
        </span>
      );
    }
    return <span className="ui-badge !text-[11px]">{status || 'idle'}</span>;
  };

  return (
    <div className="flex flex-col h-full overflow-hidden ui-canvas" data-testid="connectors-view">
      {/* Main Scrollable Workspace */}
      <div className="flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="max-w-7xl mx-auto space-y-6">
          {/* 1. One-Click Account Connection Cards */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                  Connect Your Accounts
                </h2>
                <p className="text-xs text-[var(--text-secondary)]">
                  Sign in directly with Microsoft 365, Gmail, iCloud/IMAP, Plaud Voice Notes, or MCP servers — no developer setup needed
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="new-connector-btn"
                  onClick={() => openOtherModal('email')}
                  className="ui-btn-secondary !text-xs"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Connect Any Email</span>
                </button>
                <button
                  type="button"
                  onClick={() => void loadConnectors()}
                  className="ui-btn-secondary !px-2.5"
                  title="Refresh accounts"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-12 gap-3.5">
              {/* Card 1: Microsoft 365 / Outlook (1-Click Sign-In, ZERO Azure ID!) */}
              <div
                data-testid="featured-card-m365"
                onClick={() => openM365Modal()}
                className="xl:col-span-4 ui-card ui-card-hover p-4 flex flex-col justify-between gap-3.5 border-blue-200 dark:border-blue-500/35 cursor-pointer"
                style={{
                  backgroundImage:
                    'linear-gradient(135deg, rgba(0, 120, 212, 0.07) 0%, transparent 60%)',
                }}
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="inline-flex items-center gap-2.5">
                      <div className="h-9 w-9 rounded-lg bg-white dark:bg-zinc-900 border border-[var(--border-subtle)] shadow-xs flex items-center justify-center shrink-0">
                        <MicrosoftLogo className="h-4 w-4" />
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-[var(--text-primary)] leading-tight">
                          Microsoft 365 / Outlook
                        </div>
                        <div className="text-[11px] font-medium text-blue-700 dark:text-blue-300">
                          1-Click Microsoft Sign-In
                        </div>
                      </div>
                    </div>
                    <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-500/15 dark:text-blue-300 dark:border-blue-400/30">
                      <Sparkles className="h-2.5 w-2.5" />
                      Instant
                    </span>
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                    Sign in with any personal Outlook/Hotmail or work/school Microsoft 365 account in seconds.
                  </p>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  {m365Connectors.length > 0 ? (
                    <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300 truncate">
                      {m365Connectors.length} account{m365Connectors.length > 1 ? 's' : ''} connected
                    </span>
                  ) : (
                    <span className="text-[11px] text-[var(--text-muted)]">
                      No Azure ID required
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openM365Modal();
                    }}
                    className="ui-btn-primary !py-1.5 !px-3 !text-xs shrink-0"
                  >
                    <span>Connect Microsoft 365</span>
                  </button>
                </div>
              </div>

              {/* Card 2: Google Gmail */}
              <div
                data-testid="featured-card-gmail"
                onClick={() => openGmailModal()}
                className="xl:col-span-3 ui-card ui-card-hover p-4 flex flex-col justify-between gap-3 cursor-pointer"
              >
                <div className="space-y-2">
                  <div className="flex items-center gap-2.5">
                    <div className="h-9 w-9 rounded-lg bg-white dark:bg-zinc-900 border border-[var(--border-subtle)] shadow-xs flex items-center justify-center shrink-0">
                      <GoogleLogo className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-[var(--text-primary)] leading-tight">
                        Google Gmail
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        Email + App Password or OAuth
                      </div>
                    </div>
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                    Connect your Gmail inbox in two quick fields or via Google OAuth 2.0.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openGmailModal();
                  }}
                  className="ui-btn-secondary w-full !py-1.5 !text-xs"
                >
                  <GoogleLogo className="h-3.5 w-3.5" />
                  <span>Connect Gmail</span>
                </button>
              </div>

              {/* Card 3: Any Email (iCloud, Yahoo, Fastmail, IMAP) */}
              <div
                data-testid="featured-card-imap"
                onClick={() => openOtherModal('email')}
                className="xl:col-span-2 ui-card ui-card-hover p-4 flex flex-col justify-between gap-3 cursor-pointer"
              >
                <div className="space-y-2">
                  <div className="h-8 w-8 rounded-lg bg-sky-50 dark:bg-sky-500/15 border border-sky-200 dark:border-sky-400/30 flex items-center justify-center text-sky-600 dark:text-sky-300">
                    <Mail className="h-4 w-4" />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-[var(--text-primary)]">
                      Any Email
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                      iCloud, Yahoo, Fastmail, or custom IMAP.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openOtherModal('email');
                  }}
                  className="ui-btn-secondary w-full !py-1.5 !text-xs"
                >
                  <span>Connect Email</span>
                </button>
              </div>

              {/* Card 4: Plaud Voice Notes (MCP) + External MCP stacked / side-by-side */}
              <div
                data-testid="featured-card-plaud"
                onClick={() => openPlaudModal()}
                className="xl:col-span-3 ui-card ui-card-hover p-4 flex flex-col justify-between gap-3 cursor-pointer"
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-2">
                      <div className="h-8 w-8 rounded-lg bg-fuchsia-50 dark:bg-fuchsia-500/15 border border-fuchsia-200 dark:border-fuchsia-400/30 flex items-center justify-center text-fuchsia-600 dark:text-fuchsia-300">
                        <Mic className="h-4 w-4" />
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-[var(--text-primary)] leading-tight">
                          Plaud MCP &amp; Servers
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          1-Click Plaud MCP OAuth
                        </div>
                      </div>
                    </div>
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                    Sign in to Plaud over official MCP (<code className="font-mono text-[11px]">mcp.plaud.ai</code>) or link custom MCP servers.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openPlaudModal();
                    }}
                    className="ui-btn-secondary !py-1.5 !px-2 !text-xs"
                  >
                    <Mic className="h-3.5 w-3.5" />
                    <span>Plaud MCP</span>
                  </button>
                  <button
                    type="button"
                    data-testid="featured-card-mcp"
                    onClick={(e) => {
                      e.stopPropagation();
                      openOtherModal('mcp');
                    }}
                    className="ui-btn-secondary !py-1.5 !px-2 !text-xs"
                  >
                    <Server className="h-3.5 w-3.5" />
                    <span>MCP Server</span>
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* 2. Connected Accounts & Sync Run History */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Left: Connected Accounts */}
            <section className="lg:col-span-7 ui-card p-5 space-y-4">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Connected Accounts ({connectors.length})
                </h2>
                <p className="text-xs text-[var(--text-muted)]">
                  Click any account to inspect recent sync runs or pull new messages immediately
                </p>
              </div>

              {loading && connectors.length === 0 ? (
                <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] py-8 justify-center">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  <span>Loading connected accounts...</span>
                </div>
              ) : connectors.length === 0 ? (
                <div className="ui-subtle p-6 text-center space-y-3">
                  <div className="mx-auto h-10 w-10 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--accent)]">
                    <Mail className="h-5 w-5" />
                  </div>
                  <div>
                    <div className="text-sm font-medium text-[var(--text-primary)]">
                      No accounts connected yet
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] mt-1 max-w-md mx-auto">
                      Click <strong>Connect Microsoft 365</strong> or <strong>Connect Gmail</strong> above to link your inbox in seconds.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  {connectors.map((c) => {
                    const active = c.id === selectedConnectorId;
                    const cfg = c.config || {};
                    const accountEmail =
                      typeof cfg.account_email === 'string' && cfg.account_email.trim()
                        ? cfg.account_email.trim()
                        : typeof cfg.username === 'string' && cfg.username.includes('@')
                          ? cfg.username.trim()
                          : null;
                    const accountName =
                      typeof cfg.account_name === 'string' && cfg.account_name.trim()
                        ? cfg.account_name.trim()
                        : null;
                    const isM365 = c.connector_type === 'email_m365';
                    const isGmail =
                      c.connector_type === 'email_gmail' ||
                      String(cfg.host || '').toLowerCase() === 'imap.gmail.com';
                    const isPlaud = c.connector_type === 'plaud';

                    const visibleConfig = Object.entries(cfg).filter(
                      ([k, v]) =>
                        v !== '' &&
                        v !== null &&
                        k !== 'account_email' &&
                        k !== 'account_name' &&
                        k !== 'username' &&
                        !HIDDEN_CONFIG_DISPLAY_KEYS.has(k) &&
                        !SECRET_KEYS.has(k),
                    );

                    return (
                      <div
                        key={c.id}
                        onClick={() => setSelectedConnectorId(c.id)}
                        className={`rounded-xl border p-4 space-y-3 cursor-pointer transition-all ${
                          active
                            ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] shadow-xs'
                            : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              {isM365 && <MicrosoftLogo className="h-3.5 w-3.5 shrink-0" />}
                              {!isM365 && isGmail && <GoogleLogo className="h-3.5 w-3.5 shrink-0" />}
                              {isPlaud && (
                                <Mic className="h-3.5 w-3.5 text-fuchsia-600 dark:text-fuchsia-400 shrink-0" />
                              )}
                              <span className="text-sm font-semibold text-[var(--text-primary)] truncate">
                                {c.name}
                              </span>
                              <span className="ui-badge !text-[11px]">
                                {CONNECTOR_TYPE_LABELS[c.connector_type] || c.connector_type}
                              </span>
                              {renderStatusBadge(c.last_status)}
                              {!c.enabled && (
                                <span className="ui-badge !text-[11px] opacity-75">Paused</span>
                              )}
                            </div>

                            {accountEmail && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200 dark:bg-emerald-500/14 dark:text-emerald-200 dark:border-emerald-400/30">
                                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                  <span>{accountEmail}</span>
                                  {accountName && accountName !== accountEmail && (
                                    <span className="text-emerald-600/80 dark:text-emerald-300/75">
                                      ({accountName})
                                    </span>
                                  )}
                                </span>
                              </div>
                            )}

                            <div className="text-xs text-[var(--text-secondary)] flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              <span>
                                Topic:{' '}
                                <code className="font-mono text-[11px] text-[var(--text-primary)]">
                                  {c.topic_slug}
                                </code>
                              </span>
                              <span>·</span>
                              <span>
                                <strong className="font-semibold text-[var(--text-primary)]">
                                  {c.items_ingested}
                                </strong>{' '}
                                items synced
                              </span>
                              {c.last_sync_at && (
                                <>
                                  <span>·</span>
                                  <span>Last sync {formatRelativeTime(c.last_sync_at)}</span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                            {(isM365 || isGmail || isPlaud) && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (isM365) {
                                    openM365Modal(c);
                                  } else if (isPlaud) {
                                    openPlaudModal(c);
                                  } else {
                                    openGmailModal(c);
                                  }
                                }}
                                className="ui-btn-secondary !py-1.5 !px-2.5 !text-xs"
                                title={
                                  isM365
                                    ? 'Reconnect Microsoft 365 account'
                                    : isPlaud
                                      ? 'Reconnect Plaud MCP account'
                                      : 'Reconnect Google Gmail account'
                                }
                              >
                                <KeyRound className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                                <span>Re-authenticate</span>
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={syncingId === c.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleSyncNow(c);
                              }}
                              className="ui-btn-primary !py-1.5 !px-3 !text-xs"
                            >
                              {syncingId === c.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Play className="h-3.5 w-3.5" />
                              )}
                              <span>Sync Now</span>
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleEditConnector(c);
                              }}
                              className="ui-btn-ghost !p-1.5"
                              title="Edit account settings"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteConnector(c);
                              }}
                              className="ui-btn-ghost !p-1.5 hover:!text-[var(--danger)]"
                              title="Remove account"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {visibleConfig.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {visibleConfig.map(([k, v]) => (
                              <span
                                key={k}
                                className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-secondary)]"
                              >
                                {k}={typeof v === 'string' ? v : JSON.stringify(v)}
                              </span>
                            ))}
                          </div>
                        )}

                        {c.last_error && (
                          <div className="rounded-lg bg-[var(--danger-soft)] border border-[var(--danger-border)] px-3 py-2 text-xs text-[var(--danger)] flex items-start gap-2">
                            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                            <span className="break-words">{c.last_error}</span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Right: Sync Run History */}
            <section className="lg:col-span-5 ui-card p-5 space-y-4 flex flex-col">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <History className="h-4 w-4 text-[var(--accent)]" />
                  <div>
                    <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                      Sync History
                    </h2>
                    <p className="text-xs text-[var(--text-muted)]">
                      {selectedConnector
                        ? `Recent sync runs for ${selectedConnector.name}`
                        : 'Select an account to view sync runs'}
                    </p>
                  </div>
                </div>
                {selectedConnectorId && (
                  <button
                    type="button"
                    onClick={() => void loadRuns(selectedConnectorId)}
                    className="ui-btn-ghost !p-1.5"
                    title="Refresh history"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${runsLoading ? 'animate-spin' : ''}`} />
                  </button>
                )}
              </div>

              {!selectedConnectorId ? (
                <div className="ui-subtle p-6 text-center text-xs text-[var(--text-muted)]">
                  Select a connected account on the left to view its sync history.
                </div>
              ) : runsLoading ? (
                <div className="flex items-center justify-center gap-2 text-xs text-[var(--text-muted)] py-8">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  <span>Loading sync runs...</span>
                </div>
              ) : runs.length === 0 ? (
                <div className="ui-subtle p-6 text-center text-xs text-[var(--text-muted)]">
                  No sync runs yet. Click <strong>Sync Now</strong> to import messages.
                </div>
              ) : (
                <div className="space-y-2.5 max-h-[420px] overflow-y-auto pr-1">
                  {runs.map((r) => (
                    <div key={r.id} className="ui-subtle p-3.5 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        {renderStatusBadge(r.status)}
                        <span className="text-[11px] text-[var(--text-muted)]">
                          {formatDateTime(r.started_at)}
                        </span>
                      </div>
                      <div className="grid grid-cols-4 gap-1.5 text-center">
                        <div className="rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1">
                          <div className="text-xs font-semibold text-[var(--text-primary)]">
                            {r.items_processed}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">Checked</div>
                        </div>
                        <div className="rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1">
                          <div className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                            {r.memories_created}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">Imported</div>
                        </div>
                        <div className="rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1">
                          <div className="text-xs font-semibold text-[var(--text-secondary)]">
                            {r.memories_skipped}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">Skipped</div>
                        </div>
                        <div className="rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1">
                          <div className="text-xs font-semibold text-[var(--accent)]">
                            {r.nodes_created}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">Graph Nodes</div>
                        </div>
                      </div>
                      {r.error && (
                        <div className="text-xs text-[var(--danger)] break-words">{r.error}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* 3. Collapsible Direct File & Archive Import Drawer */}
          <section className="ui-card overflow-hidden">
            <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                data-testid="toggle-direct-ingest"
                onClick={() => setShowDirectIngest((v) => !v)}
                className="flex items-center gap-3 text-left cursor-pointer"
              >
                <div className="h-8 w-8 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--accent)]">
                  <Upload className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-sm font-semibold text-[var(--text-primary)]">
                    Import Local Email Archive or Transcript File
                  </div>
                  <div className="text-xs text-[var(--text-secondary)]">
                    Upload <code className="font-mono text-[11px]">.mbox</code>,{' '}
                    <code className="font-mono text-[11px]">.eml</code>, Plaud JSON transcripts, or MCP JSON exports directly
                  </div>
                </div>
              </button>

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
                        setShowDirectIngest(true);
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
                  {showDirectIngest ? (
                    <ChevronUp className="h-4 w-4" />
                  ) : (
                    <ChevronDown className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>

            {showDirectIngest && (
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
            )}
          </section>
        </div>
      </div>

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
                          <label className="ui-label">Max Recordings</label>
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

      {/* =====================================================================
          MODAL 4: Standard Email (Auto-IMAP) or External MCP
         ===================================================================== */}
      {otherModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-xs"
          onClick={closeAllModals}
        >
          <form
            onSubmit={handleSaveOtherConnector}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md max-h-[92vh] overflow-y-auto ui-card shadow-[var(--shadow-float)] flex flex-col"
          >
            <div className="px-6 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                  {editingConnector
                    ? `Edit ${editingConnector.name}`
                    : otherModal === 'email'
                      ? 'Connect Any Email'
                      : 'Connect External MCP Server'}
                </h2>
                <p className="text-xs text-[var(--text-secondary)]">
                  {otherModal === 'email'
                    ? 'Auto-detects Outlook, iCloud, Yahoo, Fastmail, or custom IMAP'
                    : 'Pull live resources or tools from an external HTTP MCP endpoint'}
                </p>
              </div>
              <button
                type="button"
                onClick={closeAllModals}
                className="ui-btn-ghost !p-1.5"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {otherModal === 'email' && (
                <>
                  {!useMboxInstead && (
                    <>
                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <label className="text-xs font-medium text-[var(--text-secondary)]">
                            Email Address
                          </label>
                          {detectedProvider && (
                            <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                              Auto-detected: {detectedProvider.label}
                            </span>
                          )}
                        </div>
                        <input
                          type="email"
                          required
                          value={emailAddress}
                          onChange={(e) => setEmailAddress(e.target.value)}
                          placeholder="you@icloud.com, you@fastmail.com, you@domain.com"
                          className="ui-input"
                        />
                      </div>

                      <div>
                        <label className="ui-label">
                          {editingConnector ? 'Password (leave blank to keep)' : 'Password / App Password'}
                        </label>
                        <input
                          type="password"
                          required={!editingConnector}
                          value={emailPassword}
                          onChange={(e) => setEmailPassword(e.target.value)}
                          placeholder="••••••••••••"
                          className="ui-input"
                        />
                      </div>
                    </>
                  )}

                  <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs">
                    <summary className="cursor-pointer font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] select-none">
                      Custom IMAP Server or Local MBOX File (Optional)
                    </summary>
                    <div className="pt-3 pb-1 space-y-3 border-t border-[var(--border-subtle)] mt-2.5">
                      <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={useMboxInstead}
                          disabled={Boolean(editingConnector)}
                          onChange={(e) => setUseMboxInstead(e.target.checked)}
                          className="rounded accent-[var(--accent)]"
                        />
                        <span>Use local server MBOX file instead of IMAP</span>
                      </label>

                      {useMboxInstead ? (
                        <div>
                          <label className="ui-label">Server MBOX Path</label>
                          <input
                            type="text"
                            value={mboxPath}
                            onChange={(e) => setMboxPath(e.target.value)}
                            placeholder="/data/mail/archive.mbox"
                            className="ui-input font-mono !text-xs"
                          />
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-2.5">
                          <div className="col-span-2">
                            <label className="ui-label">IMAP Server Host</label>
                            <input
                              type="text"
                              value={customImapHost}
                              onChange={(e) => setCustomImapHost(e.target.value)}
                              placeholder={
                                detectedProvider?.host || 'Auto-detected from email domain'
                              }
                              className="ui-input !text-xs"
                            />
                          </div>
                          <div>
                            <label className="ui-label">Port</label>
                            <input
                              type="number"
                              value={customImapPort}
                              onChange={(e) => setCustomImapPort(e.target.value)}
                              placeholder="993"
                              className="ui-input !text-xs"
                            />
                          </div>
                          <div>
                            <label className="ui-label">Folder</label>
                            <input
                              type="text"
                              value={customImapFolder}
                              onChange={(e) => setCustomImapFolder(e.target.value)}
                              placeholder="INBOX"
                              className="ui-input !text-xs"
                            />
                          </div>
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-2.5">
                        <div>
                          <label className="ui-label">Account Label</label>
                          <input
                            type="text"
                            value={connName}
                            onChange={(e) => setConnName(e.target.value)}
                            placeholder="Optional label"
                            className="ui-input !text-xs"
                          />
                        </div>
                        <div>
                          <label className="ui-label">Memory Topic</label>
                          <input
                            type="text"
                            value={connTopic}
                            onChange={(e) => setConnTopic(e.target.value)}
                            placeholder="email"
                            className="ui-input font-mono !text-xs"
                          />
                        </div>
                      </div>
                    </div>
                  </details>
                </>
              )}

              {otherModal === 'mcp' && (
                <>
                  <div>
                    <label className="ui-label">External MCP Server URL</label>
                    <input
                      type="url"
                      required
                      value={mcpUrl}
                      onChange={(e) => setMcpUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      className="ui-input"
                    />
                  </div>
                  <div>
                    <label className="ui-label">
                      {editingConnector
                        ? 'Bearer Token (leave blank to keep)'
                        : 'Bearer Token (optional)'}
                    </label>
                    <input
                      type="password"
                      value={mcpBearerToken}
                      onChange={(e) => setMcpBearerToken(e.target.value)}
                      placeholder="Optional auth token"
                      className="ui-input"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="ui-label">Connection Name</label>
                      <input
                        type="text"
                        value={connName}
                        onChange={(e) => setConnName(e.target.value)}
                        placeholder="External MCP Feed"
                        className="ui-input"
                      />
                    </div>
                    <div>
                      <label className="ui-label">Tool Name (optional)</label>
                      <input
                        type="text"
                        value={mcpToolName}
                        onChange={(e) => setMcpToolName(e.target.value)}
                        placeholder="list_items"
                        className="ui-input"
                      />
                    </div>
                  </div>
                </>
              )}

              {editingConnector && (
                <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={connEnabled}
                    onChange={(e) => setConnEnabled(e.target.checked)}
                    className="rounded accent-[var(--accent)]"
                  />
                  <span>Automatic sync enabled</span>
                </label>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button type="button" onClick={closeAllModals} className="ui-btn-ghost">
                  Cancel
                </button>
                <button type="submit" disabled={savingConnector} className="ui-btn-primary">
                  {savingConnector && <Loader2 className="h-4 w-4 animate-spin" />}
                  <span>{editingConnector ? 'Save Changes' : 'Connect'}</span>
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
