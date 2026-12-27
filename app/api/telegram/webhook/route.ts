import { configuration, matches, privateMessage, tag } from "../pairing.ts";

const headers = { "Cache-Control": "no-store" };
const MAX_BYTES = 32 * 1024;
const TEST_WINDOW = 24 * 60 * 60;
// Limit duplicates in a warm worker. No persistent writes in this pilot.
let lastAcknowledged = -1;

function empty(status = 200) {
  return new Response(null, { status, headers });
}

// Ignore unrelated traffic. This pilot has no access to roster or sales logic.
export async function POST(request: Request) {
  const config = configuration(process.env);
  if (!config) return empty(404);
  const secret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (secret.length !== 87 || secret[43] !== "_" ||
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
  if (!m || !matches(secret.slice(44), tag(config, "sender", m.id))) return empty();
  const now = Math.floor(Date.now() / 1000);
  if (now < config.issued || now - config.issued > TEST_WINDOW ||
      m.date < config.issued || m.date < now - 300 || m.date > now + 30 ||
      m.text.trim() !== "ESS Alpha Test 1") return empty();
  const updateId = (update as { update_id: number }).update_id;
  if (updateId <= lastAcknowledged) return empty();
  lastAcknowledged = updateId;

  // Telegram executes this method as part of the successful callback. Do not
  // issue a second outbound request or claim delivery based on the HTTP status.
  console.info("[telegram-alpha] private test acknowledgement returned");
  return Response.json({
    method: "sendMessage",
    chat_id: m.id,
    text: "Hello CW! Your message has been received. ESS Alpha Telegram is operational.",
  }, { headers });
}
