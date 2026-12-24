import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DAYS } from "./usage.ts";

const run = promisify(execFile);
const shares = z.array(z.tuple([z.number(), z.number().nonnegative()])).max(DAYS);

export function createWeeklyUsageReader(bb: BbPluginApi, lifetime: AbortSignal) {
  let script: string | undefined;
  let warned = false;
  return async (sessions: ReadonlySet<string>, first: number) => {
    if (!sessions.size) return new Map<number, number>();
    try {
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(25_000)]);
      const { codex } = await bb.sdk.system.usageLimits({ providerId: "codex", refresh: false, signal });
      if (codex?.status !== "ok" || typeof codex.accountKey !== "string" ||
          !codex.windows.some(window => window.kind === "weekly")) {
        return new Map<number, number>();
      }
      if (!script) {
        const { plugins } = await bb.sdk.plugins.list();
        const own = plugins.find(plugin => plugin.id === bb.pluginId);
        if (!own) throw new Error("Daily Usage source is unavailable");
        script = join(own.rootDir, "weekly_usage.py");
      }
      // Only the account hash and native session IDs identify the sessions.
      const account = createHash("sha256").update(codex.accountKey).digest("hex");
      const home = process.env.CODEX_HOME || join(homedir(), ".codex");
      const child = run("python3", ["-I", script, home, bb.storage.database().name, String(first)], {
        env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
        signal,
        maxBuffer: 8_192,
      });
      child.child.stdin?.on("error", () => {});
      child.child.stdin?.end(JSON.stringify({ account, sessions: [...sessions], days: DAYS }));
      const { stdout } = await child;
      warned = false;
      return new Map(shares.parse(JSON.parse(stdout)));
    } catch {
      if (!lifetime.aborted && !warned) {
        bb.log.warn("Could not read historical Codex weekly quota samples.");
        warned = true;
      }
      return new Map<number, number>();
    }
  };
}
