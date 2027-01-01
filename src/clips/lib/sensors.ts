import { existsSync, statSync } from "node:fs";
import { transcriptFileSchema, wordSpans } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { censoredWordsSchema } from "./captions";
import { chatLineFacts } from "./chat-lines";
import { messagesOf } from "./chat-messages";
import { mayShow } from "./chat-safety";
import { type ChatEvent, readChatEvents } from "./chat-signal";
import type { Clip } from "./clip";
import { emoteArtFacts } from "./emote-art";
import type { Fact, FactKind, FactOf } from "./facts";
import { repairTranscript } from "./heard-words";
import { readJsonFile } from "./json-file";
import { lightFacts } from "./light";
import { loopFacts } from "./loop-frames";
import { soundLevels } from "./loudness";
import { clipSignals, signalStamp } from "./measure/clip-signals";
import { matcherFor } from "./moment-taste";
import { holesStamp } from "./movie-holes";
import type { NativeScan, NativeSensor } from "./native-scan";
import { transcriptPathFor } from "./paths";
import { baselineFor, robustZ } from "./signal";
import type { StreamerMemory } from "./streamer-memory";
import { hearWordTimes } from "./word-sound";

export interface SensorInput {
    movie: string;
    durationSec: number;
    clip: Clip | null;
    streamer: StreamerMemory | null;
    /** Percent of the time that may be worked. */
    maxLoad: number;
    /** The app's one pass over picture and sound, started by the first sensor that asks and shared by the others. */
    native: () => Promise<NativeScan>;
    signal?: AbortSignal;
}

/** One kind of finding. A new model is one entry here; a sensor in the app also has its case in the app's face. */
export interface Sensor {
    id: string;
    /** A higher number runs again over clips that an older one has scanned. */
    version: number;
    needs: "movie" | "chat" | "transcript";
    /** The facts it writes; a new run replaces all of these kinds. */
    kinds: readonly FactKind[];
    native?: NativeSensor;
    /** The scan goes on without it, and the next one tries it again: an older app does not know what it asks for. */
    mayFail?: true;
    /** Which version of its input file it would read now; a change runs it again over the same movie. */
    stamp?(input: Pick<SensorInput, "movie" | "clip">): string | undefined;
    run(input: SensorInput): Promise<Fact[]>;
}

function nativeSensor(id: NativeSensor, version: number, ...kinds: FactKind[]): Sensor {
    return {
        id,
        version,
        needs: "movie",
        kinds,
        native: id,
        stamp: ({ movie }) => holesStamp(movie),
        run: async (input) => (await input.native()).facts.filter((fact) => kinds.includes(fact.kind)),
    };
}

const LEVEL_WINDOW_SEC = 0.25;
/** Below this nobody speaks, and silence says nothing about how loud the voice usually is. */
const SILENT_DB = -55;
const LOUDNESS_FLOOR_DB = 3;

/** Each quarter second against the audible rest of the clip. */
export function loudnessFacts(levels: readonly number[], windowSec = LEVEL_WINDOW_SEC): FactOf<"loudness">[] {
    const audible = levels.filter((db) => db > SILENT_DB);
    return levels.map((db, index) => ({
        kind: "loudness",
        atSec: round((index + 0.5) * windowSec),
        z: round(robustZ(db, audible, LOUDNESS_FLOOR_DB).z, 100),
    }));
}

const CHAT_WINDOW_SEC = 5;
const CHAT_HOUR = 3600;
const CHAT_FLOOR = 1.5;
const MIN_CHAT_PEOPLE = 4;
const MIN_CHAT_Z = 3;
const CHAT_SAMPLE = 12;

/** Stretches of the clip in which far more people write than in the hour before. Times count from the clip's start. */
export function chatSpikes(events: readonly ChatEvent[], fromSec: number, toSec: number): FactOf<"chat-spike">[] {
    // A chat file may hold only the minutes before the clip. A window before its first message is not a calm one,
    // it is unknown, and counted as zero people it made every ordinary second of the clip a spike.
    const start = Math.max(0, Math.floor(fromSec) - CHAT_HOUR, Math.floor(events[0]?.atSec ?? 0));
    const windows: Array<{ atSec: number; events: ChatEvent[]; people: number }> = [];
    let first = events.findIndex((event) => event.atSec >= start);

    for (let atSec = start; first >= 0 && atSec < toSec; atSec++) {
        while (first < events.length && events[first].atSec < atSec) {
            first++;
        }

        const inside: ChatEvent[] = [];

        for (let i = first; i < events.length && events[i].atSec < atSec + CHAT_WINDOW_SEC; i++) {
            inside.push(events[i]);
        }

        windows.push({ atSec, events: inside, people: new Set(inside.map((event) => event.who)).size });
    }

    const people = windows.map((window) => window.people);
    const spikes: Array<{ fromSec: number; toSec: number; people: number; z: number; events: ChatEvent[] }> = [];

    for (const [index, window] of windows.entries()) {
        if (window.atSec + CHAT_WINDOW_SEC <= fromSec) {
            continue;
        }

        const { z } = robustZ(
            window.people,
            baselineFor(people, index, { span: CHAT_HOUR, skip: CHAT_WINDOW_SEC }),
            CHAT_FLOOR
        );

        if (window.people < MIN_CHAT_PEOPLE || z < MIN_CHAT_Z) {
            continue;
        }

        const last = spikes.at(-1);
        const to = window.atSec + CHAT_WINDOW_SEC;

        if (last && window.atSec <= last.toSec) {
            last.toSec = to;
            last.events.push(...window.events.filter((event) => !last.events.includes(event)));

            if (window.people > last.people) {
                last.people = window.people;
                last.z = z;
            }
        } else {
            spikes.push({ fromSec: window.atSec, toSec: to, people: window.people, z, events: [...window.events] });
        }
    }

    return spikes.map((spike) => ({
        kind: "chat-spike",
        fromSec: round(Math.max(0, spike.fromSec - fromSec)),
        toSec: round(Math.min(toSec, spike.toSec) - fromSec),
        people: spike.people,
        z: round(spike.z, 100),
        sample: spike.events
            .map((event) => event.shown ?? event.text)
            .filter((text) => text !== "" && mayShow(text))
            .slice(0, CHAT_SAMPLE),
        messages: messagesOf(spike.events, fromSec, toSec),
    }));
}

const BASE_SENSORS: readonly Sensor[] = [
    // Where the camera stands follows from the faces (scenes/find-scenes.ts).
    nativeSensor("head", 4, "head", "other-face"),
    nativeSensor("text", 2, "screen-text"),
    nativeSensor("motion", 1, "motion"),
    nativeSensor("sound", 1, "sound"),
    nativeSensor("beat", 1, "beat"),
    {
        id: "loudness",
        version: 1,
        needs: "movie",
        kinds: ["loudness"],
        stamp: ({ movie }) => holesStamp(movie),
        run: async ({ movie, signal }) =>
            loudnessFacts(await soundLevels({ path: movie, windowSec: LEVEL_WINDOW_SEC, signal })),
    },
    {
        id: "words",
        version: 2,
        needs: "transcript",
        kinds: ["word"],
        stamp: ({ movie }) => stampOf(fileStamp(transcriptPathFor(movie)), holesStamp(movie)),
        run: async ({ movie, durationSec, signal }) => {
            repairTranscript(movie, durationSec);
            const words = (readJsonFile(transcriptPathFor(movie), transcriptFileSchema)?.segments ?? [])
                .flatMap(wordSpans)
                .filter((word) => word.start < durationSec && word.word.trim() !== "")
                .map((word) => ({
                    kind: "word" as const,
                    fromSec: round(Math.max(0, word.start)),
                    toSec: round(Math.min(durationSec, Math.max(word.start, word.end))),
                    text: word.word.trim(),
                    estimated: word.estimated,
                }));
            return hearWordTimes({ movie, words, durationSec, signal });
        },
    },
    {
        id: "censored",
        version: 1,
        needs: "transcript",
        kinds: ["censored"],
        run: async ({ movie }) =>
            (readJsonFile(transcriptPathFor(movie), censoredWordsSchema)?.censored ?? []).map((word) => ({
                kind: "censored",
                fromSec: round(word.start),
                toSec: round(word.end),
                estimated: word.estimated,
            })),
    },
    {
        id: "loop",
        version: 2,
        needs: "movie",
        kinds: ["loop"],
        stamp: ({ movie }) => holesStamp(movie),
        run: async ({ movie, signal }) => loopFacts(movie, signal),
    },
    {
        id: "signals",
        version: 1,
        needs: "movie",
        kinds: ["signal"],
        mayFail: true,
        stamp: ({ movie, clip }) => stampOf(signalStamp(clip), holesStamp(movie)),
        run: (input) => clipSignals(input),
    },
    {
        id: "light",
        version: 1,
        needs: "movie",
        kinds: ["light"],
        stamp: ({ movie }) => holesStamp(movie),
        run: async ({ movie, signal }) => lightFacts(movie, signal),
    },
    {
        id: "chat",
        version: 4,
        needs: "chat",
        kinds: ["chat-spike"],
        stamp: ({ clip }) => (clip?.source.chat ? fileStamp(clip.source.chat) : undefined),
        run: async ({ clip, streamer }) =>
            clip?.source.chat
                ? chatSpikes(
                      readChatEvents(clip.source.chat, matcherFor(streamer?.slug ?? null)),
                      clip.source.fromSec,
                      clip.source.toSec
                  )
                : [],
    },
];

const chatOf = (clip: Clip) =>
    chatLineFacts({ path: clip.source.chat ?? "", fromSec: clip.source.fromSec, toSec: clip.source.toSec });

const CHAT_PICTURE_SENSORS: readonly Sensor[] = [
    {
        id: "chat-lines",
        version: 2,
        needs: "chat",
        kinds: ["chat-line"],
        run: async ({ clip }) => (clip ? chatOf(clip) : []),
    },
    {
        id: "emote-art",
        version: 1,
        needs: "chat",
        kinds: ["emote-art"],
        run: async ({ clip, signal }) =>
            clip ? emoteArtFacts({ lines: chatOf(clip), site: clip.source.site, signal }) : [],
    },
];

/** Every sensor that the scan runs. */
export const SENSORS: readonly Sensor[] = [...BASE_SENSORS, ...CHAT_PICTURE_SENSORS];

/** Whether the clip has what the sensor reads. One that cannot run is not named in the facts file. */
export function canRun(sensor: Sensor, { movie, clip }: Pick<SensorInput, "movie" | "clip">): boolean {
    switch (sensor.needs) {
        case "movie":
            return true;
        case "transcript":
            return existsSync(transcriptPathFor(movie));
        case "chat":
            return Boolean(clip?.source.chat && existsSync(clip.source.chat));
    }
}

const stampOf = (...parts: Array<string | undefined>) => parts.filter(Boolean).join(" ") || undefined;

function fileStamp(path: string): string | undefined {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat ? `${stat.size}-${Math.round(stat.mtimeMs)}` : undefined;
}

function round(value: number, steps = 1000): number {
    return Math.round(value * steps) / steps;
}
