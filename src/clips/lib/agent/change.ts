import { computeEdit, openProject } from "@app/recorder/lib/edit";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { onClip } from "../clip-line";
import { type Proposal, readProposals } from "../proposals";
import { lengthOf, playsAt } from "./clock";
import { differenceOf } from "./diff";
import { keepLastState } from "./last-state";
import { type Still, stillOf } from "./looks";

export interface ChangeOptions {
    /** Also answer a picture of the changed place. */
    still?: boolean;
    /** Show what it would be, and write nothing. */
    dry?: boolean;
    /** Use the controls of an effect that was changed by hand, which writes over that change. */
    replace?: boolean;
}

export interface Changed {
    /** What was asked for. */
    did: string;
    /** Set when nothing was written. */
    dry?: true;
    /** What is different now; "nothing" when the clip is as it was. */
    changed: string[];
    /** The length of the result. */
    seconds: number;
    /** The seconds of the clip where a look is worth it. */
    lookAt?: { from: number; to: number };
    warnings?: string[];
    /** Effects that the director offers now and did not before, and the other way round. */
    offers?: string;
    still?: Still;
}

interface Change {
    clip: Clip;
    did: string;
    options?: ChangeOptions;
    /** The edit as it would be after it. Absent: it cannot be tried first. */
    preview?: (edit: EditProject) => Promise<EditProject>;
    /** Writes it and answers what is worth a warning. */
    write: () => Promise<string[]>;
    signal?: AbortSignal;
}

const round = (value: number) => Math.round(value * 100) / 100;

export const withOps =
    (ops: readonly EditOp[]) =>
    async (project: EditProject): Promise<EditProject> =>
        (await computeEdit({ project, ops: [...ops], fresh: true })).project;

/**
 * The editor warns about each caption in a second that was cut away. After a trim that is nearly every caption, they do
 * no harm there, and they come back when the cut moves out again.
 */
const OF_CUT_TIME = /never shows: that time is cut from the movie/u;
const MOST_NAMES = 6;

/** What the director offers now that it did not before. A change moves the offers, and a mode changes nothing else. */
function offersBetween(before: readonly Proposal[], after: readonly Proposal[]): string | null {
    const open = (list: readonly Proposal[]) =>
        list.filter((item) => item.state === "proposed" && item.ops.length > 0).map((item) => item.id);
    const listed = (word: string, ids: readonly string[]) =>
        ids.length === 0
            ? []
            : [
                  `${word}: ${ids.slice(0, MOST_NAMES).join(", ")}${ids.length > MOST_NAMES ? ` and ${ids.length - MOST_NAMES} more` : ""}`,
              ];
    const [was, is] = [open(before), open(after)];
    const known = new Set(after.filter((item) => item.state !== "proposed").map((item) => item.id));
    // What was just taken out is offered again, and that is no news to whoever took it out.
    const taken = new Set(before.filter((item) => item.state === "accepted").map((item) => item.id));
    const told = [
        ...listed(
            "new",
            is.filter((id) => !was.includes(id) && !taken.has(id))
        ),
        ...listed(
            "gone",
            was.filter((id) => !is.includes(id) && !known.has(id))
        ),
    ];
    return told.length > 0 ? told.join("; ") : null;
}

/** The middle of what changed, or a second near the start when all of it did. */
function bestSecond(after: EditProject, where: { fromSec: number; toSec: number } | null): number {
    const start = Math.min(...after.clips.map((piece) => piece.fromUs)) / 1e6;
    const middle = where ? (where.fromSec + where.toSec) / 2 : start + 1;
    return round(playsAt(after, middle) === null ? start + 0.5 : middle);
}

/** Makes one change of a clip, or only shows it, and says what is different. */
export async function makeChange({ clip, did, options = {}, preview, write, signal }: Change): Promise<Changed> {
    const { dry = false, still = dry } = options;
    const editOf = async () => (await openProject(clip.movie)).project;

    if (dry && !preview) {
        throw new Error(`${did} cannot be tried first. Do it, and undo() takes it back`);
    }

    // Nobody else changes the clip between the two looks, so what is different is what this change did.
    const { answer, after, at } = await onClip(clip.movie, async () => {
        const before = await editOf();
        const offered = readProposals(clip.movie)?.proposals ?? [];
        const warnings = (dry ? [] : await write()).filter((warning) => !OF_CUT_TIME.test(warning));
        const after = dry && preview ? await preview(before) : await editOf();
        const offers = offersBetween(offered, readProposals(clip.movie)?.proposals ?? []);
        const { changes, where } = differenceOf(before, after);
        const answer = {
            did,
            ...(dry ? { dry } : {}),
            changed: changes.length > 0 ? changes : ["nothing in the picture or the sound"],
            seconds: round(lengthOf(after)),
            ...(where ? { lookAt: { from: round(where.fromSec), to: round(where.toSec) } } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
            ...(offers ? { offers } : {}),
        };

        if (!dry && changes.length > 0) {
            keepLastState(clip.id, did, before);
        }

        return { answer, after, at: changes.length > 0 ? bestSecond(after, where) : null };
    });

    return still && at !== null
        ? { ...answer, still: await stillOf({ clip, project: after, atSec: at, isTrial: dry, signal }) }
        : answer;
}
