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
            /**
             * `grouped`: requests that come within a few minutes of each other (an agent batch posts them, or they
             * fall due to show again) show as one banner that names the count and opens their list. `separate`: one
             * banner per request.
             */
            grouping: z.enum(["grouped", "separate"]).default("grouped"),
        })
        .default({ sound: "default", repeatAfterMinutes: 30, repeatTimes: 2, grouping: "grouped" }),
    /** Allow the next chat answer to join the same confirmation before a detached presenter takes its claim. */
    relay: z.object({ batchSeconds: z.number().min(0).max(20).default(10) }).prefault({}),
    dialog: z.object({ takesFocus: z.boolean().default(true) }).default({ takesFocus: true }),
});
