import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";

const { log } = logger.scoped("meetings-corrections");

/**
 * A correction a person confirmed. `dictionary suggest` proposes a fix seen twice. The decision journal
 * (src/meetings/lib/decision-journal.ts) is the one writer of the ledger, and keeps the lines each decision wrote.
 */
export const correctionSchema = z.object({
    at: z.string(),
    meeting: z.string(),
    project: z.string().optional(),
    kind: z.enum(["term", "join"]),
    heard: z.string(),
    fixed: z.string(),
    item: z.string(),
    /** A term's reach: `line` fixed one line only, so it does not teach the dictionary. Absent on older lines. */
    scope: z.enum(["line", "everywhere"]).optional(),
    /** Explicit dictionary choice; absent keeps the historical scope rule. */
    learn: z.boolean().optional(),
    /** An Undo withdrew the confirmation of this meeting's item with this heard and fixed text; a later line may confirm it again. */
    retracted: z.literal(true).optional(),
});
export type Correction = z.infer<typeof correctionSchema>;

/** Whether a confirmed correction is evidence for a future dictionary suggestion. */
export function teachesDictionary(correction: Correction): boolean {
    return correction.kind === "term" && (correction.learn ?? correction.scope === "everywhere");
}

/**
 * The teaching rows that still stand, of one project when given. One per meeting item: confirming the same item again
 * is not a second, independent sighting. The ledger is read in order, so an Undo's retraction withdraws the item's
 * confirmation until a later line confirms it.
 */
export function liveTeachings(corrections: readonly Correction[], project?: string): Correction[] {
    const evidence = new Map<string, Correction>();

    for (const correction of corrections) {
        // Explicit teaching is independent of line selection; older fixes retain their saved scope rule.
        if (!teachesDictionary(correction) || (project && correction.project !== project)) {
            continue;
        }

        const identity = [correction.meeting, correction.item, correction.heard, correction.fixed]
            .map((part) => `${part.length}:${part}`)
            .join("");

        if (correction.retracted) {
            evidence.delete(identity);
        } else if (!evidence.has(identity)) {
            evidence.set(identity, correction);
        }
    }

    return [...evidence.values()];
}

export function correctionsPath(): string {
    return join(toolDataDir("meetings"), "corrections.jsonl");
}

/** Appends one line per confirmed correction, or per withdrawn one (`retracted`). One short line per write, so concurrent writers do not interleave. */
export function appendCorrections(corrections: Correction[]): void {
    if (corrections.length === 0) {
        return;
    }

    const path = correctionsPath();

    if (!existsSync(dirname(path))) {
        mkdirSync(dirname(path), { recursive: true });
    }

    appendFileSync(path, corrections.map((entry) => `${SafeJSON.stringify(entry)}\n`).join(""));
    log.debug({ path, count: corrections.length }, "corrections recorded");
}

export function readCorrections(): Correction[] {
    const path = correctionsPath();

    if (!existsSync(path)) {
        return [];
    }

    return Array.from(readLinesSync(path))
        .filter((line) => line.trim())
        .flatMap((line) => {
            try {
                return [correctionSchema.parse(SafeJSON.parse(line, { strict: true }))];
            } catch (err) {
                log.warn({ err, path }, "corrections line does not parse; skipped");
                return [];
            }
        });
}
