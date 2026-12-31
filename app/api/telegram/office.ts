import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { matches } from "./pairing.ts";
import { digest, type Store, type Profile } from "./crew-store.ts";
import { covers, invitation, startsAt, status, type Shift } from "./offers.ts";

type Config = { token: string; request: string };
// The chat address is bound to the existing private pairing. Never accept a
// recipient from Sheets, and never return one to the workbook or logs.
const addressKey = (cfg: Config) => Buffer.from(hkdfSync("sha256", cfg.token, cfg.request, "ssd:crew:office:v1", 32));
export function sealAddress(cfg: Config, id: number) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", addressKey(cfg), iv);
  const ciphertext = Buffer.concat([cipher.update(String(id)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}
function address(cfg: Config, value: string) {
  const bytes = Buffer.from(value, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", addressKey(cfg), bytes.subarray(0,12));
  decipher.setAuthTag(bytes.subarray(12,28));
  const id = Number(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
  if (!Number.isSafeInteger(id) || id <= 0) throw Error("invalid_address");
  return id;
}

// Pinned SHA-256 fingerprint of the operator key generated in the owner's
// private script properties. The key itself is never in the repository, sheet
// or Telegram. This check is additional to workbook identity and /link.
const operatorDigest = "b204bbaa7770eb6efdf01d5a01ea4633a3db26501119adcca6804522eda5dfda";
export function officeAllowed(key: string, fingerprint = operatorDigest) {
  return !!fingerprint && /^[a-f0-9]{64}$/.test(key) && matches(digest(key), fingerprint);
}

const label = (v: unknown) => typeof v === "string" && /^[\p{L}\p{N}][\p{L}\p{N} &’'(),+-]{0,75}$/u.test(v) && v === v.trim();
function valid(o: Shift) {
  return o && Object.keys(o).length === 6 && o.member === "C01" && label(o.role) && label(o.event) &&
    typeof o.day === "string" && /^20\d\d-\d\d-\d\d$/.test(o.day) && Number.isFinite(Date.parse(o.day)) &&
    new Date(o.day).toISOString().slice(0,10) === o.day && Number.isInteger(o.start) && Number.isInteger(o.end) &&
    o.start >= 0 && o.end > o.start && o.end < 1440;
}
function same(a: Shift, b: Shift) {
  return a.day === b.day && a.start === b.start && a.end === b.end && a.event === b.event && a.role === b.role;
}
function view(p: Profile, now: number) {
  return (p.offers ?? []).map(o => ({
    day:o.day, start:o.start, end:o.end, event:o.event, role:o.role, member:o.member, status:status(p,o,now),
  }));
}
type Result = { error: string } | { status: string } | { offers: ReturnType<typeof view> };
type Booking = { destination: string } | Result;

export async function officeAction(store: Store, cfg: Config, token: string,
  shift: Shift | null, now: number, send = fetch): Promise<Result> {
  if (shift !== null && !valid(shift)) return {error:"invalid"};
  const reservation = await store.run<Booking>(({profile:p, session:s}) => {
    const error = (reason:string) => ({value:{error:reason}});
    if (!p.link || !matches(digest(token), p.link.hash)) return error("denied");
    if (shift === null) return {value:{offers:view(p, now)}};
    if (!p.destination) return error("message_cw");
    if (startsAt(shift) <= now || startsAt(shift) > now + 91*86400) return error("expired");
    const offers = (p.offers ?? []).filter(o => startsAt(o) > now - 90*86400);
    const prior = offers.find(o => same(o,shift));
    if (prior && prior.status !== "Failed") return {value:{status:status(p,prior,now)}};
    if (s.draft && (s.expires ?? 0) > now) return error("draft");
    if (!covers(p,shift)) return error("availability");
    if (offers.some(o => startsAt(o) > now && ["Pending","Check delivery"].includes(o.status))) return error("pending");
    if (offers.some(o => o.status === "Accepted" && o.day === shift.day &&
        o.end > shift.start && o.start < shift.end)) return error("overlap");
    if (!prior && offers.length >= 60) return error("too_many");
    // Reserve atomically before the only outbound call. In case of a timeout
    // the office sees Check delivery and a retry cannot duplicate the message.
    p.offers = [{...shift, created:now, status:"Check delivery"}, ...offers.filter(o=>o !== prior)];
    return {value:{destination:p.destination}, write:true};
  });
  if (!("destination" in reservation)) return reservation;
  if (!shift) return {error:"invalid"};
  const id = address(cfg, reservation.destination);
  let messageId: number | undefined;
  let delivered = now;
  try {
    const reply = await send("https://api.telegram.org/bot" + cfg.token + "/sendMessage", {
      method:"POST", redirect:"error", cache:"no-store", signal: AbortSignal.timeout(6000),
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({chat_id:id,text:invitation(shift)}),
    });
    const data = await reply.json();
    if (reply.ok && data?.ok === true && data.result?.chat?.id === id &&
        Number.isSafeInteger(data.result.message_id) && data.result.message_id > 0) {
      messageId = data.result.message_id;
      if (Number.isSafeInteger(data.result.date)) delivered = Math.max(now, data.result.date);
    } else if (data?.ok !== false || reply.status < 400 || reply.status >= 500) return {status:"Check delivery"};
  } catch { return {status:"Check delivery"}; }

  const finalize = () => store.run<Result>(({profile:p,session:s}) => {
    const row = p.offers?.find(o=>same(o,shift) && o.created === now);
    if (!row || row.status !== "Check delivery") return {value:{status:"Check delivery"}};
    row.status = messageId ? "Pending" : "Failed";
    if (messageId) {
      row.messageId = messageId;
      row.delivered = delivered;
      if (s.last && s.last.sent >= now) row.directReply = true;
    }
    return {value:{status:status(p,row,now)},write:true};
  });
  // Retry only the reserved database update on contention, never the send.
  try { return await finalize(); } catch (error) {
    if (error instanceof Error && error.message === "state_changed") return finalize();
    throw error;
  }
}
