const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.TS_NODE_TRANSPILE_ONLY = "true";
process.env.MONGO_URI = "mongodb://127.0.0.1:27017/unused_reminder_test";
process.env.API_TOKEN = "test";
process.env.BOT_TOKEN = "test";
process.env.DOTENV_CONFIG_QUIET = "true";
require("ts-node/register");

const stub = (path, exports) => {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};
stub("../src/providers/mail/brevo-mail.client.ts", {
  isBrevoConfigured: () => false,
  brevoMailClient: { sendTransactionalEmail: async () => { throw new Error("unexpected"); } },
});
stub("../src/providers/telegram/telegram-notify.client.ts", {
  sendTwoHourPaymentReminder: async () => { throw new Error("unexpected"); },
});

const { runTwoHourReminderJob, isWithinTwoHours } = require("../src/services/two-hour-reminder.scheduler");
const now = Date.parse("2030-01-01T10:00:00Z");
const user = (offsetMs = 7200000) => ({
  _id: "test-user",
  phone: "79990000001",
  email: "person@example.test",
  chatId: 123,
  isActive: true,
  expiredDate: new Date(now + offsetMs).toISOString(),
});

const harness = (candidate = user()) => {
  const sent = [];
  const claims = new Set();
  let current = { ...candidate };
  const deps = {
    findAll: async () => [candidate],
    findCurrent: async () => ({ ...current }),
    claim: async (key) => {
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    sendEmail: async (email) => sent.push(["email", email]),
    sendTelegram: async (id) => sent.push(["telegram", id]),
    emailAvailable: true,
    telegramAvailable: true,
    now: () => now,
  };
  return { deps, sent, claims, setCurrent: (next) => { current = next; } };
};

test("окно начинается ровно за два часа и заканчивается в момент истечения", () => {
  assert.equal(isWithinTwoHours(user(7200001).expiredDate, now), false);
  assert.equal(isWithinTwoHours(user(7200000).expiredDate, now), true);
  assert.equal(isWithinTwoHours(user(1).expiredDate, now), true);
  assert.equal(isWithinTwoHours(user(0).expiredDate, now), false);
  assert.equal(isWithinTwoHours("invalid", now), false);
});

test("две параллельные проверки отправляют по одному уведомлению каждого вида", async () => {
  const h = harness();
  await Promise.all([runTwoHourReminderJob(h.deps), runTwoHourReminderJob(h.deps)]);
  await runTwoHourReminderJob(h.deps);
  assert.deepEqual(h.sent.sort(), [["email", "person@example.test"], ["telegram", 123]]);
  assert.equal(h.claims.size, 2);
});

test("продление после выборки отменяет оба уведомления", async () => {
  const h = harness();
  h.setCurrent(user(7200000 + 30 * 24 * 3600000));
  await runTwoHourReminderJob(h.deps);
  assert.deepEqual(h.sent, []);
  assert.equal(h.claims.size, 0);
});

test("продление после резервирования предотвращает отправку", async () => {
  const h = harness();
  const original = h.deps.claim;
  h.deps.claim = async (...args) => {
    const claimed = await original(...args);
    h.setCurrent(user(7200000 + 30 * 24 * 3600000));
    return claimed;
  };
  await runTwoHourReminderJob(h.deps);
  assert.deepEqual(h.sent, []);
});

test("новое окончание подписки получает собственное напоминание", async () => {
  const h = harness();
  await runTwoHourReminderJob(h.deps);
  const next = user(3600000);
  h.setCurrent(next);
  await runTwoHourReminderJob({ ...h.deps, findAll: async () => [next] });
  assert.equal(h.sent.length, 4);
});

test("нет привязки Telegram или адреса — не отправлять в этот канал", async () => {
  const h = harness({ ...user(), email: "", chatId: undefined });
  await runTwoHourReminderJob(h.deps);
  assert.equal(h.sent.length, 0);
  assert.equal(h.claims.size, 0);
});

test("неактивному пользователю напоминания не отправляются", async () => {
  const h = harness({ ...user(), isActive: false });
  await runTwoHourReminderJob(h.deps);
  assert.equal(h.sent.length, 0);
});

test("ошибка одного канала не блокирует второй и не повторяется", async () => {
  const h = harness();
  let attempts = 0;
  h.deps.sendEmail = async () => {
    attempts += 1;
    throw new Error("ambiguous delivery");
  };
  await runTwoHourReminderJob(h.deps);
  await runTwoHourReminderJob(h.deps);
  assert.equal(attempts, 1);
  assert.deepEqual(h.sent, [["telegram", 123]]);
});
