# vpn-ff-server

Express + TypeScript + MongoDB API for `user`.

## Setup

1. Copy env file:
   - `cp .env.example .env`
2. Update `MONGO_URI` in `.env` if needed.
3. Install dependencies:
   - `npm install`

## Run

- Dev mode: `npm run dev`
- Build: `npm run build`
- Start from build: `npm start`

## Напоминание за два часа

Чтобы включить новое напоминание по email и в Telegram, задайте
`PAYMENT_REMINDER_TWO_HOUR_ENABLED=true` в окружении API и перезапустите его.
По умолчанию оно отключено, чтобы локальный запуск не отправлял реальные
сообщения. Email использует существующие настройки Brevo и `UI_REGISTER_URL`;
Telegram — `BOT_TOKEN` и привязанный `chatId`. Для каждого канала требуется
его конфигурация. Существующие ежедневные напоминания настраиваются отдельно.

Планировщик проверяет точный `expiredDate` раз в минуту. Перед каждым каналом
он повторно загружает пользователя и пропускает изменившийся срок. MongoDB
хранит отдельные маркеры для каждого срока и канала, защищая от дублей при
перезапуске и параллельной работе экземпляров. Во избежание дублей маркер
остаётся и при неоднозначной ошибке отправки: автоматической повторной попытки
для этого канала и срока нет. Маркеры автоматически истекают через семь дней
после окончания подписки.

## Tests

Run `npm test` with Node.js 20+ and MongoDB listening on `127.0.0.1:27017`.
The integration tests create a uniquely named temporary database and remove
that database after the run. They start a local fake Remnawave HTTP server and
stub email and Telegram notifications; no real panel or messages are used.
The tests verify MongoDB documents and panel API requests, not the behavior of
a deployed Remnawave instance. If a test process is forcibly terminated, its
database named `vpn_test_<random-id>` may need manual cleanup after inspection.

### Local pre-commit hook

Enable the project's hook once per clone:

```bash
git config --local core.hooksPath .githooks
```

The hook runs `npm test` before each local commit and blocks the commit if tests
fail or local MongoDB is unavailable. It tests the working tree, including
unstaged changes. Git hooks are local configuration and do not replace CI.

## API

Base URL: `http://localhost:3000`

All `/api/*` endpoints require header: `x-api-token: <API_TOKEN>`.

- `POST /api/users` - add user
- `GET /api/users` - get all users
- `GET /api/users/chat/:chatId` - get user by chatId
- `GET /api/users/phone/:phone` - get user by phone
- `PATCH /api/users/:phone` - update user by phone

- `POST /api/payments` - add payment
- `POST /api/payments/check-payment` - check payment receipt by `amount`, `fileBase64`, optional `mimeType`
- `GET /api/payments` - get all payments
- `PATCH /api/payments/:id` - update payment by id
