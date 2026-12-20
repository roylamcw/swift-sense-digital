import assert from "node:assert/strict";
import test from "node:test";

import {
  extractIncomingTextMessages,
  readReplyConfiguration,
  replyBlockReason,
  sendWhatsAppTextReply,
  TEST_AUTO_REPLY,
  VolatileMessageDedupe,
} from "./message-handler.ts";
import {
  DEFAULT_WHATSAPP_AI_MODEL,
  generateWhatsAppAIReply,
  normalizeWhatsAppReplyText,
  readWhatsAppAIConfiguration,
} from "./ai-reply.ts";

const sampleMessage = {
  messageId: "wamid.TEST_MESSAGE",
  senderWhatsAppId: "16505551234",
  sourcePhoneNumberId: "123456789",
  text: "Hello SSD",
};

const sampleConfiguration = {
  accessToken: "secret-test-token",
  graphApiVersion: "v26.0",
  phoneNumberId: "123456789",
  allowedSenderId: sampleMessage.senderWhatsAppId,
};

test("extracts a valid incoming text message without contact data", () => {
  const result = extractIncomingTextMessages({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "123456789" },
              contacts: [{ profile: { name: "Private name" } }],
              messages: [
                {
                  from: "16505551234",
                  id: "wamid.TEST_MESSAGE",
                  type: "text",
                  text: { body: "  Hello SSD  " },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  assert.deepEqual(result, {
    textMessages: [sampleMessage],
    ignoredMessageCount: 0,
  });
});

test("ignores statuses, media, and malformed text messages", () => {
  const result = extractIncomingTextMessages({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "123456789" },
              statuses: [{ id: "status-id" }],
              messages: [
                { id: "wamid.IMAGE", from: "16505551234", type: "image" },
                {
                  id: "wamid.MISSING_BODY",
                  from: "16505551234",
                  type: "text",
                  text: {},
                },
              ],
            },
          },
        ],
      },
    ],
  });

  assert.equal(result.textMessages.length, 0);
  assert.equal(result.ignoredMessageCount, 2);
});

test("reads reply credentials only when explicitly enabled", () => {
  assert.deepEqual(readReplyConfiguration({}), {
    ok: false,
    reason: "disabled",
  });

  assert.deepEqual(
    readReplyConfiguration({ WHATSAPP_AUTO_REPLY_ENABLED: "true" }),
    { ok: false, reason: "missing_credentials" }
  );

  assert.deepEqual(
    readReplyConfiguration({
      WHATSAPP_AUTO_REPLY_ENABLED: "true",
      WHATSAPP_ACCESS_TOKEN: "secret-test-token",
      WHATSAPP_PHONE_NUMBER_ID: "123456789",
      WHATSAPP_AUTO_REPLY_SENDER_ID: sampleMessage.senderWhatsAppId,
    }),
    { ok: true, config: sampleConfiguration }
  );
});

test("disables all replies without exactly one numeric pilot sender", () => {
  const invalidIds = [
    undefined,
    "",
    "*",
    "1234",
    "+16505551234",
    "16505551234,16505551111",
    "16505551234\n",
  ];
  for (const id of invalidIds) {
    assert.deepEqual(
      readReplyConfiguration({
        WHATSAPP_AUTO_REPLY_ENABLED: "true",
        WHATSAPP_PHONE_NUMBER_ID: sampleConfiguration.phoneNumberId,
        WHATSAPP_ACCESS_TOKEN: sampleConfiguration.accessToken,
        WHATSAPP_AUTO_REPLY_SENDER_ID: id,
      }),
      { ok: false, reason: "invalid_sender_id" }
    );
  }
});

test("allows only the matching sender and business number in a mixed batch", () => {
  const messages = [
    { ...sampleMessage, senderWhatsAppId: "16509991234" },
    { ...sampleMessage, sourcePhoneNumberId: "987654321" },
    sampleMessage,
  ];
  assert.deepEqual(
    messages.map((message) => replyBlockReason(message, sampleConfiguration)),
    ["sender_not_allowed", "phone_number_id_mismatch", undefined]
  );
});

test("blocks both fallback and custom replies before contacting Meta", async () => {
  let calls = 0;
  for (const replyText of [undefined, "Test reply"]) {
    for (const allowedSenderId of [undefined, "", "1234", "16509991234"]) {
      const result = await sendWhatsAppTextReply(
        sampleMessage,
        { ...sampleConfiguration, allowedSenderId },
        {
          replyText,
          fetchImpl: async () => {
            calls += 1;
            return Response.json({});
          },
        }
      );
      assert.deepEqual(result, { ok: false, reason: "sender_not_allowed" });
    }
  }
  assert.equal(calls, 0);
});

test("deduplicates within its TTL and releases failed work", () => {
  const dedupe = new VolatileMessageDedupe(100, 10);

  assert.equal(dedupe.reserve("message-a", 1_000), true);
  assert.equal(dedupe.reserve("message-a", 1_050), false);
  assert.equal(dedupe.reserve("message-a", 1_101), true);
  dedupe.release("message-a");
  assert.equal(dedupe.reserve("message-a", 1_102), true);
});

test("sends a contextual text reply through the configured phone number", async () => {
  let capturedUrl;
  let capturedInit;

  const result = await sendWhatsAppTextReply(
    sampleMessage,
    sampleConfiguration,
    {
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return Response.json({ messages: [{ id: "wamid.REPLY" }] });
      },
    }
  );

  assert.deepEqual(result, { ok: true });
  assert.equal(
    capturedUrl,
    "https://graph.facebook.com/v26.0/123456789/messages"
  );
  assert.equal(capturedInit.headers.Authorization, "Bearer secret-test-token");

  const body = JSON.parse(capturedInit.body);
  assert.deepEqual(body, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: "16505551234",
    type: "text",
    context: { message_id: "wamid.TEST_MESSAGE" },
    text: { preview_url: false, body: TEST_AUTO_REPLY },
  });
});

test("refuses to send through a different phone number ID", async () => {
  let called = false;
  const result = await sendWhatsAppTextReply(
    { ...sampleMessage, sourcePhoneNumberId: "987654321" },
    sampleConfiguration,
    {
      fetchImpl: async () => {
        called = true;
        return Response.json({});
      },
    }
  );

  assert.equal(called, false);
  assert.deepEqual(result, {
    ok: false,
    reason: "phone_number_id_mismatch",
  });
});

test("returns redacted Meta error diagnostics", async () => {
  const result = await sendWhatsAppTextReply(
    sampleMessage,
    sampleConfiguration,
    {
      fetchImpl: async () =>
        Response.json(
          {
            error: {
              message: "Sensitive upstream message is intentionally omitted",
              type: "OAuthException",
              code: 190,
              error_subcode: 463,
              fbtrace_id: "trace-id",
            },
          },
          { status: 401 }
        ),
    }
  );

  assert.deepEqual(result, {
    ok: false,
    reason: "meta_rejected",
    httpStatus: 401,
    metaErrorCode: 190,
    metaErrorSubcode: 463,
    metaErrorType: "OAuthException",
    metaTraceId: "trace-id",
  });
});

test("sends an explicitly supplied reply body", async () => {
  let capturedBody;

  const result = await sendWhatsAppTextReply(
    sampleMessage,
    sampleConfiguration,
    {
      replyText: "A guarded AI reply",
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return Response.json({ messages: [{ id: "wamid.REPLY" }] });
      },
    }
  );

  assert.deepEqual(result, { ok: true });
  assert.equal(capturedBody.text.body, "A guarded AI reply");
});

test("keeps the AI pilot disabled without an explicit flag and allowlist", () => {
  assert.deepEqual(readWhatsAppAIConfiguration({}), {
    ok: false,
    reason: "disabled",
  });

  assert.deepEqual(
    readWhatsAppAIConfiguration({ WHATSAPP_AI_REPLY_ENABLED: "true" }),
    { ok: false, reason: "missing_allowlist" }
  );

  assert.deepEqual(
    readWhatsAppAIConfiguration({
      WHATSAPP_AI_REPLY_ENABLED: "true",
      WHATSAPP_AI_ALLOWED_SENDER_IDS: "not-a-number",
    }),
    { ok: false, reason: "invalid_configuration" }
  );
});

test("uses the current pilot model for a valid sender allowlist", () => {
  const result = readWhatsAppAIConfiguration({
    WHATSAPP_AI_REPLY_ENABLED: "true",
    WHATSAPP_AI_ALLOWED_SENDER_IDS: "16505551234, 6591234567",
  });

  assert.equal(result.ok, true);
  assert.equal(result.config.model, DEFAULT_WHATSAPP_AI_MODEL);
  assert.equal(result.config.allowedSenderIds.has("16505551234"), true);
});

test("does not call the model for a sender outside the allowlist", async () => {
  let called = false;

  const result = await generateWhatsAppAIReply(
    sampleMessage,
    {
      WHATSAPP_AI_REPLY_ENABLED: "true",
      WHATSAPP_AI_ALLOWED_SENDER_IDS: "6591234567",
    },
    async () => {
      called = true;
      return { text: "Should not be generated" };
    }
  );

  assert.equal(called, false);
  assert.deepEqual(result, { ok: false, reason: "sender_not_allowed" });
});

test("generates and normalizes a reply for an allowlisted sender", async () => {
  let capturedOptions;

  const result = await generateWhatsAppAIReply(
    sampleMessage,
    {
      WHATSAPP_AI_REPLY_ENABLED: "true",
      WHATSAPP_AI_ALLOWED_SENDER_IDS: sampleMessage.senderWhatsAppId,
      WHATSAPP_AI_MODEL: "openai/gpt-5.4-mini",
    },
    async (options) => {
      capturedOptions = options;
      return { text: "  A concise SSD answer.\n\n\nWhat would you like to improve?  " };
    }
  );

  assert.deepEqual(result, {
    ok: true,
    text: "A concise SSD answer.\n\nWhat would you like to improve?",
  });
  assert.equal(capturedOptions.model, "openai/gpt-5.4-mini");
  assert.match(capturedOptions.prompt, /Hello SSD/);
  assert.equal(capturedOptions.maxOutputTokens, 220);
  assert.match(capturedOptions.instructions, /Lead Response System: starts from S\$5,000/);
  assert.match(capturedOptions.instructions, /WhatsApp AI Assistant: starts from S\$3,000; WAITLIST ONLY/);
  assert.match(capturedOptions.instructions, /SwiftChief — AI Chief of Staff: starts from S\$19 per user\/month; WAITLIST ONLY/);
  assert.match(capturedOptions.instructions, /Never claim a waitlist registration/);
});

test("falls back safely when AI generation fails or returns no text", async () => {
  const environment = {
    WHATSAPP_AI_REPLY_ENABLED: "true",
    WHATSAPP_AI_ALLOWED_SENDER_IDS: sampleMessage.senderWhatsAppId,
  };

  assert.deepEqual(
    await generateWhatsAppAIReply(
      sampleMessage,
      environment,
      async () => {
        throw new Error("sensitive upstream failure");
      }
    ),
    { ok: false, reason: "request_failed" }
  );

  assert.deepEqual(
    await generateWhatsAppAIReply(
      sampleMessage,
      environment,
      async () => ({ text: " \n " })
    ),
    { ok: false, reason: "empty_response" }
  );
});

test("caps oversized model output for a WhatsApp reply", () => {
  const normalized = normalizeWhatsAppReplyText("word ".repeat(400));

  assert.equal(normalized.endsWith("…"), true);
  assert.equal(normalized.length <= 1_200, true);
});
