import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createHistoryReader } from "./history.ts";
import { buildReport, DAY, DAYS, moscowMidnight, type UsageReport } from "./usage.ts";
import { createWeeklyUsageReader } from "./weekly-usage.ts";

const hour = z.object({ activeMs: z.number(), peak: z.number(), messages: z.number() });
const span = z.object({ from: z.number(), to: z.number(), count: z.number() });
const day = z.object({
  start: z.number(), agentMs: z.number(), weeklyUsagePercent: z.number().nullable(),
  spans: z.array(span), hours: z.array(hour).length(24),
});
export const rpcContract = defineRpcContract({
  report: {
    input: z.null(),
    output: z.object({
      asOf: z.number(), missingThreads: z.number(),
      days: z.array(day).length(DAYS),
    }),
  },
});

function createReportSource(
  bb: BbPluginApi, signal: AbortSignal, markerList: string,
  readWeeklyUsage: ReturnType<typeof createWeeklyUsageReader>,
) {
  const markers = new Set(markerList.split(/[,\s]+/).filter(Boolean));
  const reader = createHistoryReader(bb.sdk.threads, signal, markers);
  let snapshot: UsageReport | undefined;
  let loading: Promise<UsageReport> | undefined;
  return {
    invalidate: reader.invalidate,
    async load() {
      const now = Date.now();
      const midnight = moscowMidnight(now);
      if (snapshot && snapshot.days[0].start === midnight && now - snapshot.asOf < 8_000) return snapshot;
      if (loading) return loading;
      const first = midnight - (DAYS - 1) * DAY;
      loading = reader.read(first).then(async ({ histories, missingThreads }) => {
        const sessions = new Set(histories.flatMap(history => history.codexSessions));
        const weeklyUsage = await readWeeklyUsage(sessions, first);
        snapshot = buildReport(histories, Date.now(), missingThreads, weeklyUsage);
        return snapshot;
      }).finally(() => { loading = undefined; });
      return loading;
    },
  };
}

export default async function plugin(bb: BbPluginApi) {
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  const settings = bb.settings.define({
    automationMarkers: {
      type: "string", default: "", label: "Метки автоматических сообщений",
      description: "Через запятую. Укажите имена меток из первой строки вида [метка:YYYY-MM-DD:…].",
    },
  });
  const initial = await settings.get();
  const readWeeklyUsage = createWeeklyUsageReader(bb, lifetime.signal);
  let source = createReportSource(bb, lifetime.signal, initial.automationMarkers, readWeeklyUsage);
  settings.onChange(next => {
    source = createReportSource(bb, lifetime.signal, next.automationMarkers, readWeeklyUsage);
  });
  bb.events.on("experimental_thread.events", ({ thread }) => source.invalidate(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => source.invalidate(thread.id));
  bb.rpc.register(rpcContract, { report: () => source.load() }, { experimental_discoverable: true });

  bb.onInstall(async () => {
    const key = "sidebar.visiblePluginPanels";
    const { preferences } = await bb.sdk.system.uiPreferences.list();
    const { value, revision } = preferences[key];
    // A null preference uses BB's default navigation; keep its built-in destinations.
    if (Array.isArray(value) && !value.includes("daily-usage/timeline")) {
      await bb.sdk.system.uiPreferences.set({ key, value: [...value, "daily-usage/timeline"], expectedRevision: revision });
    }
  });
}
