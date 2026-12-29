import { join } from "node:path";
import { type EditProject, editProjectSchema } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../json-file";
import { agentDir } from "./proof";

const lastStateSchema = z.object({
    version: z.literal(1),
    /** What was done after it: "took punch-in". */
    what: z.string(),
    at: z.string(),
    edit: editProjectSchema,
});

const pathOf = (clipId: string) => join(agentDir(clipId), "before.json");

/** The clip as it was before the last change, for "before and after". The editor's undo is a list of its own. */
export function keepLastState(clipId: string, what: string, edit: EditProject): void {
    writeJsonFile(pathOf(clipId), lastStateSchema, { version: 1, what, at: new Date().toISOString(), edit });
}

export const readLastState = (clipId: string) => readJsonFile(pathOf(clipId), lastStateSchema);
