import { existsSync } from "node:fs";
import { join } from "node:path";
import { discardParts } from "@app/video/stream/download";
import { type HeavyTurnOptions, heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { CHAT_DELAY_SEC, readChatEvents } from "../chat-signal";
import { slugOf } from "../find";
import { gameSignals } from "../games";
import { recordingChapters } from "../games/chapters";
import { clipPhrasesFor, matcherFor } from "../moment-taste";
import { clipsDir } from "../paths";
import { noteChapters } from "../recording";
import { SIGNALS } from "../signals";
import { PictureTrack } from "../signals/picture-track";
import { type MeasuredSignal, measureSignals } from "../signals/registry";
import { Tracks } from "../signals/tracks";
import type { ClipSignal, KnownSound, ScreenZone } from "../signals/types";
import { vodKey, vodSourceOf } from "../sites";
import { savedViewerClips } from "../viewer-clips";
import { openChunks } from "./chunks";
import { closeStretches } from "./close-stretches";
import { measureWithApp, type NativeMeasure } from "./native-measure";
import { listenAndGlance, lookClosely, lookEveryTenSeconds, type PassContext, readBriefTexts } from "./passes";
import { FIRST_GUESS, type MeasureGroup, type MeasurePlan, planOf, stagesFor } from "./plan";
import { briefSecondsLeft } from "./reactions";
import { openRecording, type Recording } from "./recording";
import { type SignalsFile, saveSignals } from "./results";
import { readSpeeds } from "./speeds";
import { framesOf, measureDir, readPieces, readPlaces, type Stage, trackPieces } from "./store";

export interface MeasureInput {
    url: string;
    groups: readonly MeasureGroup[];
    fromSec?: number;
    toSec?: number;
    /** Percent of the time that may be worked. */
    maxLoad?: number;
    signal?: AbortSignal;
}

export interface MeasureDeps {
    open(url: string, signal?: AbortSignal): Promise<Recording>;
    native: NativeMeasure;
    signals: readonly ClipSignal[];
    /** The signals of the games that this recording shows; they come on top of `signals`. */
    games?(recording: Recording, signal?: AbortSignal): Promise<readonly ClipSignal[]>;
}

export const LIVE_MEASURE: MeasureDeps = {
    open: openRecording,
    native: measureWithApp,
    signals: SIGNALS,
    games: async ({ url, channel, durationSec }, signal) => {
        const chapters = await recordingChapters({ url, channel, durationSec, signal });
        noteChapters(vodKey(vodSourceOf(url)), chapters ?? []);
        return gameSignals(chapters);
    },
};

async function withGames(recording: Recording, deps: MeasureDeps, signal?: AbortSignal): Promise<MeasureDeps> {
    const games = await deps.games?.(recording, signal);
    // A signal of the list that knows the game now stands in for the one that did not.
    const others = deps.signals.filter((signal) => !games?.some(({ id }) => id === signal.id));
    return games ? { ...deps, signals: [...others, ...games] } : deps;
}

const zonesOf = (signals: readonly ClipSignal[]): ScreenZone[] => [
    ...new Map(signals.flatMap((signal) => signal.zones).map((zone) => [zone.id, zone])).values(),
];

const soundsOf = (signals: readonly ClipSignal[]): KnownSound[] => [
    ...new Map(signals.flatMap((signal) => signal.sounds).map((sound) => [sound.id, sound])).values(),
];

const rangeOf = (recording: Recording, { fromSec, toSec }: Pick<MeasureInput, "fromSec" | "toSec">) => ({
    fromSec: Math.max(0, fromSec ?? 0),
    toSec: Math.min(recording.durationSec, toSec ?? recording.durationSec),
});

/** What is left to read, how long it takes and how much it loads. It reads the list of the site and nothing else. */
export async function planMeasure(input: MeasureInput, deps: MeasureDeps = LIVE_MEASURE): Promise<MeasurePlan> {
    const recording = await deps.open(input.url, input.signal);
    return planFor(recording, input, await withGames(recording, deps, input.signal));
}

function planFor(recording: Recording, input: MeasureInput, deps: MeasureDeps): MeasurePlan {
    const range = rangeOf(recording, input);
    const context = {
        dir: measureDir(recording.id),
        ...range,
        zones: zonesOf(deps.signals),
        sounds: soundsOf(deps.signals),
        readsWords: input.groups.includes("game"),
    };
    const left = new Map<Stage, number>();

    const secondsLeft = (stage: Stage): number => {
        switch (stage) {
            case "close":
                return readPieces(context.dir, "close").length > 0 ? 0 : range.toSec - range.fromSec;
            case "read":
                return briefSecondsLeft(context);
            default:
                return openChunks(context, stage).reduce((sum, chunk) => sum + chunk.toSec - chunk.fromSec, 0);
        }
    };

    for (const stage of stagesFor(input.groups)) {
        left.set(stage, secondsLeft(stage));
    }

    return planOf({ left, speeds: readSpeeds(FIRST_GUESS), maxLoad: input.maxLoad ?? 100 });
}

/** The signals of a recording from what is saved of it. It loads nothing. */
export function computeSignals(
    recording: { id: string; durationSec: number; channel: string },
    signals: readonly ClipSignal[] = SIGNALS
): MeasuredSignal[] {
    const dir = measureDir(recording.id);
    const pieces = trackPieces(dir);
    const sparse = framesOf(dir, "look");
    const close = framesOf(dir, "close");
    const frames = [...sparse, ...close].sort((a, b) => a.atSec - b.atSec);
    const chat = join(clipsDir("vods", recording.id), "chat.jsonl");
    const streamer = slugOf(recording.channel);
    const events = readChatEvents(chat, matcherFor(streamer));
    return measureSignals(signals, {
        durationSec: recording.durationSec,
        tracks: pieces.length > 0 ? new Tracks(recording.durationSec, pieces) : null,
        picture:
            frames.length > 0
                ? new PictureTrack({ frames, sparse, homes: readPlaces(dir)?.homes, texts: framesOf(dir, "read") })
                : null,
        words: null,
        // The reader dates every message earlier; a signal measures the delay of this chat itself.
        chat: events.length > 0 ? events.map((event) => ({ ...event, atSec: event.atSec + CHAT_DELAY_SEC })) : null,
        viewers: savedViewerClips(clipsDir("vods", recording.id)),
        clipPhrases: clipPhrasesFor(streamer),
    });
}

export interface MeasureProgress {
    stage: Stage;
    /** 0..1 of the whole run, by the estimate. */
    fraction: number;
}

interface MeasureRun extends MeasureInput, Pick<HeavyTurnOptions, "onWait"> {
    onProgress?: (progress: MeasureProgress) => void;
}

/**
 * Reads what is missing of a recording and answers its signals. It waits for other heavy work before it loads anything,
 * so a long wait costs nothing; a run that was stopped goes on behind the last piece that it saved.
 */
export function measureRecording(
    input: MeasureRun,
    deps: MeasureDeps = LIVE_MEASURE
): Promise<{ file: SignalsFile; signals: MeasuredSignal[] }> {
    const { signal, onWait } = input;
    return heavyTurn("Clips reads a whole recording", () => measureNow(input, deps), { signal, onWait });
}

async function measureNow(
    input: MeasureRun,
    deps: MeasureDeps
): Promise<{ file: SignalsFile; signals: MeasuredSignal[] }> {
    const { signal, onProgress } = input;
    const recording = await deps.open(input.url, signal);
    const own = await withGames(recording, deps, signal);
    const plan = planFor(recording, input, own);
    const stages = new Set(stagesFor(input.groups));
    const read = new Map<Stage, number>();
    const context: PassContext = {
        recording,
        dir: measureDir(recording.id),
        tmp: join(measureDir(recording.id), "parts"),
        ...rangeOf(recording, input),
        maxLoad: input.maxLoad ?? 100,
        zones: zonesOf(own.signals),
        sounds: soundsOf(own.signals),
        readsWords: input.groups.includes("game"),
        native: deps.native,
        signal,
        onRead(stage, sec) {
            read.set(stage, (read.get(stage) ?? 0) + sec);
            const done = plan.stages.reduce(
                (sum, item) => sum + item.seconds * Math.min(1, (read.get(item.stage) ?? 0) / item.leftSec),
                0
            );
            onProgress?.({ stage, fraction: plan.seconds > 0 ? done / plan.seconds : 1 });
        },
    };

    // Only one run at a time has the turn, so what lies here is from one that was killed: up to some hundred megabytes.
    if (existsSync(context.tmp)) {
        discardParts(context.tmp);
    }

    await listenAndGlance(context, stages);

    if (stages.has("look")) {
        await lookEveryTenSeconds(context);
    }

    if (stages.has("read")) {
        await readBriefTexts(context, () => computeSignals(recording, own.signals));
    }

    if (stages.has("close")) {
        const found = computeSignals(recording, own.signals);
        await lookClosely(context, closeStretches(found, context));
    }

    const signals = computeSignals(recording, own.signals);
    const { id, url, title, channel, durationSec } = recording;
    return { file: saveSignals({ id, url, title, channel, durationSec }, input.groups, signals), signals };
}
