import type { ActivityEventDto, OperationsSnapshot, RequestCounts } from '../types/api';

function add(to: RequestCounts, counts: RequestCounts) {
  to.requests += counts.requests;
  to.errors += counts.errors;
  to.elapsed_ms += counts.elapsed_ms;
}

function empty() {
  return { requests: 0, errors: 0, elapsed_ms: 0 };
}

// Start from the server's watermark, then fold in newer live completions exactly
// once. A different instance denotes a restart and a new sequence of requests.
export function trafficWindow(snapshot: OperationsSnapshot, events: ActivityEventDto[], span: number) {
  const { traffic } = snapshot;
  const live = events.filter(e => e.event_type === 'mcp_request'
    && e.payload?.instance === snapshot.instance && Number(e.payload.sequence) > traffic.sequence);
  const completed = Array.from(new Map(live.map(e => [e.payload?.sequence, e])).values())
    .sort((a, b) => Number(b.payload?.sequence) - Number(a.payload?.sequence));
  const minuteOf = (iso: string) => Math.floor(Date.parse(iso) / 60000);
  const end = Math.max(minuteOf(snapshot.sampled_at), ...completed.map(e => minuteOf(e.created_at)));
  const buckets = new Map(traffic.minutes.map(m => [m.minute, { ...m }]));
  const operations = Object.fromEntries(Object.entries(traffic.operations).map(([k, v]) => [k, { ...v }]));
  // Apply absolute counters in sequence order. If more than 120 completions
  // land between polls, a newer frame still includes dropped predecessors.
  for (const event of completed.slice().reverse()) {
    const minute = minuteOf(event.created_at);
    const counts = { requests: 1, errors: Number(event.payload?.failed), elapsed_ms: Number(event.payload?.duration_ms) };
    const bucket = buckets.get(minute) ?? { ...empty(), minute };
    const latest = event.payload?.minute_counts as typeof bucket | undefined;
    if (!latest) add(bucket, counts);
    buckets.set(minute, latest ?? bucket);
    const operation = event.payload?.operation_counts as RequestCounts | undefined;
    if (operation) operations[event.summary] = operation;
    else add(operations[event.summary] ??= empty(), counts);
  }
  const total = empty();
  const minutes = Array.from({ length: span }, (_, i) => {
    const minute = end - span + 1 + i;
    const data = buckets.get(minute) ?? { ...empty(), minute };
    add(total, data);
    return data;
  });
  return {
    minutes, total, operations,
    recent: [...completed, ...traffic.recent].slice(0, 120),
    sequence: Number(completed[0]?.payload?.sequence ?? traffic.sequence),
  };
}
