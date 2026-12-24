import test from "node:test";
import assert from "node:assert/strict";
import { buildReport, DAY, HOUR, moscowMidnight, readTurns, type ActivityEvent } from "../usage.ts";
import { activityEvent, createHistoryReader } from "../history.ts";

const midnight = Date.parse("2026-12-01T00:00:00+03:00");
const minute = HOUR / 60;
const live = { root: true, children: true };
const idle = { root: false, children: false };

test("four weeks roll at Moscow midnight; starts before the window, midnight, future and empty hours", () => {
  const cutoff = midnight - 27 * DAY;
  const now = midnight + 30 * minute;
  const before = buildReport([], midnight - 1);
  assert.equal(before.days[0].start, midnight - DAY);
  assert.equal(before.days.at(-1)?.start, cutoff - DAY);
  assert.equal(moscowMidnight(midnight), midnight);
  const r = buildReport([{
    intervals: [{ start: cutoff - minute, end: cutoff + minute }, { start: midnight - minute, end: null }],
    messages: [cutoff - 1, cutoff, midnight - 1, midnight, now, now + 1].map(at => ({ at, count: 1 })),
  }], now, 0, new Map([[midnight, 0], [midnight - DAY, 12.5], [cutoff, 4]]));
  assert.equal(r.days.length, 28);
  assert.ok(r.days.every((d,i) => d.start === midnight - i * DAY && d.hours.length === 24));
  assert.deepEqual(r.days[0].hours[0], { activeMs: 30 * minute, peak: 1, messages: 2 });
  assert.deepEqual(r.days[1].hours[23], { activeMs: minute, peak: 1, messages: 1 });
  assert.deepEqual(r.days[27].hours[0], { activeMs: minute, peak: 1, messages: 1 });
  assert.equal(r.days[27].weeklyUsagePercent, 4);
  assert.equal(r.days[0].spans[0].to, now - midnight);
  assert.equal(r.days[0].agentMs, 30 * minute);
  assert.equal(r.days[1].agentMs, minute);
  assert.deepEqual(r.days.slice(0, 3).map(day => day.weeklyUsagePercent), [0, 12.5, null]);
  assert.ok(r.days[0].hours.slice(1).every(h => h.activeMs + h.peak + h.messages === 0));
  assert.deepEqual(r.days[2].spans, []);
});

test("six concurrent workers, a handoff at the same instant, and a real idle gap", () => {
  const at = (m: number) => midnight + m * minute;
  const intervals = [0, 1, 2, 3, 4, 5].map(i => ({ start: at(i), end: at(10) }));
  intervals.push({ start: at(10), end: at(12) }, { start: at(20), end: at(65) });
  const d = buildReport([{ intervals, messages: [] }], at(90)).days[0];
  assert.equal(d.agentMs, 92 * minute);
  assert.deepEqual(d.hours[0], { activeMs: 52 * minute, peak: 6, messages: 0 });
  assert.deepEqual(d.hours[1], { activeMs: 5 * minute, peak: 1, messages: 0 });
  assert.deepEqual(d.spans.filter(s => s.count === 6), [{ from: 5 * minute, to: 10 * minute, count: 6 }]);
  assert.ok(!d.spans.some(s => s.from < 20 * minute && s.to > 12 * minute));
  const handoff = buildReport([{ intervals: [{ start: at(0), end: at(1) }, { start: at(1), end: at(2) }], messages: [] }], at(3));
  assert.deepEqual(handoff.days[0].spans, [{ from: 0, to: 2 * minute, count: 1 }]);
});

test("provider waits pause only the waiting turn; nested workers may continue", () => {
  const events: ActivityEvent[] = [
    { kind: "start", at: 1, turn: "a", worker: "root" },
    { kind: "start", at: 2, turn: "b", worker: "child" },
    { kind: "wait", at: 3, turn: null, id: "q", waiting: true },
    { kind: "state", at: 4, turn: "a", running: false },
    { kind: "wait", at: 5, turn: "a", id: "q", waiting: false },
    { kind: "state", at: 7, turn: "a", running: true },
    { kind: "end", at: 8, turn: "b" },
    { kind: "message", at: 9, count: 3 },
    { kind: "interrupt", at: 10 },
  ];
  assert.deepEqual(readTurns(events, live, 0), {
    intervals: [{ start: 1, end: 3 }, { start: 2, end: 8 }, { start: 7, end: 10 }],
    messages: [{ at: 9, count: 3 }],
  });
});

test("duplicate starts and orphaned idle turns never extend through downtime", () => {
  const events: ActivityEvent[] = [
    { kind: "start", at: 1, turn: "old", worker: "root" },
    { kind: "start", at: 2, turn: "old", worker: "root" },
    { kind: "start", at: 100, turn: "new", worker: "root" },
  ];
  assert.deepEqual(readTurns(events, idle, 0).intervals, []);
  assert.deepEqual(readTurns(events, live, 0).intervals, [{ start: 100, end: null }]);
});

type EventRow = Parameters<typeof activityEvent>[0];
// Supply exactly the wire fields consumed by the analytics boundary.
function request(data: Record<string, unknown>, at = 5): EventRow {
  return { type: "client/turn/requested", createdAt: at, scope: { kind: "thread" }, data: {
    initiator: "user", input: [{ type: "text", text: "hello" }], ...data,
  } } as EventRow;
}
test("count human send groups once, independent of attachments, steering, retries and agent-only input", () => {
  const text = { type: "text", text: "hello" };
  const attached = { type: "localImage", path: "picture.png" };
  assert.deepEqual(activityEvent(request({ input: [text, attached] })), { kind: "message", at: 5, count: 1 });
  assert.deepEqual(activityEvent(request({ inputGroups: [[text, attached], [text], [{ ...text, visibility: "agent-only" }]] })), { kind: "message", at: 5, count: 2 });
  for (const data of [{ initiator: "system" }, { initiator: "agent" }, { senderThreadId: "parent" }, { originPluginId: "cron" },
    { retryOfRequestId: "retry" }, { input: [] }, { input: [{ ...text, visibility: "agent-only" }] }]) {
    assert.equal(activityEvent(request(data)), undefined);
  }
});

test("history pagination covers archived/hidden threads; fork copies and inaccessible histories are handled", async () => {
  const makeThread = (i: number) => ({ id: String(i), createdAt: 20, updatedAt: 100, latestAttentionAt: 100,
    originKind: i === 100 ? "fork" : null, status: "idle", activity: { activeBackgroundAgentCount: 0 } });
  const catalog = Array.from({ length: 102 }, (_, i) => makeThread(i));
  const rows = Array.from({ length: 101 }, (_, i) => ({ ...request({}, i), seq: i + 1 }));
  const pages: number[] = [];
  const calls: number[] = [];
  const fake = {
    list: async (q: { offset: number; limit: number; includeHidden: boolean; archived?: boolean }) => {
      assert.equal(q.includeHidden, true);
      assert.equal(q.archived, undefined);
      pages.push(q.offset);
      return catalog.slice(q.offset, q.offset + q.limit);
    },
    events: { list: async (q: { threadId: string; afterSeq: string; limit: string }) => {
      if (q.threadId === "101") throw new Error("unavailable");
      if (q.threadId !== "100") return [];
      calls.push(Number(q.afterSeq));
      return rows.slice(+q.afterSeq, +q.afterSeq + +q.limit);
    } },
  };
  const reader = createHistoryReader(fake as unknown as Parameters<typeof createHistoryReader>[0], new AbortController().signal);
  const r = await reader.read(0);
  assert.deepEqual(pages, [0, 100]);
  assert.deepEqual(calls, [0, 100]);
  assert.equal(r.missingThreads, 1);
  assert.equal(r.histories.flatMap(t => t.messages).length, 81);
  await reader.read(0);
  assert.deepEqual(calls, [0, 100]);
});

test("known machine envelopes are excluded per send group, alongside personal replies in the same thread", () => {
  const ignored = new Set(["nightly-job"]);
  const text = (value: string) => [{ type: "text", text: value }];
  const tag = "[nightly-job:2026-11-26:chunk:42]";
  const auto = text(tag + "\nRun this batch");
  assert.equal(activityEvent(request({ input: auto }), ignored), undefined);
  const inputGroups = [auto, text("Посмотри " + tag), text("[other:2026-11-26]\nHello"), text(tag + " в середине строки")];
  assert.deepEqual(activityEvent(request({ inputGroups }), ignored), { kind: "message", at: 5, count: 3 });
  assert.equal(activityEvent(request({ input: auto }))?.kind, "message");
});
