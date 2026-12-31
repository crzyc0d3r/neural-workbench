import { useEffect, useRef, useState } from 'react';
import { api, getAuthToken, getWebSocketUrl } from '../lib/api';
import type { ActivityEventDto } from '../types/api';

export type WsStatus = 'connecting' | 'connected' | 'disconnected';

interface UseBrainSocketOptions {
  enabled: boolean;
  onEvent?: (event: ActivityEventDto) => void;
}

export function useBrainSocket({ enabled, onEvent }: UseBrainSocketOptions) {
  const [status, setStatus] = useState<WsStatus>(enabled ? 'connecting' : 'disconnected');
  const [liveEvents, setLiveEvents] = useState<ActivityEventDto[]>([]);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (!enabled) {
      setStatus('disconnected');
      return;
    }

    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    let disposed = false;

    const connect = async () => {
      if (disposed) return;
      setStatus('connecting');

      let wsUrl = getWebSocketUrl();
      if (getAuthToken()) {
        try {
          const ticket = await api.requestWsTicket();
          if (disposed) return;
          wsUrl = getWebSocketUrl(ticket);
        } catch {
          if (disposed) return;
          setStatus('disconnected');
          scheduleReconnect();
          return;
        }
      }

      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }

      ws.onopen = () => {
        if (disposed) return;
        attempt = 0;
        setStatus('connected');
      };

      ws.onmessage = (msg) => {
        if (disposed) return;
        try {
          const parsed = JSON.parse(msg.data as string) as Partial<ActivityEventDto>;
          const event: ActivityEventDto = {
            id: parsed.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            event_type: parsed.event_type || 'event',
            agent: parsed.agent || 'system',
            summary: parsed.summary || JSON.stringify(parsed),
            payload: parsed.payload,
            created_at: parsed.created_at || new Date().toISOString(),
          };
          setLiveEvents((prev) => [event, ...prev].slice(0, 60));
          onEventRef.current?.(event);
        } catch {
          // ignore non-JSON keepalive frames
        }
      };

      ws.onerror = () => {
        // onclose will trigger reconnect
      };

      ws.onclose = () => {
        if (disposed) return;
        setStatus('disconnected');
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      attempt += 1;
      const delay = Math.min(1000 * Math.pow(1.6, attempt), 15000);
      reconnectTimer = window.setTimeout(() => {
        void connect();
      }, delay);
    };

    void connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      }
    };
  }, [enabled]);

  return { status, liveEvents };
}
