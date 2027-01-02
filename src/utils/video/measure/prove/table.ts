import { z } from "zod";
import { type ProofRow, proofRowSchema, worseThan } from "./rows";

/** What one set of material said about some detectors, and which versions of them it saw. */
const provedSetSchema = z.object({
    at: z.string(),
    /** What was shown, after the number of people: "voices, measured at the larynx". */
    what: z.string(),
    versions: z.record(z.string(), z.number().int()),
    rows: z.array(proofRowSchema),
});
export type ProvedSet = z.infer<typeof provedSetSchema>;

export const proofTableSchema = z.object({ version: z.literal(1), sets: z.record(z.string(), provedSetSchema) });
/** Only numbers over many people: no person, no sentence and no sound of a set. */
export type ProofTable = z.infer<typeof proofTableSchema>;

/** Every row of a table, set by set. */
export const allRows = ({ sets }: ProofTable): ProofRow[] => Object.values(sets).flatMap(({ rows }) => rows);

/** The newer sets replace the older ones with the same name; a set that did not run stays as it was. */
export const joinTables = (old: ProofTable, newer: ProofTable): ProofTable => ({
    version: 1,
    sets: { ...old.sets, ...newer.sets },
});

/** What is worse in the sets that ran now, in words. */
export const worseSets = (now: ProofTable, before: ProofTable): string[] =>
    Object.entries(now.sets).flatMap(([id, { rows }]) => worseThan(rows, before.sets[id]?.rows ?? []));
