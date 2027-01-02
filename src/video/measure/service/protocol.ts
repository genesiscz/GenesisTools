import { defineMethod, toRpcTable } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { MEASURE_METHODS, type MeasureCallContext, measureHandlers } from "../api";
import { laneSchema, viewSchema } from "../view";

export const READOUT_PROTOCOL = 1;
/** "run": how far a measurement is. "changed": something was written for an analysis, by this service or by a command. */
export const READOUT_EVENTS = ["run", "changed"] as const;
export type ReadoutEvent = (typeof READOUT_EVENTS)[number];

export const runSchema = z.object({
    analysis: z.string(),
    /** What runs: a measurement, or a model that fills in the blanks. */
    kind: z.enum(["run", "conclude"]),
    state: z.enum(["running", "done", "stopped", "failed"]),
    /** "Reading the voice", or why it failed. */
    message: z.string(),
    share: z.number(),
});
export type Run = z.infer<typeof runSchema>;

const analysis = z.string().min(1).describe("the id of an analysis");

/** What only a window needs: everything in one answer, and work that goes on when its connection ends. */
export const WINDOW_METHODS = [
    defineMethod({
        name: "hello",
        params: z.object({ protocol: z.number() }),
        result: z.object({ protocol: z.number(), methods: z.array(z.string()) }),
        effect: "read",
        doc: "Say which protocol the caller speaks.",
    }),
    defineMethod({
        name: "view",
        params: z.object({ analysis }),
        result: viewSchema.extend({ run: runSchema.nullable() }),
        effect: "read",
        doc: "All that a window draws of one analysis.",
    }),
    defineMethod({
        name: "lanes",
        params: z.object({ analysis, from: z.number().min(0), to: z.number().positive() }),
        result: z.object({ fromSec: z.number(), toSec: z.number(), lanes: z.array(laneSchema) }),
        effect: "read",
        doc: "The curves of a part of the video, with as many values as the whole has in the view.",
    }),
    defineMethod({
        name: "open",
        params: z.object({ path: z.string().min(1).describe("a local video file") }),
        result: z.object({ analysis: z.string() }),
        effect: "reversible",
        doc: "Save an analysis of a video without a measurement, or answer the one that is there.",
    }),
    defineMethod({
        name: "start",
        params: z.object({
            target: z.string().min(1).describe("an analysis id or the path of a video"),
            kind: z.enum(["run", "conclude"]).default("run"),
            speakers: z.number().int().min(1).max(6).optional(),
            from: z.number().min(0).optional(),
            to: z.number().positive().optional(),
        }),
        result: runSchema,
        effect: "reversible",
        doc: 'Start a measurement and answer at once. The event "run" says how it goes on.',
    }),
    defineMethod({
        name: "stop",
        params: z.object({ analysis }),
        result: z.object({ stopped: z.boolean() }),
        effect: "reversible",
        doc: "Stop what runs for an analysis. The passes that ended stay saved.",
    }),
] as const;

export const SERVICE_METHODS = [...WINDOW_METHODS, ...MEASURE_METHODS] as const;
export type WindowMethod = (typeof WINDOW_METHODS)[number]["name"];

/** The methods of the command line, for a window too: what a person sets here is what a command sets. */
export const commandTable = toRpcTable<{ methods: typeof MEASURE_METHODS }, MeasureCallContext>(
    { methods: MEASURE_METHODS },
    measureHandlers
);
