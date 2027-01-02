import { join } from "node:path";
import { z } from "zod";
import { readJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { REASONS, type Reason } from "../reasons";
import type { MeasuredSignal } from "../signals/registry";
import { type ClipSignal, SIGNAL_GROUPS, type SignalGroup } from "../signals/types";
import { MEASURE_GROUPS, type MeasureGroup } from "./plan";
import { writeCompact } from "./store";

const spanSchema = z.object({
    fromSec: z.number(),
    toSec: z.number(),
    peakSec: z.number(),
    score: z.number(),
    sure: z.number(),
    say: z.string(),
    /** Missing in files before 2026-12-28, and in a signal that counts nothing. */
    count: z.number().int().optional(),
    counts: z.enum(["viewers", "clips"]).optional(),
    isHis: z.boolean().optional(),
});

export const signalsFileSchema = z.object({
    version: z.literal(1),
    vod: z.object({ id: z.string(), url: z.string(), title: z.string(), channel: z.string(), durationSec: z.number() }),
    measuredAt: z.string(),
    /** What a person asked for so far. */
    groups: z.array(z.enum(MEASURE_GROUPS)),
    signals: z.array(
        z.object({
            id: z.string(),
            title: z.string(),
            group: z.enum(SIGNAL_GROUPS),
            /** Missing in files before 2026-12-28 (`reasonOfSignal`). */
            reason: z.enum(REASONS).optional(),
            version: z.number(),
            /** How much a full score of it counts for a candidate; 0 opens none. */
            weight: z.number(),
            /** Why it says nothing, or null. It is not the same as an empty list, which means that nothing happened. */
            missing: z.string().nullable(),
            /** Why it is off until a person switches it on, or null. */
            offBecause: z.string().nullable(),
            spans: z.array(spanSchema),
        })
    ),
});
export type SignalsFile = z.infer<typeof signalsFileSchema>;

export const signalsPath = (vodId: string) => join(clipsDir("vods", vodId), "signals.json");

/** The signals of a recording, or undefined when nobody measured it. */
export function readSignals(vodId: string): SignalsFile | undefined {
    return readJsonFile(signalsPath(vodId), signalsFileSchema);
}

type SavedOfSignal = Pick<ClipSignal, "id" | "title" | "group" | "version" | "weight" | "offBecause"> & {
    reason?: Reason;
};

const REASON_OF_GROUP: Record<SignalGroup, Reason> = {
    face: "laugh",
    body: "shout",
    voice: "shout",
    game: "game",
    chat: "chat",
    together: "shout",
};

/** What a saved signal stands for. A file of an older version names only the group. */
export const reasonOfSignal = ({ id, group, reason }: Pick<SavedOfSignal, "id" | "group" | "reason">): Reason =>
    reason ?? REASONS.find((item) => item === id) ?? (id === "viewers-clipped" ? "viewers" : REASON_OF_GROUP[group]);

export function saveSignals(
    vod: SignalsFile["vod"],
    groups: readonly MeasureGroup[],
    measured: ReadonlyArray<Pick<MeasuredSignal, "spans" | "missing"> & { signal: SavedOfSignal }>
): SignalsFile {
    const before = readSignals(vod.id)?.groups ?? [];
    const file: SignalsFile = {
        version: 1,
        vod,
        measuredAt: new Date().toISOString(),
        groups: MEASURE_GROUPS.filter((group) => groups.includes(group) || before.includes(group)),
        signals: measured.map(({ signal, missing, spans }) => ({
            id: signal.id,
            title: signal.title,
            group: signal.group,
            reason: signal.reason,
            version: signal.version,
            weight: signal.weight,
            missing,
            offBecause: signal.offBecause,
            spans,
        })),
    };
    writeCompact(signalsPath(vod.id), signalsFileSchema.parse(file));
    return file;
}
