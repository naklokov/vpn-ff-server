import { app } from "./app";
import { connectToDb } from "./config/db";
import { env } from "./config/env";
import { startPaymentReminderEmailScheduler } from "./services/payment-reminder-email.scheduler";
import { logger } from "./utils/logger";
import { startTwoHourReminderScheduler } from "./services/two-hour-reminder.scheduler";

const startServer = async (): Promise<void> => {
  try {
    await connectToDb();
    startPaymentReminderEmailScheduler();
    startTwoHourReminderScheduler();
    app.listen(env.port, () => {
      logger.info("Server started", { port: env.port });
    });
  } catch (error) {
    logger.error("Failed to start server", error);
    process.exit(1);
  }
};

void startServer();
