const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.TS_NODE_TRANSPILE_ONLY = "true";
process.env.MONGO_URI = "mongodb://127.0.0.1:27017/unused_reminder_test";
process.env.API_TOKEN = "test";
process.env.BOT_TOKEN = "test-token";
process.env.UI_REGISTER_URL = "https://example.test";
process.env.DOTENV_CONFIG_QUIET = "true";
require("ts-node/register");

const emails = [];
const calls = [];
const filename = require.resolve("../src/providers/mail/brevo-mail.client.ts");
require.cache[filename] = {
  id: filename,
  filename,
  loaded: true,
  exports: {
    isBrevoConfigured: () => true,
    brevoMailClient: { sendTransactionalEmail: async (message) => emails.push(message) },
  },
};
const axios = require("axios");
axios.post = async (url, body) => { calls.push({ url, body }); return { data: {} }; };
const { runTwoHourReminderJob } = require("../src/services/two-hour-reminder.scheduler");

test("оба канала сообщают о двух часах и прекращении доступа", async () => {
  const now = Date.parse("2030-01-01T10:00:00Z");
  const user = {
    _id: "test",
    phone: "79990000001",
    email: "person@example.test",
    chatId: 123,
    isActive: true,
    expiredDate: new Date(now + 7200000).toISOString(),
  };
  await runTwoHourReminderJob({
    findAll: async () => [user],
    findCurrent: async () => user,
    claim: async () => true,
    emailAvailable: true,
    telegramAvailable: true,
    now: () => now,
  });
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /2 часов/);
  assert.match(emails[0].text, /доступ прекратится/);
  assert.match(emails[0].text, /https:\/\/example\.test\/payment/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.chat_id, 123);
  assert.match(calls[0].body.text, /2 часов/);
  assert.match(calls[0].body.text, /доступ прекратится/);
  assert.equal(calls[0].body.reply_markup.inline_keyboard[0][0].callback_data, "pay");
});
