const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.TS_NODE_TRANSPILE_ONLY = "true";
require("ts-node/register");

const stub = (path, exports) => {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};
const schedules = [];
stub("node-cron", {
  validate: () => true,
  schedule: (expression, callback, options) => schedules.push({ expression, callback, options }),
});
stub("../src/config/env.ts", {
  env: { paymentReminderEmailEnabled: false },
});
stub("../src/providers/mail/brevo-mail.client.ts", {
  isBrevoConfigured: () => false,
  brevoMailClient: {},
});
stub("../src/models/two-hour-reminder.model.ts", {
  TwoHourReminderModel: { init: async () => {} },
});
let runs = 0;
stub("../src/services/two-hour-reminder.service.ts", {
  runTwoHourReminderJob: async () => { runs += 1; },
});
stub("../src/repositories/user.repository.ts", { userRepository: {} });

const { startPaymentReminderScheduler } = require("../src/services/payment-reminder-email.scheduler");

test("двухчасовая проверка запускается даже при отключённой ежедневной email-рассылке", async () => {
  startPaymentReminderScheduler();
  await new Promise(setImmediate);
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0].expression, "* * * * *");
  schedules[0].callback();
  await new Promise(setImmediate);
  assert.equal(runs, 1);
});
