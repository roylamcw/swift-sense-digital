import { configuration, matches, privateMessage, tag } from "../pairing.ts";
import { crewReply } from "../replies.ts";
import { crewStore } from "../crew-store.ts";
import { sealAddress } from "../office.ts";
import { converse } from "../conversation.ts";

const headers = { "Cache-Control": "no-store" };
const MAX_BYTES = 32 * 1024;
// Best-effort retry suppression in a warm worker. Telegram can restart the
// sequence after an idle week. Keep no message, sender or roster data.
const recent = new Map<number, number>();

function repeated(updateId: number, now: number) {
  for (const [id, expires] of recent) {
    if (expires >= now) break;
    recent.delete(id);
  }
  if (recent.has(updateId)) return true;
  if (recent.size >= 1024) recent.delete(recent.keys().next().value!);
  recent.set(updateId, now + 330);
  return false;
}

function empty(status = 200) {
  return new Response(null, { status, headers });
}

// Only the paired private chat can save hours or answer office invitations.
export async function POST(request: Request) {
  const config = configuration(process.env);
  if (!config) return empty(404);
  const secret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!/^[A-Za-z0-9_-]{43}_[A-Za-z0-9_-]{43}$/.test(secret) ||
      !matches(secret.slice(0, 43), tag(config, "webhook"))) return empty(403);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json" ||
      Number(request.headers.get("content-length")) > MAX_BYTES || !request.body) return empty();

  let update: unknown;
  try {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) {
        await reader.cancel();
        return empty();
      }
      chunks.push(value);
    }
    update = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return empty();
  }

  const m = privateMessage(update);
  if (!m || !m.text.trim()) return empty();
  const now = Math.floor(Date.now() / 1000);
  // The invitation expires separately. Keep checking the age of each update.
  if (now < config.issued || m.date < config.issued ||
      m.date < now - 300 || m.date > now + 30) return empty();
  const updateId = (update as { update_id: number }).update_id;
  if (updateId < 0 || repeated(updateId, now)) return empty();
  const paired = matches(secret.slice(44), tag(config, "sender", m.id));
  let text: string | null = "This is a private pilot. Please ask your coordinator for an invitation. No updates have been saved.";
  if (paired) {
    try {
      text = await converse(crewStore(config,process.env),{
        text:m.text, sent:m.date, now, update:updateId, replyTo:m.replyTo,
        destination:sealAddress(config,m.id),
      });
      if (!text) return empty();
    } catch {
      // A timeout can occur after the server committed a write. Never claim a
      // successful save or retry a stale confirmation on an ambiguous result.
      console.warn("[telegram-alpha] memory unavailable or state changed");
      const info = crewReply(m.text,m.date);
      const priority = /^I’m sorry|^Please call|^QRF is/.test(info) ? info + "\n" : "";
      text = /^\/link(?:@ssdcrewbot)?$/i.test(m.text.trim())
        ? "I couldn’t verify a new connection code. Leave the sheet unchanged and try /link again later."
        : priority + "I couldn’t verify the latest state. Check /mine and /draft before retrying. For urgent changes, call Operations.";
    }
  }

  // Telegram executes this method as part of the successful callback. Do not
  // issue a second outbound request or claim delivery based on the HTTP status.
  if (paired) console.info("[telegram-alpha] private reply returned");
  return Response.json({ method: "sendMessage", chat_id: m.id, text }, { headers });
}
