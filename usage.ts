export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const DAYS = 14;
export const MOSCOW_OFFSET = 3 * HOUR;

export function moscowMidnight(time: number): number {
  return Math.floor((time + MOSCOW_OFFSET) / DAY) * DAY - MOSCOW_OFFSET;
}

export type ActivityEvent =
  | { kind: "start"; at: number; turn: string; worker: string }
  | { kind: "end"; at: number; turn: string }
  | { kind: "state"; at: number; turn: string | null; running: boolean }
  | { kind: "wait"; at: number; turn: string | null; id: string; waiting: boolean }
  | { kind: "interrupt"; at: number }
  | { kind: "message"; at: number; count: number };

export interface ThreadUsage {
  intervals: { start: number; end: number | null }[];
  messages: { at: number; count: number }[];
}

interface Turn {
  id: string;
  worker: string;
  since: number | null;
  running: boolean;
  waits: Set<string>;
  lastAt: number;
}

// A BB thread can contain provider-native child turns as well as its main turn.
// An open interval is extended only while BB still reports that worker as live.
export function readTurns(
  events: Iterable<ActivityEvent>,
  live: { root: boolean; children: boolean },
  cutoff: number,
): ThreadUsage {
  const intervals: ThreadUsage["intervals"] = [];
  const messages: ThreadUsage["messages"] = [];
  const turns = new Map<string, Turn>();
  const workers = new Map<string, Turn>();

  function closeSpan(turn: Turn, end: number | null) {
    if (turn.since !== null && (end === null || (end > turn.since && end > cutoff))) {
      intervals.push({ start: Math.max(turn.since, cutoff), end });
    }
    turn.since = null;
  }

  function finish(turn: Turn, at: number | null) {
    closeSpan(turn, at);
    turns.delete(turn.id);
    workers.delete(turn.worker);
  }

  for (const event of events) {
    if (event.kind === "message") {
      if (event.at >= cutoff) messages.push({ at: event.at, count: event.count });
      continue;
    }
    if (event.kind === "interrupt") {
      for (const turn of turns.values()) finish(turn, event.at);
      continue;
    }
    if (event.kind === "start") {
      if (turns.has(event.turn)) continue;
      const previous = workers.get(event.worker);
      // A missing terminal event must not turn a gap between sessions into work.
      if (previous) finish(previous, previous.lastAt);
      const turn: Turn = {
        id: event.turn, worker: event.worker, since: event.at,
        running: true, waits: new Set(), lastAt: event.at,
      };
      turns.set(turn.id, turn);
      workers.set(turn.worker, turn);
      continue;
    }
    const turn = event.turn === null ? workers.get("root") : turns.get(event.turn);
    if (!turn) continue;
    turn.lastAt = event.at;
    if (event.kind === "end") {
      finish(turn, event.at);
      continue;
    }
    if (event.kind === "state") turn.running = event.running;
    if (event.kind === "wait") {
      if (event.waiting) turn.waits.add(event.id);
      else turn.waits.delete(event.id);
    }
    if (turn.running && turn.waits.size === 0) turn.since ??= event.at;
    else closeSpan(turn, event.at);
  }

  for (const turn of turns.values()) {
    const isLive = turn.worker === "root" ? live.root : live.children;
    finish(turn, isLive ? null : turn.lastAt);
  }
  return { intervals, messages };
}

export interface HourUsage {
  activeMs: number;
  peak: number;
  messages: number;
}
export interface DayUsage {
  start: number;
  agentMs: number;
  weeklyUsagePercent: number | null;
  spans: { from: number; to: number; count: number }[];
  hours: HourUsage[];
}
export interface UsageReport {
  asOf: number;
  missingThreads: number;
  days: DayUsage[];
}

export function buildReport(
  threads: Iterable<ThreadUsage>, now: number, missingThreads = 0,
  weeklyUsage: ReadonlyMap<number, number> = new Map(),
): UsageReport {
  const first = moscowMidnight(now) - (DAYS - 1) * DAY;
  const days: DayUsage[] = Array.from({ length: DAYS }, (_, i) => ({
    start: first + i * DAY,
    agentMs: 0,
    weeklyUsagePercent: weeklyUsage.get(first + i * DAY) ?? null,
    spans: [],
    hours: Array.from({ length: 24 }, () => ({ activeMs: 0, peak: 0, messages: 0 })),
  }));
  const edges = new Map<number, number>();
  for (const thread of threads) {
    for (const interval of thread.intervals) {
      const start = Math.max(interval.start, first);
      const end = Math.min(interval.end ?? now, now);
      if (end <= start) continue;
      edges.set(start, (edges.get(start) ?? 0) + 1);
      edges.set(end, (edges.get(end) ?? 0) - 1);
    }
    for (const { at, count } of thread.messages) {
      if (at < first || at > now) continue;
      const hour = Math.floor((at - first) / HOUR);
      days[Math.floor(hour / 24)].hours[hour % 24].messages += count;
    }
  }

  // Group simultaneous starts and finishes before advancing the sweep.
  let concurrency = 0;
  let previous = first;
  for (const [at, delta] of [...edges].sort(([a], [b]) => a - b)) {
    if (delta === 0) continue;
    while (concurrency > 0 && previous < at) {
      const day = days[Math.floor((previous - first) / DAY)];
      const end = Math.min(at, day.start + DAY);
      day.spans.push({ from: previous - day.start, to: end - day.start, count: concurrency });
      day.agentMs += concurrency * (end - previous);
      while (previous < end) {
        const hour = Math.floor((previous - day.start) / HOUR);
        const next = Math.min(end, day.start + (hour + 1) * HOUR);
        day.hours[hour].activeMs += next - previous;
        day.hours[hour].peak = Math.max(day.hours[hour].peak, concurrency);
        previous = next;
      }
    }
    concurrency += delta;
    previous = at;
  }
  return { asOf: now, missingThreads, days: days.reverse() };
}
