import { timeToUs } from "@genesiscz/utils/recording-editor/plan";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";

/** Moved or resized in the editor it is still the same item; this far away it is another one. */
const NEAR_US = 1_500_000;

/** The arrow, box or circle that an operation drew, also when it was moved a little. */
export function shapesOf(op: Extract<EditOp, { op: "shape" }>, edit: EditProject): string[] {
    const atUs = timeToUs(op.from);
    return (edit.shapes ?? [])
        .filter((shape) => shape.kind === op.kind && Math.abs(shape.startUs - atUs) < NEAR_US)
        .map((shape) => shape.id);
}

/** The layers that an operation added, by the name it gave them. */
export function layersOf(op: Extract<EditOp, { op: "layerAdd" }>, edit: EditProject): string[] {
    return (edit.layers?.media ?? [])
        .filter((layer) => layer.source === op.source && layer.name === op.name)
        .map((layer) => layer.id);
}

/** Whether one operation can still be seen in the edit, or undefined when it says nothing (a setting). */
function traceOf(op: EditOp, edit: EditProject): boolean | undefined {
    switch (op.op) {
        case "text": {
            const atUs = timeToUs(op.from);
            return (edit.texts ?? []).some((note) => note.text === op.text && Math.abs(note.startUs - atUs) < NEAR_US);
        }
        case "zoom": {
            const fromUs = timeToUs(op.from);
            const toUs = timeToUs(op.to);
            return edit.zooms.some(
                (zoom) =>
                    (zoom.target ?? "picture") === (op.target ?? "picture") &&
                    zoom.startUs < toUs &&
                    zoom.endUs > fromUs
            );
        }
        case "redact": {
            const fromUs = timeToUs(op.from);
            return (edit.redactions ?? []).some(
                (part) => part.label === op.label && Math.abs(part.startUs - fromUs) < NEAR_US
            );
        }
        case "introCard":
            return Boolean(edit.cards?.intro);
        case "layerAdd":
            return layersOf(op, edit).length > 0;
        case "shape":
            return shapesOf(op, edit).length > 0;
        case "speed": {
            if (op.factor === 1) {
                return teaserClips(op, edit).length > 0;
            }

            const fromUs = timeToUs(op.from);
            const toUs = timeToUs(op.to);
            return edit.clips.some((clip) => clip.speed !== 1 && clip.fromUs < toUs && clip.toUs > fromUs);
        }
        case "audioLane":
            return op.file
                ? (edit.audio.lanes ?? []).some((lane) => lane.id === op.id && lane.file === op.file)
                : undefined;
        case "audioMute": {
            const fromUs = timeToUs(op.from);
            return (edit.audio.lanes ?? []).some(
                (lane) =>
                    lane.id === op.id && (lane.mutedRanges ?? []).some((part) => Math.abs(part.startUs - fromUs) < 1000)
            );
        }
        case "voiceover": {
            const atUs = timeToUs(op.at ?? 0);
            return (edit.audio.voiceovers ?? []).some(
                (clip) => clip.file === op.file && Math.abs(clip.atUs - atUs) < NEAR_US
            );
        }
        case "music":
            return op.startMs === undefined ? undefined : edit.audio.music?.startMs === op.startMs;
        case "cut": {
            const middleUs = (timeToUs(op.from) + timeToUs(op.to)) / 2;
            return !edit.clips.some((clip) => clip.fromUs < middleUs && clip.toUs > middleUs);
        }
        case "frame":
            // The whole-picture layout is only a frame, so its fit is what shows that it is still there.
            if (op.fit === "contain") {
                // The editor drops the default fit, so a frame without one is a contained picture.
                return edit.frame?.aspect === op.aspect && (edit.frame?.fit ?? "contain") === "contain";
            }

            return op.layout?.focusTrack ? Boolean(edit.frame?.layout?.focusTrack) : undefined;
        default:
            return undefined;
    }
}

/** The clips that play a later part of the movie once more at the start, for an operation that asked for that. */
export function teaserClips(op: EditOp, edit: EditProject): string[] {
    if (op.op !== "speed" || op.factor !== 1 || op.replayAt === undefined) {
        return [];
    }

    const fromUs = timeToUs(op.from);
    const toUs = timeToUs(op.to);
    return edit.clips
        .filter(
            (clip, index) =>
                clip.fromUs >= fromUs - 1000 &&
                clip.toUs <= toUs + 1000 &&
                edit.clips.slice(index + 1).some((later) => later.fromUs < clip.toUs && later.toUs > clip.fromUs)
        )
        .map((clip) => clip.id);
}

/** Whether nothing of the operations is missing in the edit. Two versions of a proposal can share a layer. */
export function leavesWholeTrace(ops: readonly EditOp[], edit: EditProject): boolean {
    return leavesTrace(ops, edit) && ops.every((op) => traceOf(op, edit) !== false);
}

export function leavesTrace(ops: readonly EditOp[], edit: EditProject): boolean {
    return ops.some((op) => traceOf(op, edit) === true);
}
