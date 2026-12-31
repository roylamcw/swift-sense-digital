import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const WEBHOOK_URL = "https://www.swiftsensedigital.com/api/telegram/webhook";
const PAIR_WINDOW = 30 * 60;
const DELIVERY_WINDOW = 24 * 60 * 60;
type Environment = Record<string, string | undefined>;

export function configuration(env: Environment) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const request = env.TELEGRAM_PAIR_REQUEST?.trim();
  if (env.VERCEL_ENV !== "production" || !token || !request ||
      !/^\d{5,16}:[\w-]{30,80}$/.test(token) || !/^\d{10}:[a-f0-9]{64}$/.test(request)) {
    return null;
  }
  const [issued, digest] = request.split(":");
  return { token, request, issued: Number(issued), digest };
}

type Configuration = NonNullable<ReturnType<typeof configuration>>;

export function privateMessage(update: unknown) {
  if (!update || typeof update !== "object" || !("message" in update) ||
      !("update_id" in update) || !Number.isSafeInteger(update.update_id)) return null;
  const m = update.message as {
    chat?: { type?: string; id?: number };
    from?: { id?: number; is_bot?: boolean };
    date: number; message_id: number; text?: string; reply_to_message?: { message_id?: number };
  };
  const id = m?.from?.id;
  if (!id || !Number.isSafeInteger(id) || id <= 0 || m.from?.is_bot !== false ||
      m.chat?.type !== "private" || id !== m.chat.id ||
      !Number.isSafeInteger(m.date) || !Number.isSafeInteger(m.message_id) ||
      m.message_id <= 0 || typeof m.text !== "string" ||
      "forward_origin" in m || "via_bot" in m || "business_connection_id" in m) return null;
  return { id, date: m.date, text: m.text, replyTo: m.reply_to_message?.message_id };
}

// The two parts authenticate Telegram's callback and pin the one paired user.
// The header contains neither the raw Telegram user ID nor the bot token.
export function tag(config: Configuration, kind: "webhook" | "sender", id = 0) {
  return createHmac("sha256", config.token)
    .update(["ssd-crew-v1", config.request, kind, id].join(":")).digest("base64url");
}

export function matches(value: string, expected: string) {
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Never print Telegram's free text, URLs, addresses or identifiers.
function deliverySummary(info: Record<string, unknown>, now: number) {
  const count = info.pending_update_count;
  const pending = typeof count === "number" && Number.isInteger(count) &&
    count >= 0 && count <= 2147483647 ? count : "unknown";
  const date = info.last_error_date;
  const time = typeof date === "number" && Number.isInteger(date) &&
    date >= 1000000000 && date <= now + 60 ? new Date(date * 1000).toISOString()
    : date === undefined ? "none" : "unknown";
  const message = info.last_error_message;
  let error = message === undefined && date === undefined ? "none" : "other";
  if (typeof message === "string") {
    const status = /^Wrong response from the webhook:\s*([345]\d\d)(?:\s|$)/i.exec(message);
    if (status) error = "http_" + status[1];
    else if (/timed out|timeout/i.test(message)) error = "timeout";
    else if (/certificate|ssl|tls/i.test(message)) error = "tls";
    else if (/resolve|dns/i.test(message)) error = "dns";
    else if (/connection/i.test(message)) error = "connection";
  }
  return "delivery pending=" + pending + " last_error_time=" + time + " error=" + error;
}

// Production operator opt-in only. Never poll a bot with an existing webhook,
// advance its update offset, drop pending updates, or replace another service.
export async function pairTelegram(
  env: Environment, send = fetch, now = Math.floor(Date.now() / 1000),
  { checkDelivery = false } = {},
) {
  if (env.VERCEL_ENV !== "production" || !env.TELEGRAM_PAIR_REQUEST) return "inactive";
  const cfg = configuration(env);
  if (!cfg) return "check_settings";
  const age = now - cfg.issued;
  const deliveryOnly = age > PAIR_WINDOW;
  if (age < 0 || age > DELIVERY_WINDOW || (deliveryOnly && !checkDelivery)) return "inactive";
  const { token } = cfg;

  // Record only operator-defined stages and bounded numeric response codes.
  // Request URLs, exceptions and Telegram descriptions may contain secrets.
  type Method = "getMe" | "getWebhookInfo" | "getUpdates" | "setWebhook";
  let stage: Method | "verifyWebhook" = "getMe";
  let failed = "unexpected";
  const code = (n: unknown) => typeof n === "number" && Number.isInteger(n) &&
    n >= 100 && n <= 599 ? n : "none";

  async function call(method: Method, params: Record<string, unknown> = {}, verify = false) {
    stage = verify ? "verifyWebhook" : method;
    failed = "transport";
    const res = await send("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      cache: "no-store",
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(8000),
    });
    failed = "invalid_json http=" + code(res.status);
    const data = await res.json();
    if (!res.ok || data?.ok !== true) {
      failed = "rejected http=" + code(res.status) + " telegram=" + code(data?.error_code);
      throw new Error("telegram_request_failed");
    }
    failed = "unexpected";
    return data.result;
  }

  try {
    const me = await call("getMe");
    if (me?.is_bot !== true || me.username?.toLowerCase() !== "ssdcrewbot") return "wrong_bot";
    const current = await call("getWebhookInfo");
    if (current?.url === WEBHOOK_URL) {
      return checkDelivery ? deliverySummary(current, now) : "already_registered";
    }
    // Past 30 minutes, even a missing or malformed webhook cannot trigger pairing.
    if (deliveryOnly) return "delivery webhook_unverified";
    if (current?.url !== "") return "existing_webhook_untouched";

    const updates = await call("getUpdates", { limit: 100, timeout: 0 });
    if (!Array.isArray(updates) || updates.length >= 100) return "check_pending_updates";
    const candidates = new Set<number>();
    // Keep only the furthest matching step, never message content or IDs.
    const reasons = ["empty_queue", "no_private_text", "outside_window",
      "no_start", "missing_code", "invalid_format", "code_mismatch"];
    let progress = updates.length ? 1 : 0;
    for (const update of updates) {
      const m = privateMessage(update);
      if (!m) continue;
      progress = Math.max(progress, 2);
      if (m.date < cfg.issued || m.date > now + 30) continue;
      progress = Math.max(progress, 3);
      const [command, invite, ...extra] = m.text.trim().split(/\s+/);
      if (!/^\/start(?:@ssdcrewbot)?$/i.test(command)) continue;
      progress = Math.max(progress, 4);
      if (!invite) continue;
      progress = Math.max(progress, 5);
      if (extra.length || !/^[A-Za-z0-9_-]{32,64}$/.test(invite)) continue;
      progress = 6;
      if (matches(createHash("sha256").update(invite).digest("hex"), cfg.digest)) {
        candidates.add(m.id);
      }
    }
    if (!candidates.size) return "no_match " + reasons[progress];
    if (candidates.size !== 1) return "ambiguous_pairing";
    const [id] = candidates;
    const installed = await call("setWebhook", {
      url: WEBHOOK_URL,
      allowed_updates: ["message"],
      max_connections: 1,
      drop_pending_updates: false,
      secret_token: tag(cfg, "webhook") + "_" + tag(cfg, "sender", id),
    });
    if (installed !== true) return "registration_unverified";
    const check = await call("getWebhookInfo", {}, true);
    return check?.url === WEBHOOK_URL ? "registered" : "registration_unverified";
  } catch (error) {
    if (failed === "transport" && error instanceof Error) {
      if (error.name === "TimeoutError") failed = "timeout";
      const cause = error.cause;
      if (cause && typeof cause === "object" && "code" in cause) {
        const allowed = ["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
          "ECONNREFUSED", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"];
        if (typeof cause.code === "string" && allowed.includes(cause.code)) {
          failed += " " + cause.code;
        }
      }
    }
    return "telegram_request_failed " + stage + " " + failed;
  }
}
