import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { readPaused } from "./auto";
import { type ChatEvent, readChatEvents } from "./chat-signal";
import type { Levels } from "./cut-edges";
import { fileMemory } from "./file-memory";
import { readJsonFile, writeJsonFile } from "./json-file";
import { loudHill, savedLevels } from "./loudness";
import { matcherFor } from "./moment-taste";
import { clipsDir } from "./paths";
import { goodChat, readRecording } from "./recording";
import type { KnownVod } from "./recording-words";
import { NEAR_POINTS, type RecordingNear } from "./service/areas/recording/protocol";
import { vodSourceOf } from "./sites";
import type { levelsOf } from "./snap-range";

/** A little more is loaded on both sides, so that a handle which moves does not load again. */
const ROOM_SEC = 20;
/** A chat is counted in windows this wide, because one second of it says nothing. */
const CHAT_WINDOW_SEC = 5;
/** With fewer people than this in the best window, the hill stays low. */
const FEW_PEOPLE = 5;
/** A part that could not be loaded is not asked for again at each move of a handle. */
const TRY_AGAIN_MS = 60_000;

const nearSchema = z.object({
    version: z.literal(1),
    fromSec: z.number(),
    stepSec: z.number(),
    db: z.array(z.number()),
});
const eventsIn = fileMemory<ChatEvent[]>(2);

interface Part {
    fromSec: number;
    toSec: number;
}

const nearDir = (vodId: string) => clipsDir("vods", vodId, "near");
const covers = ({ fromSec, stepSec, db }: Levels, part: Part) =>
    fromSec <= part.fromSec && fromSec + db.length * stepSec >= part.toSec - stepSec;

/** The levels of a part that lie on the disk: a close look from before, else one value for each second. */
function savedPart(vod: KnownVod, part: Part): Levels | null {
    const dir = nearDir(vod.id);

    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const saved = readJsonFile(clipsDir("vods", vod.id, "near", name), nearSchema);

        if (saved && covers(saved, part)) {
            return saved;
        }
    }

    const toSec = Math.min(Math.ceil(part.toSec), Math.floor(vod.durationSec));
    const seconds = savedLevels(clipsDir("vods", vod.id), Math.floor(part.fromSec), toSec);
    return seconds ? { ...seconds, stepSec: 1 } : null;
}

/** The hill of the sound of a part, when it lies on the disk. */
export function savedSound(vod: KnownVod, part: Part): number[] | null {
    const saved = savedPart(vod, part);
    return saved && soundHill(saved, part);
}

function soundHill({ fromSec, stepSec, db }: Levels, part: Part): number[] {
    const at = (sec: number) => Math.round((sec - fromSec) / stepSec);
    const first = Math.max(0, at(part.fromSec));
    return loudHill(db.slice(first, Math.max(first + 1, at(part.toSec))), NEAR_POINTS);
}

function chatHill(vod: KnownVod, { fromSec, toSec }: Part): number[] | null {
    const chat = goodChat(vod);
    const events = chat && eventsIn(chat.path, () => readChatEvents(chat.path, matcherFor(vod.streamer)));

    if (!events) {
        return null;
    }

    const points = Math.min(NEAR_POINTS, Math.max(1, Math.ceil(toSec - fromSec)));
    const stepSec = (toSec - fromSec) / points;
    const half = CHAT_WINDOW_SEC / 2;
    const near = events.filter(({ atSec }) => atSec >= fromSec - half && atSec <= toSec + half);
    const people = Array.from({ length: points }, (_, index) => {
        const middle = fromSec + (index + 0.5) * stepSec;
        return new Set(near.filter(({ atSec }) => Math.abs(atSec - middle) <= half).map(({ who }) => who)).size;
    });
    const most = Math.max(FEW_PEOPLE, ...people);
    return people.map((count) => Math.round((count / most) * 100) / 100);
}

/** One close look at a part of a recording. What is missing is loaded behind the answer, one part at a time. */
export class NearLooks {
    private loading: string | null = null;
    private readonly failed = new Map<string, number>();

    constructor(
        private readonly hear: typeof levelsOf,
        /** Tells the window that there is more to see. */
        private readonly tell: (vodId: string) => void
    ) {}

    async look(vod: KnownVod, part: Part): Promise<RecordingNear> {
        const saved = savedPart(vod, part);
        const chat = chatHill(vod, part);

        if (saved) {
            return { sound: soundHill(saved, part), chat, loading: false };
        }

        return { sound: null, chat, loading: await this.load(vod, part) };
    }

    /** True while a sound of this recording is on its way. */
    private async load(vod: KnownVod, part: Part): Promise<boolean> {
        const lastTry = this.failed.get(vod.id) ?? 0;

        if (this.loading) {
            return this.loading === vod.id;
        }

        if (!vod.url || readRecording(vod.id)?.goneAt || Date.now() - lastTry < TRY_AGAIN_MS || (await readPaused())) {
            return false;
        }

        // Another look may have begun a load while the pause was read.
        if (this.loading) {
            return this.loading === vod.id;
        }

        this.loading = vod.id;
        void this.hearPart(vod, part);
        return true;
    }

    private async hearPart({ id, url, durationSec }: KnownVod, part: Part): Promise<void> {
        try {
            const fromSec = Math.max(0, Math.floor(part.fromSec - ROOM_SEC));
            const toSec = Math.min(durationSec, Math.ceil(part.toSec + ROOM_SEC));
            const levels = await this.hear({ url, source: vodSourceOf(url), fromSec, toSec, durationSec });
            mkdirSync(nearDir(id), { recursive: true });
            const path = clipsDir("vods", id, "near", `${fromSec}-${Math.round(toSec)}.json`);
            writeJsonFile(path, nearSchema, { ...levels, version: 1, db: [...levels.db] });
        } catch (error) {
            this.failed.set(id, Date.now());
            logger.warn({ error, vod: id }, "[clips] the sound of a part could not be loaded");
        } finally {
            this.loading = null;
            // Also after a failure: the window stops to wait.
            this.tell(id);
        }
    }
}
