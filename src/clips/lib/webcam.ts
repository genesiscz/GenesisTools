import { existsSync } from "node:fs";
import type { Clip } from "./clip";
import { faceSecOf } from "./cover";
import { sharedArea } from "./crop";
import { type Box, type FactOf, type FactsFile, factsOf, readSavedFacts, saveFacts } from "./facts";
import { isWebcam } from "./layout";
import { SCENE_SENSOR } from "./scenes/find-scenes";
import { changeStreamerMemory, type StreamerMemory } from "./streamer-memory";

/** A frame drawn by hand is rough; a window with less than this in common stands somewhere else. */
const SAME_WINDOW = 0.5;

type Found = FactOf<"webcam-box">;

const isSame = (a: Box, b: Box) => sharedArea(a, b) >= SAME_WINDOW;

/** A person said before that this window is no webcam. */
export function isRefused(box: Box, memory: StreamerMemory | null): boolean {
    return memory?.notWebcam.some((other) => isSame(other, box)) ?? false;
}

/** The window that stands there longest and clearest. A wrong hit in one dark scene is as sharp, and it is short. */
function clearest(facts: FactsFile): Found | undefined {
    const windows = factsOf(facts, "webcam-box").filter(isWebcam);
    const weight = (window: Found) =>
        windows
            .filter((other) => isSame(other.box, window.box))
            .reduce((sum, { fromSec, toSec, score }) => sum + (toSec - fromSec) * score, 0);
    return windows.sort((a, b) => weight(b) - weight(a) || b.toSec - b.fromSec - (a.toSec - a.fromSec))[0];
}

export interface WebcamSeen {
    clipId: string;
    movie: string;
    atSec: number;
    box: Box | null;
}

/** How many clips are opened to find one that shows his camera. */
const MOST_LOOKS = 8;

/** A second of his newest clip that shows a camera, else of the newest one at all: the picture for "Is this his camera?". */
export function webcamSeen(clips: readonly Clip[], memory: StreamerMemory): WebcamSeen | null {
    const when = ({ source, createdAt }: Clip) => source?.startedAt ?? createdAt;
    const newest = [...clips].sort((a, b) => when(b).localeCompare(when(a))).filter(({ movie }) => existsSync(movie));
    let first: WebcamSeen | null = null;

    for (const { id, movie, durationSec } of newest.slice(0, MOST_LOOKS)) {
        const facts = readSavedFacts(movie);
        const found = facts && clearest(facts);
        const seen = { clipId: id, movie };

        if (found && !isRefused(found.box, memory)) {
            return { ...seen, atSec: faceSecOf(movie, facts) ?? (found.fromSec + found.toSec) / 2, box: found.box };
        }

        first ??= { ...seen, atSec: durationSec / 2, box: null };
    }

    return first;
}

/** The window to ask a person about: one that this streamer's memory neither knows nor refused. */
export function newWebcam(facts: FactsFile, memory: StreamerMemory): Found | null {
    const found = clearest(facts);
    const isKnown = found && memory.webcamBox && isSame(found.box, memory.webcamBox);
    return found && !isKnown && !isRefused(found.box, memory) ? found : null;
}

export interface WebcamAnswer {
    streamer: string;
    /** Where the webcam stands; null: the window of the clip is none, or without a clip, forget every answer. */
    box: Box | null;
    /** The clip whose scan asked, so that its facts say the same as the person. */
    movie: string | null;
}

export interface WebcamSaid {
    memory: StreamerMemory;
    rescan: boolean;
    /** The facts of the clip say something else now, so its layout must be worked out again. */
    corrected: boolean;
}

/**
 * Saves the answer for every later clip and puts it into the facts of the clip that asked. `rescan` is true when the
 * person pointed at another place: the clip has to be looked at again then, with that place in mind.
 */
export function answerWebcam({ streamer, box, movie }: WebcamAnswer): WebcamSaid {
    if (!box && !movie) {
        const memory = changeStreamerMemory(streamer, () => ({ webcamBox: null, notWebcam: [] }));
        return { memory, rescan: false, corrected: false };
    }

    const facts = movie ? readSavedFacts(movie) : undefined;
    const found = facts ? clearest(facts)?.box : undefined;
    const isRight = Boolean(box && found && isSame(box, found));
    const answered = changeStreamerMemory(streamer, (memory) => {
        const saved = memory.webcamBox;
        const refused = memory.notWebcam.filter((other) => !(box && isSame(other, box)));
        return {
            webcamBox: box ?? (saved && found && !isSame(saved, found) ? saved : null),
            notWebcam: found && !isRight && !isRefused(found, memory) ? [...refused, found] : refused,
        };
    });

    if (!facts || !found) {
        return { memory: answered, rescan: Boolean(facts && box) && forgetScenes(facts), corrected: false };
    }

    if (box && !isRight) {
        return { memory: answered, rescan: forgetScenes(facts), corrected: false };
    }

    saveFacts({
        ...facts,
        facts: facts.facts.flatMap((fact) => {
            if (fact.kind === "scene" && fact.camera && isSame(fact.camera, found)) {
                return [{ ...fact, camera: box }];
            }

            if (fact.kind !== "webcam-box" || !isSame(fact.box, found)) {
                return [fact];
            }

            return box ? [{ ...fact, box }] : [];
        }),
    });
    return { memory: answered, rescan: false, corrected: !isRight };
}

/** The next scan looks for the scenes again, and for nothing else. */
function forgetScenes(facts: FactsFile | undefined): boolean {
    if (!facts) {
        return false;
    }

    saveFacts({ ...facts, sensors: facts.sensors.filter((sensor) => sensor.id !== SCENE_SENSOR.id) });
    return true;
}
