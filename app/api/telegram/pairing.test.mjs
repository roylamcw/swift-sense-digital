import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { pairTelegram } from "./pairing.ts";
import { mockKV } from "./mock-kv.mjs";
import { POST } from "./webhook/route.ts";

const now = Math.floor(Date.now() / 1000);
const invite = randomBytes(24).toString("base64url");
const env = {
  VERCEL_ENV: "production",
  CREW_KV_REST_API_URL: "https://kv.invalid",
  CREW_KV_REST_API_TOKEN: "unit-test-only",
  TELEGRAM_BOT_TOKEN: "123456:" + randomBytes(32).toString("base64url"),
  TELEGRAM_PAIR_REQUEST: [now - 60, createHash("sha256").update(invite).digest("hex")].join(":"),
};
function msg(id = 321, text = "ESS Alpha Test 1", fields = {}) {
  return { update_id: 55, message: {
    message_id: 15, date: now, chat: { type: "private", id }, from: { id, is_bot: false },
    text, ...fields,
  }};
}
const start = "/start " + invite;

async function simulate(options = {}) {
  const methods = [];
  let registration;
  const send = async (url, init) => {
    assert.equal(new URL(url).origin, "https://api.telegram.org");
    assert.equal(init.redirect, "error");
    const key = url.split("/").pop();
    methods.push(key);
    let result;
    switch (key) {
      case "getMe": result = { is_bot: true, username: options.bot ?? "SSDCrewBot" }; break;
      case "getWebhookInfo": result = { ...options.info, url: registration?.url ?? options.existing ?? "" }; break;
      case "getUpdates":
        assert.equal(JSON.parse(init.body).offset, undefined);
        result = options.updates ?? [msg(321, start)]; break;
      case "setWebhook": registration = JSON.parse(init.body); result = true; break;
      default: assert.fail("Unexpected method");
    }
    return Response.json({ ok: true, result });
  };
  const state = await pairTelegram(options.env ?? env, send, options.at ?? now, {
    checkDelivery: options.checkDelivery,
  });
  return { state, registration, methods };
}

function post(value, secret = "") {
  return POST(new Request("https://example.org/api/telegram/webhook", {
    method: "POST", body: typeof value === "string" ? value : JSON.stringify(value),
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
  }));
}

test("pairing is dormant outside an explicitly requested production window", async () => {
  for (const settings of [{}, { ...env, VERCEL_ENV: "preview" },
    { ...env, TELEGRAM_PAIR_REQUEST: "" }, { ...env, TELEGRAM_BOT_TOKEN: "" }]) {
    assert.deepEqual((await simulate({ env: settings })).methods, []);
  }
  assert.equal(await pairTelegram(env, () => assert.fail(), now + 1900), "inactive");
  assert.equal(await pairTelegram(env, () => assert.fail(), now - 90), "inactive");
});

const webhook = "https://www.swiftsensedigital.com/api/telegram/webhook";
const issued = now - 60;
const inspect = { checkDelivery: true, at: issued + 3600, existing: webhook };

test("postbuild status reads cannot register, poll or send after 30 minutes", async () => {
  for (const existing of ["", "https://example.org/" + invite, 42, webhook]) {
    for (const at of [issued + 1801, issued + 86400]) {
      const result = await simulate({ ...inspect, existing, at, info: { pending_update_count: 0 } });
      assert.deepEqual(result.methods, ["getMe", "getWebhookInfo"]);
      assert.equal(result.registration, undefined);
      assert.equal(result.state, existing === webhook
        ? "delivery pending=0 last_error_time=none error=none" : "delivery webhook_unverified");
    }
  }
  const wrong = await simulate({ ...inspect, bot: "OtherBot" });
  assert.deepEqual(wrong.methods, ["getMe"]);
  assert.equal(wrong.state, "wrong_bot");
});

test("delivery reads respect production, test expiry and the original registration window", async () => {
  for (const override of [{ at: issued - 1 }, { at: issued + 86401 },
    { env: { ...env, VERCEL_ENV: "preview" } }, { env: {} },
    { env: { ...env, TELEGRAM_PAIR_REQUEST: "invalid" } }]) {
    assert.deepEqual((await simulate({ ...inspect, ...override })).methods, []);
  }
  const pairing = await simulate({ checkDelivery: true, at: issued + 1800 });
  assert.equal(pairing.state, "registered");
  assert.equal(pairing.registration.drop_pending_updates, false);
});

test("delivery summaries expose only validated counts, times and fixed error labels", async () => {
  for (const [message, category] of [
    ["Wrong response from the webhook: 429 Too Many Requests " + invite, "http_429"],
    ["Wrong response from the webhook: 403 Forbidden", "http_403"],
    ["Wrong response from the webhook: 307 Temporary Redirect", "http_307"],
    ["Wrong response from the webhook: 429123", "other"],
    ["Connection timed out", "timeout"], ["SSL certificate " + invite, "tls"],
    ["Failed to resolve host", "dns"], ["Connection refused", "connection"],
    ["Unexpected failure " + invite, "other"],
  ]) {
    const { state } = await simulate({ ...inspect, info: {
      pending_update_count: 2, last_error_date: now, last_error_message: message,
      ip_address: invite, extra: env.TELEGRAM_BOT_TOKEN,
    } });
    assert.equal(state, "delivery pending=2 last_error_time=" + new Date(now * 1000).toISOString()
      + " error=" + category);
  }
  for (const invalid of [-1, "0", 12.5, 99999999999, invite, { raw: invite }]) {
    const { state } = await simulate({ ...inspect, info: {
      pending_update_count: invalid, last_error_date: invalid, last_error_message: invalid,
    } });
    assert.equal(state, "delivery pending=unknown last_error_time=unknown error=other");
  }
});

test("wrong bot, established webhooks and ambiguous invitations are left alone", async () => {
  for (const options of [
    { bot: "AnotherBot" }, { existing: "https://example.org/other" },
    { existing: "https://www.swiftsensedigital.com/api/telegram/webhook" },
    { updates: [msg(321, start), msg(322, start)] }, { updates: [msg(321, "/start invalid")] },
    { updates: [msg(321, start, { date: now - 2000 })] }, { updates: [msg(321, start, { forward_origin: {} })] },
    { updates: [msg(321, start, { chat: { type: "group", id: 321 } })] },
    { updates: Array(100).fill(msg(321, start)) },
  ]) {
    assert.equal((await simulate(options)).registration, undefined);
  }
  assert.equal(await pairTelegram(env, async () => { throw Error("transport failure"); }, now),
    "telegram_request_failed getMe transport");
});

test("accept spacing around an exact invite only for this bot", async () => {
  for (const text of ["  " + start + "\n", "/start  " + invite, "/start@SSDCrewBot\t" + invite,
    "/start@ssdcrewbot\u00a0" + invite]) {
    assert.equal((await simulate({ updates: [msg(321, text)] })).state, "registered");
  }
  const second = msg(322, "/start@SSDCrewBot  " + invite);
  assert.equal((await simulate({ updates: [msg(321, start), second] })).state, "ambiguous_pairing");
});

test("failure reasons expose no user data and never admit a partial match", async () => {
  const changed = (invite[0] === "a" ? "A" : "a") + invite.slice(1);
  for (const [updates, reason] of [
    [[], "empty_queue"], [[msg(321, start, { forward_origin: {} })], "no_private_text"],
    [[msg(321, start, { date: now - 120 })], "outside_window"],
    [[msg(321, "/start@OtherBot " + invite)], "no_start"],
    [[msg(321, "/start")], "missing_code"],
    [[msg(321, start + " extra")], "invalid_format"],
    [[msg(321, "/start " + invite.slice(0, 31))], "invalid_format"],
    [[msg(321, "/start " + changed), msg()], "code_mismatch"],
  ]) {
    const result = await simulate({ updates });
    assert.equal(result.state, "no_match " + reason);
    assert.equal(result.registration, undefined);
  }
});

test("only fixed stages and safe codes reach the pairing log", async () => {
  const steps = ["getMe", "getWebhookInfo", "getUpdates", "setWebhook", "verifyWebhook"];
  for (const [stop, stage] of steps.entries()) {
    let step = 0;
    const results = [{ is_bot: true, username: "SSDCrewBot" }, { url: "" }, [msg(321, start)], true];
    const state = await pairTelegram(env, async () => {
      if (step === stop) return Response.json({
        ok: false, error_code: 401, description: "private " + invite,
      }, { status: 401 });
      return Response.json({ ok: true, result: results[step++] });
    }, now);
    assert.equal(state, "telegram_request_failed " + stage + " rejected http=401 telegram=401");
    assert.equal(step, stop);
  }
  assert.equal(await pairTelegram(env, async () => new Response(invite, { status: 429 }), now),
    "telegram_request_failed getMe invalid_json http=429");
  assert.equal(await pairTelegram(env, async () => Response.json({ error_code: invite }), now),
    "telegram_request_failed getMe rejected http=200 telegram=none");
  for (const cause of ["ENOTFOUND", invite]) {
    const result = await pairTelegram(env, async () => {
      throw new Error(env.TELEGRAM_BOT_TOKEN, { cause: { code: cause } });
    }, now);
    assert.equal(result, "telegram_request_failed getMe transport" + (cause === invite ? "" : " ENOTFOUND"));
  }
});

test("only the paired private sender gets crew features, even after the original test day", async (t) => {
  const originals = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);
  const kv = mockKV();
  t.mock.method(globalThis, "fetch", kv.fetch);
  const { methods, state, registration } = await simulate();
  assert.equal(state, "registered");
  assert.deepEqual(methods, ["getMe", "getWebhookInfo", "getUpdates", "setWebhook", "getWebhookInfo"]);
  assert.equal(registration.url, "https://www.swiftsensedigital.com/api/telegram/webhook");
  assert.equal(registration.drop_pending_updates, false);
  assert.deepEqual(registration.allowed_updates, ["message"]);
  const secret = registration.secret_token;
  assert.match(secret, /^[A-Za-z0-9_-]{87}$/);
  assert.equal((await post(msg())).status, 403);
  assert.equal((await post(msg(), "Z".repeat(87))).status, 403);
  const response = await post(msg(), secret);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    method: "sendMessage", chat_id: 321,
    text: "Hello CW! Your message has been received. SSD Crew Alpha is operational.",
  });
  assert.equal(await (await post(msg(), secret)).text(), "");
  // Only the paired, private message above could access the workspace.
  const pairedCalls = kv.calls.length;
  assert.equal(pairedCalls, 2);
  for (const other of [msg(321, "   "),
    msg(321, undefined, { from: { id: 321, is_bot: true } }),
    msg(321, undefined, { chat: { type: "private", id: 777 } }),
    msg(321, undefined, { chat: { type: "group", id: 321 } }),
    msg(321, undefined, { forward_origin: {} }), msg(321, undefined, { date: now - 900 }),
    msg(322, "/start", { chat: { type: "group", id: 322 } }),
    msg(322, "/start", { via_bot: {} }), msg(322, "/start", { business_connection_id: "x" }),
    msg(321, undefined, { date: now + 600 }), { edited_message: msg().message },
    null, "{", "x".repeat(34000), { message: null, update_id: 100 }]) {
    const silent = await post(other?.message ? { ...other, update_id: 56 } : other, secret);
    assert.equal(silent.status, 200);
    assert.equal(await silent.text(), "");
  }
  const send = (update_id, id, text, date = now) =>
    post({ ...msg(id, text, { date }), update_id }, secret);
  const guest = await (await send(1000, 322, "/start")).json();
  assert.equal(guest.method, "sendMessage");
  assert.equal(guest.chat_id, 322);
  assert.match(guest.text, /invitation/);
  assert.doesNotMatch(guest.text, /CW|ESS|shift|roster|321/);
  assert.equal((await (await send(1001, 322, "Busy Tue after 6pm")).json()).text, guest.text);
  assert.equal(await (await send(1001, 322, "Busy Tue after 6pm")).text(), "");
  assert.equal(kv.calls.length, pairedCalls);
  assert.match((await (await send(56, 321, "hello")).json()).text, /Hi CW/);
  assert.equal(await (await post(msg(), secret)).text(), "");

  // The original secret stays registered. Advance the clock past the old
  // deadline without changing configuration or minting another invitation.
  const later = now + 30 * 86400;
  t.mock.method(Date, "now", () => later * 1000);
  assert.equal(await (await send(99, 321, "/status", later - 301)).text(), "");
  assert.equal(await (await send(100, 321, "/status", later + 31)).text(), "");
  const fresh = await (await send(2, 321, "/status", later)).json();
  assert.match(fresh.text, /online, CW/);
  assert.equal(fresh.chat_id, 321);
  assert.equal(await (await send(2, 321, "/status", later)).text(), "");
  assert.equal((await (await send(3, 322, start, later)).json()).text, guest.text);
  const preview = await (await send(4, 321, "Free tomorrow from 2pm to 6pm", later)).json();
  assert.match(preview.text, /14:00–18:00/);
  assert.match(preview.text, /Nothing has been saved/);
  assert.match((await (await send(5, 321, "Actually 3pm to 7pm", later)).json()).text, /15:00–19:00/);
  assert.match((await (await send(6, 321, "yes", later)).json()).text, /Saved for CW/);
  assert.match((await (await send(7, 321, "what did I save?", later)).json()).text, /15:00–19:00/);
  assert.match((await (await send(8, 321, "/link", later)).json()).text, /\n\n[\w-]{32}$/);
  delete process.env.CREW_KV_REST_API_TOKEN;
  const failure = (await (await send(9, 321, "/link", later)).json()).text;
  assert.match(failure, /couldn’t verify a new connection code/);
  assert.doesNotMatch(failure, /[\w-]{32}|unit-test-only/);
  process.env.CREW_KV_REST_API_TOKEN = env.CREW_KV_REST_API_TOKEN;
  process.env.VERCEL_ENV = "preview";
  assert.equal((await send(5, 321, "/status", later)).status, 404);
  process.env.VERCEL_ENV = "production";
  delete process.env.TELEGRAM_PAIR_REQUEST;
  assert.equal((await post(msg(), secret)).status, 404);
});
