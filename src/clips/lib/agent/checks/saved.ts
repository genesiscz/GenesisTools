import { join } from "node:path";
import { type EditOp, editOpSchema } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { changeJsonFile, readJsonFile, writeJsonFile } from "../../json-file";
import { clipLookSchema } from "../../look";
import { paramValuesSchema } from "../../params";
import { partBoxesSchema } from "../../scenes/layouts";
import { agentDir } from "../proof";
import { WEIGHTS } from "./finding";

const savedFindingSchema = z.object({
    id: z.string(),
    /** The second of the clip, and of the result where that is another one. */
    sec: z.number(),
    plays: z.number(),
    sees: z.string(),
    weight: z.enum(WEIGHTS),
    advice: z.string().optional(),
    /** What fix() would do, in words; absent when nothing is ready. It is one of the four below. */
    fix: z.string().optional(),
    ops: z.array(editOpSchema).optional(),
    look: clipLookSchema.partial().optional(),
    tune: z.object({ effect: z.string(), values: paramValuesSchema }).optional(),
    parts: z.object({ from: z.number(), to: z.number(), boxes: partBoxesSchema }).optional(),
    picture: z.string().optional(),
});
export type SavedFinding = Omit<z.infer<typeof savedFindingSchema>, "ops"> & { ops?: EditOp[] };

const checkFileSchema = z.object({ version: z.literal(1), at: z.string(), findings: z.array(savedFindingSchema) });
const allowedSchema = z.object({ version: z.literal(1), allowed: z.record(z.string(), z.string()) });

const checkPath = (clipId: string) => join(agentDir(clipId), "check.json");
const allowedPath = (clipId: string) => join(agentDir(clipId), "allowed.json");

/** What the last check of a clip found, for fix(). */
export function readCheck(clipId: string): SavedFinding[] | undefined {
    return readJsonFile(checkPath(clipId), checkFileSchema)?.findings;
}

export function saveCheck(clipId: string, findings: readonly SavedFinding[]): void {
    const at = new Date().toISOString();
    writeJsonFile(checkPath(clipId), checkFileSchema, { version: 1, at, findings: [...findings] });
}

export const readAllowed = (clipId: string) => readJsonFile(allowedPath(clipId), allowedSchema)?.allowed ?? {};

/** Remembers why a finding is meant to be so; the next check leaves it out and only names it. */
export function allowFinding(clipId: string, id: string, why: string): void {
    changeJsonFile(allowedPath(clipId), allowedSchema, (now) => ({
        version: 1 as const,
        allowed: { ...now?.allowed, [id]: why },
    }));
}
