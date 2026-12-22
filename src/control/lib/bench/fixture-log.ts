import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";

const clock = {
    /** Monotonic milliseconds of the fixture's own clock, for durations. */
    ms: z.number(),
    /** Epoch milliseconds, to line up with the bench process. */
    at: z.number(),
};
const row = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ready"), pid: z.number().int().positive(), ...clock }),
    z.object({ kind: z.literal("error"), error: z.string(), ...clock }),
    z.object({ kind: z.literal("start"), ...clock }),
    z.object({ kind: z.literal("end"), ...clock }),
    z.object({
        kind: z.literal("dot"),
        id: z.number().int(),
        event: z.enum(["visible", "hit", "expired", "ended"]),
        ...clock,
    }),
    z.object({ kind: z.literal("click"), on: z.enum(["dot", "empty", "late"]), ...clock }),
    z.object({ kind: z.literal("state"), state: z.record(z.string(), z.unknown()), ...clock }),
]);
export type FixtureRow = z.infer<typeof row>;

/** The complete lines of the fixture's log. The last line may still be in the middle of a write, so it is left out. */
export function parseFixtureLog(text: string): FixtureRow[] {
    return text
        .split("\n")
        .slice(0, -1)
        .filter((line) => line.trim())
        .map((line) => row.parse(SafeJSON.parse(line, { strict: true })));
}

export function lastState(rows: FixtureRow[]): Record<string, unknown> | undefined {
    return rows.findLast((r) => r.kind === "state")?.state;
}
