import { existsSync, readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isObject } from "@genesiscz/utils/object";
import { Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import { isDiskFull } from "./disk-full";
import { markedPause, markPause, readyMark } from "./stop-mark";

const storage = new Storage("clips");

/** The key "auto" of config.json: the limits of all work that nobody asked for by name. "prepareDaily" moves in here. */
export const autoSchema = z.object({
    /** "Stop all": the step that runs ends, and nothing starts until he goes on. */
    paused: z.boolean().default(false),
    /** Heavy work runs between these hours, or when nobody touched the Mac for awayMin. Null: at any time. */
    hours: z.object({ from: z.string(), to: z.string() }).nullable().default({ from: "01:00", to: "08:00" }),
    awayMin: z.number().default(10),
    /** With so many clips of a streamer undecided, his next recording gets its moments and no clips. */
    waiting: z.number().int().default(16),
    keepFreeGb: z.number().default(15),
    /** Its own work runs on mains, or on a battery above so many percent. Null: on any power. */
    batteryAbove: z.number().int().nullable().default(50),
    /** ... and only while the programs of this Mac want less than so many percent of what it can do, and it is not hot. */
    mostLoad: z.number().int().nullable().default(200),
    /** The movie of a dropped clip goes after so many days, and the movie of one that is out after outDays. */
    dropDays: z.number().int().default(7),
    outDays: z.number().int().default(14),
    /** Only with this does the app remove those movies. Off until the person switches it on, because it deletes. */
    cleanMovies: z.boolean().default(false),
    /** When it looked for old movies last. */
    cleanedAt: z.string().nullable().default(null),
});
export type Auto = z.infer<typeof autoSchema>;

const defaults = (): Auto => autoSchema.parse({});

/** What he pressed last and neither the settings nor the mark could keep. It counts in this program until a save works. */
let unsaved: boolean | null = null;
const lastPressed = (): boolean | null => unsaved ?? markedPause();

/** A key that does not fit counts as not set, key by key, so one bad value never lifts "Stop all". */
function parsed(raw: unknown): Auto {
    const fits = autoSchema.safeParse(raw ?? {});

    if (fits.success) {
        return fits.data;
    }

    logger.warn({ issues: fits.error.issues }, "[clips] the key auto of config.json does not fit");

    if (!isObject(raw)) {
        return defaults();
    }

    const shape: Record<string, z.ZodType> = autoSchema.shape;
    const fitting = Object.fromEntries(
        Object.entries(raw).filter(([key, value]) => Object.hasOwn(shape, key) && shape[key].safeParse(value).success)
    );
    const paused = "paused" in raw && raw.paused !== false;
    return { ...autoSchema.parse(fitting), paused };
}

export async function readAuto(): Promise<Auto> {
    const auto = parsed(await storage.getConfigValue<unknown>("auto"));
    // On a full disk the settings could not keep what he pressed last (stop-mark.ts).
    return { ...auto, paused: lastPressed() ?? auto.paused };
}

/** Changes the limits as one step. A key that this version does not know stays. */
export async function changeAuto(change: (now: Auto) => Partial<Auto>): Promise<Auto> {
    let next = defaults();
    await storage.atomicConfigUpdate<{ auto?: Record<string, unknown> }>((config) => {
        const now = parsed(config.auto);
        next = { ...now, ...change(now) };
        config.auto = { ...config.auto, ...next };
    });
    return next;
}

/** "Stop all": nothing starts by itself, also no post with a time, until the person goes on. */
export async function readPaused(): Promise<boolean> {
    return (await readAuto()).paused;
}

/** The same without a wait, for a program that looks twice a second whether he stopped all work. */
export function pausedNow(): boolean {
    const path = storage.getConfigPath();
    const config: unknown = existsSync(path) ? SafeJSON.parse(readFileSync(path, "utf8")) : {};
    return lastPressed() ?? parsed(isObject(config) ? config.auto : undefined).paused;
}

/** Also on a full disk. False: it counts now, and nothing on the disk could keep it for the next start. */
export async function setPaused(paused: boolean): Promise<boolean> {
    try {
        await changeAuto(() => ({ paused }));
    } catch (error) {
        if (!isDiskFull(error)) {
            throw error;
        }

        logger.warn({ error, paused }, "[clips] the disk is full, so the settings could not keep the stop");
        const isMarked = markPause(paused ? "stopped" : "goesOn");
        unsaved = isMarked ? null : paused;
        return isMarked;
    }

    unsaved = null;
    readyMark();
    markPause("nothing");
    const left = markedPause();

    if (left !== null && left !== paused) {
        // An older mark that cannot be written over still says the opposite.
        unsaved = paused;
        return false;
    }

    return true;
}

const clock = (time: string) => time.replace(/^0/u, "");
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** What the limits mean, in one sentence for the settings. */
export function nightWords({
    hours,
    awayMin,
    keepFreeGb,
    batteryAbove,
    mostLoad,
}: Pick<Auto, "hours" | "awayMin" | "keepFreeGb" | "batteryAbove" | "mostLoad">): string {
    const when = hours
        ? `Works from ${clock(hours.from)} to ${clock(hours.to)}, or when you are away for ${plural(awayMin, "minute")}`
        : "Works at any time";
    const waits = [
        ...(batteryAbove === null ? [] : [`for power when the battery is at ${batteryAbove} % or less`]),
        ...(mostLoad === null ? [] : ["while this Mac is hot or busy with other work"]),
    ];
    return `${when}, and keeps ${keepFreeGb} GB free.${waits.length > 0 ? ` It waits ${waits.join(", and ")}.` : ""}`;
}
