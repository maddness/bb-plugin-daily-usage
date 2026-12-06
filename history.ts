import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readTurns, type ActivityEvent, type ThreadUsage } from "./usage.ts";

type Threads = BbPluginApi["sdk"]["threads"];
type Thread = Awaited<ReturnType<Threads["list"]>>[number];
type Event = Awaited<ReturnType<Threads["events"]["list"]>>[number];
type ThreadHistory = ThreadUsage & { codexSessions: string[] };

const types = [
  "thread/identity",
  "turn/started", "turn/completed", "turn/mainRun/updated", "system/thread/interrupted",
  "client/turn/requested", "system/interaction/lifecycle", "system/permissionGrant/lifecycle",
  "system/userQuestion/lifecycle",
] as const;

type Request = Extract<Event, { type: "client/turn/requested" }>["data"];
const envelope = /^\s*\[([a-zA-Z0-9._-]+):\d{4}-\d{2}-\d{2}(?::[^\]\r\n]+)?\][ \t]*(?:\r?\n|$)/;
const noMarkers: ReadonlySet<string> = new Set();

function isUserGroup(group: Request["input"], ignored: ReadonlySet<string>) {
  const visible = group.filter(part => part.visibility !== "agent-only");
  if (visible.length === 0) return false;
  const firstText = visible.find(part => part.type === "text");
  const marker = ignored.size && firstText && envelope.exec(firstText.text);
  return !marker || !ignored.has(marker[1]);
}

export function activityEvent(row: Event, ignored: ReadonlySet<string> = noMarkers): ActivityEvent | undefined {
  const at = row.createdAt;
  const turn = row.scope.kind === "turn" ? row.scope.turnId : null;
  switch (row.type) {
    case "turn/started":
      if (turn) return { kind: "start", at, turn, worker: row.data.parentToolCallId ? "child/" + turn : "root" };
      break;
    case "turn/completed":
      if (turn) return { kind: "end", at, turn };
      break;
    case "turn/mainRun/updated":
      return { kind: "state", at, turn, running: row.data.state === "running" };
    case "system/thread/interrupted":
      return { kind: "interrupt", at };
    case "system/interaction/lifecycle": {
      const interaction = row.data.interaction;
      if (interaction.origin.kind !== "provider") break;
      if (interaction.payload.kind !== "approval" && interaction.payload.kind !== "user_question") break;
      return { kind: "wait", at, turn, id: interaction.id,
        waiting: interaction.status === "pending" || interaction.status === "resolving" };
    }
    case "system/permissionGrant/lifecycle":
    case "system/userQuestion/lifecycle":
      return { kind: "wait", at, turn, id: row.data.interactionId,
        waiting: row.data.status === "pending" || row.data.status === "resolving" };
    case "client/turn/requested": {
      const data = row.data;
      if (data.initiator !== "user" || data.senderThreadId || data.originPluginId || data.retryOfRequestId) break;
      if (data.systemMessageKind && data.systemMessageKind !== "unlabeled") break;
      const groups = data.inputGroups?.length ? data.inputGroups : [data.input];
      const count = groups.filter(group => isUserGroup(group, ignored)).length;
      if (count) return { kind: "message", at, count };
      break;
    }
  }
}

async function getHistory(
  api: Threads, thread: Thread, cutoff: number, ignored: ReadonlySet<string>, signal: AbortSignal,
): Promise<ThreadHistory> {
  const events: ActivityEvent[] = [];
  const codexSessions = new Set<string>();
  let afterSeq = 0;
  let limit = 100;
  for (;;) {
    let rows: Event[];
    try {
      rows = await api.events.list({ threadId: thread.id, afterSeq: String(afterSeq), order: "asc", limit: String(limit), types, signal });
    } catch (error) {
      if (limit > 1 && error instanceof Error && /413|8 MiB|event_data_too_large/i.test(error.message)) {
        limit = Math.max(1, Math.floor(limit / 2));
        continue;
      }
      throw error;
    }
    for (const row of rows) {
      // BB copies the parent's events with their original timestamps on fork.
      if (thread.originKind === "fork" && row.createdAt < thread.createdAt) continue;
      if (thread.providerId === "codex" && row.type === "thread/identity") {
        codexSessions.add(row.data.providerThreadId);
      }
      const event = activityEvent(row, ignored);
      if (event) events.push(event);
    }
    if (rows.length < limit) break;
    afterSeq = rows[rows.length - 1].seq;
  }
  const running = thread.status === "active" || thread.status === "stopping";
  return {
    ...readTurns(events, { root: running, children: running || thread.activity.activeBackgroundAgentCount > 0 }, cutoff),
    codexSessions: [...codexSessions],
  };
}

export function createHistoryReader(api: Threads, signal: AbortSignal, ignored: ReadonlySet<string> = noMarkers) {
  const cache = new Map<string, { updated: number; status: string; usage: ThreadHistory }>();
  return {
    invalidate(threadId: string) { cache.delete(threadId); },
    async read(cutoff: number) {
      const threads = new Map<string, Thread>();
      const pageSize = 100;
      for (let offset = 0; ; offset += pageSize) {
        // With archived omitted, the SDK includes both archived and unarchived threads.
        const page = await api.list({ includeHidden: true, limit: pageSize, offset, signal });
        for (const thread of page) {
          if (Math.max(thread.updatedAt, thread.latestAttentionAt) >= cutoff ||
              thread.status === "active" || thread.status === "stopping" || thread.activity.activeBackgroundAgentCount > 0) {
            threads.set(thread.id, thread);
          }
        }
        if (page.length < pageSize) break;
      }
      for (const id of cache.keys()) if (!threads.has(id)) cache.delete(id);

      const queue = threads.values();
      const histories: ThreadHistory[] = [];
      let missingThreads = 0;
      async function worker() {
        for (const thread of queue) {
          signal.throwIfAborted();
          const cached = cache.get(thread.id);
          const updated = Math.max(thread.updatedAt, thread.latestAttentionAt);
          if (cached && cached.updated === updated && cached.status === thread.status && thread.status === "idle") {
            histories.push(cached.usage);
            continue;
          }
          try {
            const usage = await getHistory(api, thread, cutoff, ignored, signal);
            cache.set(thread.id, { updated, status: thread.status, usage });
            histories.push(usage);
          } catch {
            signal.throwIfAborted();
            cache.delete(thread.id);
            missingThreads++;
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, threads.size) }, worker));
      return { histories, missingThreads };
    },
  };
}
