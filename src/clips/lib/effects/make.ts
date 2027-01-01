import { CLIP_SPEED } from "@genesiscz/utils/recording-editor/plan";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { Proposal } from "../proposals";

/** Times in an edit are read by people too, so they carry milliseconds and nothing finer. */
export const sec = (value: number) => Math.round(Math.max(0, value) * 1000) / 1000;

/** The same moment of the same effect keeps its id, so a second scan does not make a new proposal of it. */
export function proposalId(effect: string, atSec: number): string {
    return `${effect}-${Math.round(atSec * 10)}`;
}

export function proposalOf(parts: Omit<Proposal, "id" | "state">): Proposal {
    return {
        ...parts,
        atSec: sec(parts.atSec),
        toSec: sec(parts.toSec),
        ...(parts.momentSec === undefined ? {} : { momentSec: sec(parts.momentSec) }),
        score: Math.round(parts.score * 1000) / 1000,
        id: proposalId(parts.effect, parts.momentSec ?? parts.atSec),
        state: "proposed",
    };
}

/** The shortest clip that the editor keeps: a frame of a 60 fps movie. */
const FRAME_SEC = 1 / 60 + 0.000001;
const micro = (value: number) => Math.round(value * 1e6) / 1e6;

/**
 * One frame that stands for `holdSec`. The time lies on a frame of a 60 fps movie, so that the whole stretch
 * shows the same one. The editor plays no sound that slow, so the voice stops with the picture.
 */
export function frozenFrame(atSec: number, holdSec: number): { from: number; to: number; op: EditOp } {
    const from = micro(Math.round(atSec * 60) / 60 + 0.0001);
    // The slowest speed holds one frame for 0.8 s. For longer the next ones join, and nobody sees that small step.
    const frames = Math.max(1, Math.ceil((holdSec * CLIP_SPEED.min) / FRAME_SEC - 0.001));
    const to = micro(from + frames * FRAME_SEC);
    const factor = Math.max(CLIP_SPEED.min, (to - from) / holdSec);
    return { from, to, op: { op: "speed", from, to, factor: Math.round(factor * 1e5) / 1e5 } };
}
