import { z } from "zod";

export const Delivery = {
    askNow: "askNow",
    notifyThenAsk: "notifyThenAsk",
    askElseNotify: "askElseNotify",
} as const;

export const deliverySchema = z.enum([Delivery.askNow, Delivery.notifyThenAsk, Delivery.askElseNotify]);
export type DeliveryName = z.infer<typeof deliverySchema>;

export const personConfigSchema = z.object({
    notification: z
        .object({
            sound: z.string().default("default"),
            repeatAfterMinutes: z.number().min(0).default(30),
            /** How many times an unanswered notification shows again after the first; 0 never shows it again. */
            repeatTimes: z.number().int().min(0).default(2),
        })
        .default({ sound: "default", repeatAfterMinutes: 30, repeatTimes: 2 }),
    dialog: z.object({ takesFocus: z.boolean().default(true) }).default({ takesFocus: true }),
});
