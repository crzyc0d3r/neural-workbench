import { useEffect, useRef, useState } from 'react';
import { api, getAuthToken, getWebSocketUrl } from '../lib/api';
import type { ActivityEventDto } from '../types/api';

export type WsStatus = 'connecting' | 'connected' | 'disconnected';

interface UseBrainSocketOptions {
  enabled: boolean;
  capture: boolean;
  onEvent?: (event: ActivityEventDto) => void;
}

export function useBrainSocket({ enabled, capture, onEvent }: UseBrainSocketOptions) {
  const [status, setStatus] = useState<WsStatus>(enabled ? 'connecting' : 'disconnected');
  const [liveEvents, setLiveEvents] = useState<ActivityEventDto[]>([]);
  const captureRef = useRef(capture);
  captureRef.current = capture;
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (!enabled) {
      setStatus('disconnected');
      setLiveEvents([]);
      return;
    }

    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    let disposed = false;
    // A burst of tool calls should not re-render the entire app on every frame.
    const pending: ActivityEventDto[] = [];
    const requests: ActivityEventDto[] = [];
    let flush: number | null = null;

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
          onEventRef.current?.(event);
          if (!captureRef.current) return;
          const queue = event.event_type === 'mcp_request' ? requests : pending;
          queue.unshift(event);
          if (queue.length > 120) queue.pop();
          if (flush === null) {
            flush = window.setTimeout(() => {
              flush = null;
              const batch = pending.splice(0);
              const hits = requests.splice(0);
              setLiveEvents(prev => [
                ...[...hits, ...prev.filter(e => e.event_type === 'mcp_request')].slice(0, 120),
                ...[...batch, ...prev.filter(e => e.event_type !== 'mcp_request')].slice(0, 60),
              ]);
            }, 100);
          }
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
      if (flush !== null) window.clearTimeout(flush);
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
