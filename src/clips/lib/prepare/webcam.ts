import { onClip } from "../clip-line";
import { savedClip } from "../cut";
import { type Box, type FactsFile, factsOf, readSavedFacts, saveFacts } from "../facts";
import { SCENE_SENSOR, scenesAgain } from "../scenes/find-scenes";
import { readStreamerMemory, type StreamerMemory } from "../streamer-memory";
import { isRefused } from "../webcam";
import { windowsOf } from "../webcam-window";
import type { PrepareFile } from "./state";

function factsOfSource({ clips }: PrepareFile) {
    return clips.flatMap(({ clipId, steps }) => {
        const clip = clipId ? savedClip(clipId) : null;
        const facts = clip ? readSavedFacts(clip.movie) : undefined;
        return facts ? [{ facts, isOpen: steps.propose.state !== "done" }] : [];
    });
}

const memoryOf = ({ source }: PrepareFile): StreamerMemory | null =>
    source.streamer ? readStreamerMemory(source.streamer) : null;

/** Where the clips of this source show the webcam, and where a person said that this streamer's stands. */
function windowsOfSource(file: PrepareFile): Box[] {
    const memory = memoryOf(file);
    const seen = windowsOf(factsOfSource(file).map((item) => item.facts)).filter((box) => !isRefused(box, memory));
    return [...seen, ...(memory?.webcamBox ? [memory.webcamBox] : [])];
}

/** The one that the next clip is looked at with first. */
export const windowOfSource = (file: PrepareFile): Box | null => windowsOfSource(file)[0] ?? null;

/** A stretch whose camera is less sure than this gets a second look, with the windows of the other clips. */
const UNSURE = 0.6;

const isUnsure = (facts: FactsFile) =>
    facts.sensors.some(({ id }) => id === SCENE_SENSOR.id) &&
    factsOf(facts, "scene").some(({ camera, sure }) => camera === null || sure < UNSURE);

/** Looks again at the clips that are not laid out yet and do not show their camera well, when the others know more. */
export async function shareWindow(file: PrepareFile, signal?: AbortSignal): Promise<void> {
    const known = windowsOfSource(file);

    for (const { facts, isOpen } of factsOfSource(file)) {
        if (isOpen && known.length > 0 && isUnsure(facts)) {
            const seen = await scenesAgain(facts, { known, refused: memoryOf(file)?.notWebcam, signal });
            await onClip(facts.movie, async () => {
                // What a person said about the camera in the meantime counts more.
                if (Bun.deepEquals(readSavedFacts(facts.movie), facts)) {
                    saveFacts(seen);
                }
            });
        }
    }
}
