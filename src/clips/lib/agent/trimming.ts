import { editPathOf, openProject, readUndoJournal } from "@app/recorder/lib/edit";
import { type Clip, readClip } from "../clip";
import { trimClip, trimOps, trimState } from "../trim";
import { type Changed, type ChangeOptions, makeChange, withOps } from "./change";
import { lengthOf } from "./clock";
import { keepLastState } from "./last-state";

const round = (value: number) => Math.round(value * 100) / 100;

/** Loads more of the recording for the new ends. Afterwards the clip counts its seconds from the new first one. */
async function loadMore(clipId: string, did: string, wanted: { fromSec: number; toSec: number }): Promise<Changed> {
    const { clip, shiftedSec } = await trimClip(clipId, wanted);
    const { fromSec, toSec } = await trimState(clip);
    // The clip as it was, already in the new seconds: the older state on the disk counts in the old ones.
    const before = readUndoJournal(editPathOf(clip.movie)).steps.at(-1)?.before;

    if (before) {
        keepLastState(clip.id, did, before);
    }

    const moved = round(shiftedSec);
    return {
        did,
        changed: [
            `loaded more of the recording: the clip now plays ${round(fromSec)} to ${round(toSec)} s`,
            ...(moved > 0
                ? [`every second of this clip moved by ${moved}: what was at 5 is at ${round(5 + moved)} now`]
                : []),
        ],
        seconds: round(lengthOf((await openProject(clip.movie)).project)),
        lookAt: { from: round(fromSec), to: round(toSec) },
        warnings: ["Nobody looked at the new seconds yet: run scan(), so that faces and sounds are known there"],
    };
}

/** The first and the last second of a clip, also outside of what is loaded. */
export async function trimTo({
    clipId,
    range,
    options = {},
    refresh,
}: {
    clipId: string;
    range: { from?: number; to?: number };
    options?: ChangeOptions;
    /** Works the offers out again, because they stand on the edit. */
    refresh: () => Promise<void>;
}): Promise<Changed> {
    const clip: Clip = readClip(clipId);
    const now = await trimState(clip);
    const wanted = { fromSec: range.from ?? now.fromSec, toSec: range.to ?? now.toSec };
    const did = `plays ${round(wanted.fromSec)} to ${round(wanted.toSec)} s`;

    if (wanted.fromSec >= 0 && wanted.toSec <= clip.durationSec + 0.02) {
        return makeChange({
            clip,
            did,
            options,
            preview: async (project) => withOps(trimOps(project, wanted))(project),
            write: async () => {
                await trimClip(clip.id, wanted);
                await refresh();
                return [];
            },
        });
    }

    if (options.dry) {
        throw new Error(
            "Seconds that are not loaded yet cannot be shown first. Trim without dry; undo() takes it back"
        );
    }

    return loadMore(clip.id, did, wanted);
}
