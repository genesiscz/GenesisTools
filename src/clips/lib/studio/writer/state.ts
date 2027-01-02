import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../../json-file";
import { studioDir } from "../store";

const callSchema = z.object({
    step: z.string(),
    seconds: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
});
const candidateSchema = z.object({ url: z.string(), title: z.string(), snippet: z.string() });

/** File: studio/<video>/writer.json. Saved after each step, so a stop or a full account loses nothing. */
export const writerStateSchema = z.object({
    version: z.literal(1),
    notes: z.string(),
    queries: z.array(z.object({ text: z.string(), language: z.string() })),
    /** Pages that the model picked, best first. */
    picked: z.array(candidateSchema),
    /** Pages that could not be a source, and why. */
    refused: z.array(z.object({ url: z.string(), why: z.string() })),
    factsDone: z.boolean(),
    /** What the writer wanted to say and no page carries. */
    unproved: z.array(z.string()),
    scriptDone: z.boolean(),
    calls: z.array(callSchema),
});
export type WriterState = z.infer<typeof writerStateSchema>;

export const freshState = (notes: string): WriterState => ({
    version: 1,
    notes,
    queries: [],
    picked: [],
    refused: [],
    factsDone: false,
    unproved: [],
    scriptDone: false,
    calls: [],
});

const statePath = (videoId: string) => studioDir(videoId, "writer.json");

export const readWriterState = (videoId: string): WriterState | undefined =>
    readJsonFile(statePath(videoId), writerStateSchema);
export const saveWriterState = (videoId: string, state: WriterState) =>
    writeJsonFile(statePath(videoId), writerStateSchema, state);
