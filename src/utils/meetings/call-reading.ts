import { z } from "zod";
import { MEETING_PLATFORM_IDS } from "./platform";

/** Why a reading has no speakers. "Nobody speaks" is an empty list, never one of these. */
export const CALL_READING_REASONS = [
    "no-window",
    "covered",
    "hidden",
    "read-failed",
    "partial-tree",
    "no-marker",
] as const;
export type CallReadingReason = (typeof CALL_READING_REASONS)[number];

export const callReadingSchema = z.object({
    version: z.literal(1),
    /** Wall time in milliseconds. */
    at: z.number().int(),
    platform: z.enum(MEETING_PLATFORM_IDS),
    reader: z.enum(["accessibility", "browser", "frames"]),
    /**
     * The names as the app shows them. Null: not read, and `reason` says why. Null with no reason: the reader itself
     * stopped here (a pause, the end of the recording).
     */
    speaking: z.array(z.string()).nullable(),
    muted: z.array(z.string()).nullable(),
    people: z.array(z.string()).nullable(),
    reason: z.enum(CALL_READING_REASONS).optional(),
});
export type CallReading = z.infer<typeof callReadingSchema>;

/** One node of an app's accessibility tree, as plain data. A parser is a pure function of it. */
export interface CallNode {
    role: string;
    subrole?: string;
    label?: string;
    value?: string;
    id?: string;
    classes?: string[];
    frame?: [x: number, y: number, w: number, h: number];
    children?: CallNode[];
}

export interface CallTree {
    bundleId: string;
    pid: number;
    url?: string;
    /** False when a limit cut the tree, so a missing mark proves nothing. */
    complete: boolean;
    windows: CallNode[];
}

/** What one tree says about the call: a reading without its time and its origin. */
export type CallFacts = Omit<CallReading, "version" | "at" | "platform" | "reader">;

/** How one platform's window is read. Pure: no process, no clock, no file. */
export interface CallObserver {
    /** The apps this platform's call can run in. */
    readonly bundleIds: readonly string[];
    /** For a call in a browser: the address of the call. */
    readonly url?: RegExp;
    /** Null: this tree shows no call of the platform. */
    read(tree: CallTree): CallFacts | null;
}
