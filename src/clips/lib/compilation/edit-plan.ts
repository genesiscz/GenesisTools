import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { knownClip, readClip } from "../clip";
import { nameOfId } from "../clip-name";
import { layPlan } from "./build";
import { firstCaptions, hasCaptionStyle } from "./captions";
import { headPicture } from "./cards";
import { applyChange, type ChangeFacts, type PlanChange } from "./change";
import { faceNow } from "./face-now";
import { hasNoteStyle, hasTransition } from "./looks";
import { videoCaptionsWin } from "./open-face";
import { movieSecond } from "./parts";
import { changePlan, newCompilation, readCompilation, redoPlan, undoPlan } from "./store";
import { type Compilation, FIRST_DEFAULTS } from "./types";

/** The clock of the clip as it plays, as the clock of its movie. Only a drag of its ends asks for it. */
async function clocksFor(compilation: Compilation, change: PlanChange): Promise<ChangeFacts["toMovie"]> {
    const { entries, format } = compilation;
    const entry = change.op === "trim" ? entries.find(({ id }) => id === change.entry) : undefined;
    const clip = change.op === "trim" && change.trim && change.clock === "played" && entry && knownClip(entry.clipId);
    const edit = clip && entry ? (await faceNow(clip, formatNamed(format), { plan: compilation, entry })).edit : null;
    return (_clipId, trim) =>
        edit
            ? { fromSec: movieSecond(edit, trim.fromSec, "start"), toSec: movieSecond(edit, trim.toSec, "end") }
            : trim;
}

/** Its movie is only a draft, so a video inside a video would go out small and soft. */
function refuseWhole(clipIds: readonly string[]): void {
    const whole = clipIds.find((clipId) => readClip(clipId).origin?.kind === "compilation");

    if (whole) {
        throw new Error(`${nameOfId(whole)} is a video of many clips. Add its clips instead`);
    }
}

/** Starts a video from clips that are there, in this order. */
export function startCompilation(wanted: { title?: string; format: string; clipIds?: readonly string[] }): Compilation {
    const { clipIds = [] } = wanted;
    refuseWhole(clipIds);
    const isCzech = clipIds.some((clipId) => /^(cs|sk)/u.test(knownClip(clipId)?.language ?? ""));
    const { note } = FIRST_DEFAULTS;
    const lines = note.lines.map((line) => (isCzech ? line.replace(/^clip:/u, "klip:") : line));
    return newCompilation({
        ...wanted,
        defaults: { ...FIRST_DEFAULTS, note: { ...note, lines }, captions: firstCaptions() },
    });
}

/** One change of the plan, laid over the movie that is there. */
export async function changeCompilation(id: string, change: PlanChange): Promise<Compilation> {
    if (change.op === "add") {
        refuseWhole(change.clipIds);
    }

    const facts: ChangeFacts = {
        clipName: nameOfId,
        ...{ hasNoteStyle, hasTransition, hasCaptionStyle },
        hasHead: (clipId) => headPicture(clipId) !== null,
        toMovie: await clocksFor(readCompilation(id), change),
    };
    const { say } = applyChange(readCompilation(id), change, facts);
    // The plan is read again under its lock, so two changes at once are both in it.
    const next = changePlan(id, { say, change: (now) => applyChange(now, change, facts).plan });

    if (change.op === "captions" && change.captions) {
        await videoCaptionsWin(next, change.entry);
    }

    await layPlan(id);
    return next;
}

export async function undoCompilation(id: string): Promise<Compilation> {
    const now = undoPlan(id);
    await layPlan(id);
    return now;
}

export async function redoCompilation(id: string): Promise<Compilation> {
    const now = redoPlan(id);
    await layPlan(id);
    return now;
}
