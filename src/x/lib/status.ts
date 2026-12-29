import type { XDriverStatus } from "@genesiscz/utils/x";
import { z } from "zod";

export const statusSchema = z.object({
    driver: z.string(),
    label: z.string(),
    access: z.enum(["anonymous", "account"]),
    gives: z.string(),
    ready: z.boolean(),
    note: z.string().nullable(),
    fix: z.string().nullable(),
    used: z.number(),
    limit: z.string(),
    restsUntil: z.string().nullable(),
});

export type DriverRow = z.infer<typeof statusSchema>;

export function driverRow({ driver, label, access, gives, ready, budget, limit }: XDriverStatus): DriverRow {
    const usedUp = budget.used >= limit.requests;
    const budgetEnds = usedUp ? (budget.windowEnds ?? 0) : 0;
    const refusalEnds = budget.coolUntil ?? 0;
    const rests = Math.max(budgetEnds, refusalEnds) || null;
    const resting = refusalEnds > budgetEnds ? (budget.lastError ?? "it refused") : "its budget is used up";

    return {
        driver,
        label,
        access,
        gives,
        ready: ready.ok && rests === null,
        note: ready.ok ? (rests ? resting : (ready.note ?? null)) : ready.reason,
        fix: ready.ok ? null : ready.fix,
        used: budget.used,
        limit: `${limit.requests} per ${limit.windowMs / 60_000} min${limit.pool ? ", shared by the drivers that read as you" : ""}`,
        restsUntil: rests ? new Date(rests).toISOString() : null,
    };
}
