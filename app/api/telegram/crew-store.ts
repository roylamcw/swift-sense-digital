import { createHash, createHmac } from "node:crypto";
import type { Plan, Slot } from "./availability.ts";

export type Row = Slot & { updated: string; revision: number };
export type Profile = {
  revision: number;
  rows: Row[];
  log: { revision: number; saved: string; days: string[] }[];
  link?: { hash: string; ack?: number; at?: string };
};
export type Session = {
  draft?: Plan;
  expires?: number;
  code?: { hash: string; expires: number };
  last?: { sent: number; update: number };
};
export type RecordSet = { profile: Profile; session: Session };
export type Operation<T> = (record: RecordSet) => { value: T; write?: boolean };
export type Store = { run<T>(action: Operation<T>): Promise<T> };
export const digest = (input: string) => createHash("sha256").update(input).digest("hex");
export function emptyRecord(): RecordSet {
  return { profile: { revision: 0, rows: [], log: [] }, session: {} };
}

// A single workspace for the one paired tester. A new pairing cannot inherit
// the old workspace. No raw Telegram IDs, text or Google credentials in Redis.
const persist = [
  "if (redis.call('GET', KEYS[1]) or '') ~= ARGV[1] then return 0 end",
  "if (redis.call('GET', KEYS[2]) or '') ~= ARGV[2] then return 0 end",
  "if ARGV[3] ~= ARGV[1] then redis.call('SET', KEYS[1], ARGV[3]) end",
  "if ARGV[4] ~= ARGV[2] then redis.call('SET', KEYS[2], ARGV[4], 'EX', 1200) end",
  "return 1",
].join("\n");

export function crewStore(cfg: {token: string; request: string}, env: Record<string, string | undefined>, send = fetch): Store {
  const url = new URL(env.KV_REST_API_URL?.trim() || "");
  const token = env.KV_REST_API_TOKEN?.trim();
  if (url.protocol !== "https:" || url.username || url.password || !token || env.VERCEL_ENV !== "production") {
    throw new Error("storage_unavailable");
  }
  const scope = createHmac("sha256", cfg.token).update("crew-memory:v1:" + cfg.request).digest("hex");
  const prefix = "ssd:crew:{" + scope + "}:";
  const keys = [prefix + "calendar", prefix + "session"];
  async function command(args: (number | string)[]) {
    const response = await send(url, {
      method: "POST", redirect: "error", cache: "no-store",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(args), signal: AbortSignal.timeout(2800),
    });
    if (!response.ok) throw new Error("storage_unavailable");
    const data = await response.json();
    if (data.error || !("result" in data)) throw new Error("storage_failed");
    return data.result;
  }
  return {
    async run<T>(action: Operation<T>) {
      const before = await command(["MGET", ...keys]);
      if (!Array.isArray(before) || before.length !== 2 ||
          !before.every(s => s === null || typeof s === "string")) throw new Error("bad_record");
      const record = emptyRecord();
      if (before[0] !== null) record.profile = JSON.parse(before[0]);
      if (before[1] !== null) record.session = JSON.parse(before[1]);
      if (!Number.isSafeInteger(record.profile.revision) || !Array.isArray(record.profile.rows) ||
          !Array.isArray(record.profile.log) || !record.session || typeof record.session !== "object") {
        throw new Error("bad_record");
      }
      const { value, write } = action(record);
      if (write) {
        // Never replay a confirmation against a different draft on contention.
        const ok = await command(["EVAL", persist, 2, ...keys, before[0] ?? "", before[1] ?? "",
          JSON.stringify(record.profile), JSON.stringify(record.session)]);
        if (ok !== 1) throw new Error("state_changed");
      }
      return value;
    },
  };
}
