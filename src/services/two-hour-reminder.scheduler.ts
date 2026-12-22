import { schedule } from "node-cron";
import { env } from "../config/env";
import { TwoHourReminderModel } from "../models/two-hour-reminder.model";
import { userRepository } from "../repositories/user.repository";
import { brevoMailClient, isBrevoConfigured } from "../providers/mail/brevo-mail.client";
import { sendTwoHourPaymentReminder } from "../providers/telegram/telegram-notify.client";
import { logger } from "../utils/logger";

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type ReminderUser = {
  _id: unknown;
  phone: string;
  email?: string | null;
  chatId?: number | null;
  isActive: boolean;
  expiredDate: string;
};
type Channel = "email" | "telegram";
type Dependencies = {
  findAll: () => Promise<ReminderUser[]>;
  findCurrent: (phone: string) => Promise<ReminderUser | null>;
  claim: (key: string, expiresAt: Date) => Promise<boolean>;
  sendEmail: (to: string, phone: string) => Promise<void>;
  sendTelegram: (chatId: number) => Promise<void>;
  emailAvailable: boolean;
  telegramAvailable: boolean;
  now: () => number;
};

export function isWithinTwoHours(expiredDate: string | undefined, now: number): boolean {
  if (!expiredDate) return false;
  const remaining = Date.parse(expiredDate) - now;
  return Number.isFinite(remaining) && remaining > 0 && remaining <= TWO_HOURS_MS;
}

function paymentUrl(phone: string): string | null {
  if (!env.uiBaseUrl) return null;
  try {
    const url = new URL(`${env.uiBaseUrl}/payment`);
    url.searchParams.set("phone", phone.replace(/\D/g, ""));
    return url.toString();
  } catch {
    return null;
  }
}

const escapeHtml = (value: string): string => value
  .replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

async function sendEmail(to: string, phone: string): Promise<void> {
  const link = paymentUrl(phone);
  const text =
    "Здравствуйте!\n\n" +
    "До окончания оплаченного периода VPN осталось не более 2 часов. " +
    "После окончания подписки доступ прекратится.\n\n" +
    "Если вы хотите продолжить пользоваться сервисом, внесите оплату.\n\n" +
    `Подписка оформлена на номер телефона: ${phone}\n` +
    (link ? `\nСсылка на страницу оплаты: ${link}\n` : "") +
    "\nС уважением,\nкоманда VPN FF";
  const html =
    "<p>Здравствуйте!</p>" +
    "<p>До окончания оплаченного периода VPN осталось не более 2 часов. " +
    "После окончания подписки доступ прекратится.</p>" +
    "<p>Если вы хотите продолжить пользоваться сервисом, внесите оплату.</p>" +
    `<p>Подписка оформлена на номер телефона: ${escapeHtml(phone)}</p>` +
    (link ? `<p><a href="${escapeHtml(link)}">Перейти к оплате</a></p>` : "") +
    "<p>С уважением,<br/>команда VPN FF</p>";
  await brevoMailClient.sendTransactionalEmail({
    to,
    subject: "Напоминание: до окончания подписки VPN FF осталось менее 2 часов",
    text,
    html,
  });
}

const defaults: Dependencies = {
  findAll: () => userRepository.findAll(),
  findCurrent: (phone) => userRepository.findByPhone(phone),
  claim: async (key, expiresAt) => {
    try {
      await TwoHourReminderModel.create({ _id: key, expiresAt });
      return true;
    } catch (error) {
      if ((error as { code?: number })?.code === 11000) return false;
      throw error;
    }
  },
  sendEmail,
  sendTelegram: sendTwoHourPaymentReminder,
  emailAvailable: isBrevoConfigured(),
  telegramAvailable: Boolean(env.telegramBotToken),
  now: () => Date.now(),
};

export async function runTwoHourReminderJob(
  overrides: Partial<Dependencies> = {},
): Promise<void> {
  const deps = { ...defaults, ...overrides };
  const users = await deps.findAll();
  for (const candidate of users) {
    if (!candidate.isActive || !isWithinTwoHours(candidate.expiredDate, deps.now())) continue;
    for (const channel of ["email", "telegram"] as Channel[]) {
      if (channel === "email" && !deps.emailAvailable) continue;
      if (channel === "telegram" && !deps.telegramAvailable) continue;
      try {
        const current = await deps.findCurrent(candidate.phone);
        if (
          !current || !current.isActive ||
          String(current._id) !== String(candidate._id) ||
          current.expiredDate !== candidate.expiredDate ||
          !isWithinTwoHours(current.expiredDate, deps.now())
        ) continue;
        const email = current.email?.trim();
        if (channel === "email" && (!email || !email.includes("@"))) continue;
        if (channel === "telegram" && !current.chatId) continue;

        const expiryMs = Date.parse(current.expiredDate);
        const key = `${String(current._id)}:${expiryMs}:${channel}`;
        if (!await deps.claim(key, new Date(expiryMs + RETENTION_MS))) continue;

        // Re-read after the atomic claim; a completed renewal changes expiredDate.
        const latest = await deps.findCurrent(candidate.phone);
        if (
          !latest || !latest.isActive ||
          String(latest._id) !== String(current._id) ||
          latest.expiredDate !== current.expiredDate ||
          !isWithinTwoHours(latest.expiredDate, deps.now())
        ) continue;
        if (channel === "email" && latest.email?.trim() === email && email) {
          await deps.sendEmail(email, latest.phone);
        } else if (channel === "telegram" && latest.chatId === current.chatId && latest.chatId) {
          await deps.sendTelegram(latest.chatId);
        }
      } catch {
        // The claim is retained on ambiguous delivery errors: avoid duplicate notices.
        logger.warn("Не удалось отправить двухчасовое напоминание", { channel });
      }
    }
  }
}

export function startTwoHourReminderScheduler(): void {
  if (!env.twoHourReminderEnabled) {
    logger.info("Двухчасовые напоминания выключены");
    return;
  }
  void TwoHourReminderModel.init().then(() => {
    schedule("* * * * *", () => {
      void runTwoHourReminderJob().catch((error) =>
        logger.error("Ошибка планировщика двухчасовых напоминаний", error),
      );
    }, { name: "two-hour-payment-reminder" });
    logger.info("Планировщик двухчасовых напоминаний запущен");
  }).catch((error) => logger.error("Не удалось запустить планировщик напоминаний", error));
}
