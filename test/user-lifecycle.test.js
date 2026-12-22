// Integration tests use only a uniquely named local MongoDB database and a
// loopback HTTP panel. No production configuration or external service is used.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { randomUUID } = require("node:crypto");

process.env.TS_NODE_TRANSPILE_ONLY = "true";
require("ts-node/register");

const dbName = `vpn_test_${randomUUID().replace(/-/g, "")}`;
const panelUsers = new Map();
const panelRequests = [];
const referralNotifications = [];
let panelServer;
let apiServer;
let mongoose;
let UserModel;
let PaymentModel;
let apiUrl;

const listen = (server) => new Promise((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});
const close = (server) => new Promise((resolve, reject) => {
  if (!server?.listening) return resolve();
  server.close((error) => error ? reject(error) : resolve());
});
const stubModule = (path, exports) => {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};
const json = (res, status, data) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
};

before(async () => {
  panelServer = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    panelRequests.push({ method: req.method, url: req.url, body });

    if (req.method === "GET" && req.url === "/api/internal-squads") {
      return json(res, 200, { response: { internalSquads: [{ uuid: "test-squad" }] } });
    }
    if (req.method === "GET" && req.url.startsWith("/api/subscriptions/by-username/")) {
      const username = decodeURIComponent(req.url.split("/").pop());
      return json(res, 200, { response: { isFound: panelUsers.has(username) } });
    }
    if (req.method === "POST" && req.url === "/api/users") {
      if (body.username === "79990000003") {
        return json(res, 503, { message: "test panel unavailable" });
      }
      panelUsers.set(body.username, { ...body });
      return json(res, 201, { response: body });
    }
    if (req.method === "PATCH" && req.url === "/api/users") {
      if (!panelUsers.has(body.username)) return json(res, 404, { message: "not found" });
      panelUsers.set(body.username, { ...panelUsers.get(body.username), ...body });
      return json(res, 200, { response: panelUsers.get(body.username) });
    }
    return json(res, 404, { message: "not found" });
  });
  const panelPort = await listen(panelServer);

  Object.assign(process.env, {
    MONGO_URI: `mongodb://127.0.0.1:27017/${dbName}`,
    API_TOKEN: "test-api-token",
    SERVER_PREFIX: "REMNAWAVE",
    REMNAWAVE_API_URL: `http://127.0.0.1:${panelPort}`,
    REMNAWAVE_API_TOKEN: "test-panel-token",
    REMNAWAVE_NEW_USER_TAG: "TEST",
    PAYMENT_REMINDER_EMAIL_ENABLED: "false",
    DOTENV_CONFIG_QUIET: "true",
  });

  // Network notifications are explicitly stubbed so no real messages are sent.
  stubModule("../src/services/registration-welcome-email.service.ts", {
    fetchSubscriptionUrlWithRetry: async () => "https://example.test/subscription",
    sendRegistrationWelcomeEmailFireAndForget: () => {},
  });
  stubModule("../src/providers/telegram/telegram-notify.client.ts", {
    notifyReferralBonus: async (data) => referralNotifications.push(data),
    notifyAdminSitePayment: async () => {},
  });

  mongoose = require("mongoose");
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  ({ UserModel } = require("../src/models/user.model"));
  ({ PaymentModel } = require("../src/models/payment.model"));
  await UserModel.init();
  const { app } = require("../src/app");
  apiServer = http.createServer(app);
  apiUrl = `http://127.0.0.1:${await listen(apiServer)}`;
});

after(async () => {
  await close(apiServer);
  if (mongoose?.connection.readyState === 1) {
    // Drop only the database created uniquely by this test process.
    assert.equal(mongoose.connection.db.databaseName, dbName);
    await mongoose.connection.db.dropDatabase();
  }
  if (mongoose) await mongoose.disconnect();
  await close(panelServer);
});

const request = async (path, body) => {
  const response = await fetch(`${apiUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-token": "test-api-token" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};
const input = (phone, email, extra = {}) => ({
  phone,
  email,
  password: "example-password",
  name: "Test User",
  chatId: 12345,
  expiredDate: "2090-02-10T12:00:00.000Z",
  ...extra,
});
const expiry = (iso, amount, unit) => {
  const date = new Date(iso);
  date.setHours(23, 59, 59, 999);
  if (unit === "months") date.setMonth(date.getMonth() + amount);
  else date.setDate(date.getDate() + amount);
  return date.toISOString();
};

test("регистрация создаёт согласованные данные в MongoDB и панели", async () => {
  const data = input("79990000001", "user1@example.test");
  const result = await request("/api/users", data);
  assert.equal(result.status, 201);
  const stored = await UserModel.findOne({ phone: data.phone }).lean();
  const panel = panelUsers.get(data.phone);
  assert.ok(stored);
  assert.ok(panel);
  assert.equal(stored.email, data.email);
  assert.equal(stored.chatId, data.chatId);
  assert.equal(stored.expiredDate, data.expiredDate);
  assert.equal(panel.username, data.phone);
  assert.equal(panel.email, data.email);
  assert.equal(panel.telegramId, data.chatId);
  assert.equal(panel.expireAt, stored.expiredDate);
  assert.equal(panel.status, "ACTIVE");
  assert.equal(panel.tag, "TEST");
  assert.deepEqual(panel.activeInternalSquads, ["test-squad"]);
  assert.equal(result.body.subscriptionUrl, "https://example.test/subscription");
});

test("повторная регистрация не создаёт вторую запись в БД или панели", async () => {
  const beforePosts = panelRequests.filter((call) => call.method === "POST").length;
  const result = await request("/api/users", input("79990000001", "user1@example.test"));
  assert.equal(result.status, 409);
  assert.equal(await UserModel.countDocuments({ phone: "79990000001" }), 1);
  assert.equal(panelRequests.filter((call) => call.method === "POST").length, beforePosts);
});

test("ошибка панели не создаёт пользователя в MongoDB", async () => {
  const phone = "79990000003";
  const result = await request("/api/users", input(phone, "panel-error@example.test"));
  assert.equal(result.status, 500);
  assert.equal(await UserModel.countDocuments({ phone }), 0);
  assert.equal(panelUsers.has(phone), false);
});

test("MongoDB атомарно предотвращает повторный захват напоминания", async () => {
  const { TwoHourReminderModel } = require("../src/models/two-hour-reminder.model");
  await TwoHourReminderModel.init();
  const key = "test-user:2030:email";
  const results = await Promise.allSettled([
    TwoHourReminderModel.create({ _id: key, expiresAt: new Date("2090-01-01") }),
    TwoHourReminderModel.create({ _id: key, expiresAt: new Date("2090-01-01") }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected" && result.reason.code === 11000).length, 1);
});

test("продление обновляет срок в БД и панели", async () => {
  const phone = "79990000002";
  const data = input(phone, "user2@example.test");
  assert.equal((await request("/api/users", data)).status, 201);
  const result = await request(`/api/users/${phone}/extend`, { months: 3 });
  assert.equal(result.status, 200);
  const stored = await UserModel.findOne({ phone }).lean();
  assert.equal(stored.expiredDate, expiry(data.expiredDate, 3, "months"));
  assert.equal(stored.isActive, true);
  assert.equal(panelUsers.get(phone).expireAt, stored.expiredDate);
});

for (const [months, days, amount] of [[1, 2, 300], [3, 5, 750], [6, 9, 1300]]) {
  test(`оплата приглашённого на ${months} мес начисляет ${days} бонусных дней`, async () => {
    const referrer = input(`7999000010${months}`, `referrer${months}@example.test`);
    const friend = input(`7999000020${months}`, `friend${months}@example.test`, {
      chatId: 22345 + months,
      referralUserLogin: referrer.phone,
    });
    assert.equal((await request("/api/users", referrer)).status, 201);
    assert.equal((await request("/api/users", friend)).status, 201);
    const result = await request("/api/payments", {
      phone: friend.phone,
      period: months,
      amount,
      date: new Date().toISOString(),
    });
    assert.equal(result.status, 201);
    const storedFriend = await UserModel.findOne({ phone: friend.phone }).lean();
    const storedReferrer = await UserModel.findOne({ phone: referrer.phone }).lean();
    assert.equal(storedFriend.expiredDate, expiry(friend.expiredDate, months, "months"));
    assert.equal(panelUsers.get(friend.phone).expireAt, storedFriend.expiredDate);
    assert.equal(storedReferrer.expiredDate, expiry(referrer.expiredDate, days, "days"));
    assert.equal(panelUsers.get(referrer.phone).expireAt, storedReferrer.expiredDate);
    assert.equal(await PaymentModel.countDocuments({ phone: friend.phone, amount }), 1);
    assert.ok(referralNotifications.some((n) => n.friendPhone === friend.phone && n.days === days));
    const duplicate = await request("/api/payments", {
      phone: friend.phone,
      period: months,
      amount,
      date: new Date().toISOString(),
    });
    assert.notEqual(duplicate.status, 201);
    assert.equal((await UserModel.findOne({ phone: referrer.phone }).lean()).expiredDate, storedReferrer.expiredDate);
    assert.equal(panelUsers.get(referrer.phone).expireAt, storedReferrer.expiredDate);
  });
}
