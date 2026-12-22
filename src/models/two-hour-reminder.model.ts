import { model, Schema } from "mongoose";

// A deterministic id makes a claim atomic across concurrent server instances.
const schema = new Schema(
  {
    _id: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const TwoHourReminderModel = model("two_hour_reminders", schema);
