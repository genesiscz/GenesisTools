import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { knownClip, movieGone } from "../clip";
import { decideClip, decisionOf, PERSON } from "../clip-decision";
import { nameOf } from "../clip-name";
import type { Actor } from "../decision";
import { clipDir, transcriptPathFor } from "../paths";
import { isTouched } from "./draft-mark";
import {
    type DraftFile,
    type DraftRow,
    isReadyClip,
    listPrepareFiles,
    madeClips,
    type PreparedClip,
    type PrepareFile,
    readDraft,
} from "./state";

/** The clip was rendered in full size at least once. */
function isExported(clipId: string): boolean {
    const dir = join(clipDir(clipId), "exports");
    return existsSync(dir) && readdirSync(dir).some((name) => name.endsWith(".mp4") && !name.startsWith("."));
}

function rowOf(file: PrepareFile, moment: PreparedClip, rank: number, isReady: boolean): DraftRow | null {
    const clip = moment.clipId ? knownClip(moment.clipId) : null;
    const draft = clip ? readDraft(clip.id) : undefined;

    if (!clip || !draft) {
        return null;
    }

    const gone = movieGone(clip);
    const decided = decisionOf(clip)?.is;
    const state = decided === "kept" ? "picked" : (decided ?? "draft");
    return {
        clipId: clip.id,
        sourceId: file.source.id,
        // Publish makes the finished movie to look at the post, so a movie alone says nothing about a person's choice.
        state: state === "picked" && isExported(clip.id) ? "exported" : state,
        rank,
        // A title made of words that a model only heard can be about something that nobody said.
        title: nameOf(clip),
        streamer: clip.streamer,
        durationSec: clip.durationSec,
        fromSec: clip.source.fromSec,
        score: moment.score,
        reasons: moment.reasons,
        notes: gone ? [gone, ...draft.notes] : draft.notes,
        words: existsSync(transcriptPathFor(clip.movie)),
        ready: !gone && isReady,
        touched: !gone && isTouched(draft, clip.movie),
        preview: draft.preview && existsSync(draft.preview) ? draft.preview : null,
        poster: draft.poster && existsSync(draft.poster) ? draft.poster : null,
        quality: draft.quality,
        createdAt: draft.preparedAt,
    };
}

/** Every prepared clip once, the newest source first and in it the best clip first. */
export function draftRows(): DraftRow[] {
    const files = listPrepareFiles();
    const made = madeClips(files);
    const seen = new Set<string>();
    // A clip that was made ready alone has a file of its own, and its place is still the one in its recording.
    const placed = [
        ...files.filter(({ source }) => source.kind !== "clip"),
        ...files.filter(({ source }) => source.kind === "clip"),
    ];
    return placed.flatMap((file) =>
        file.clips.flatMap((moment, index) => {
            const { clipId } = moment;

            if (!clipId || seen.has(clipId)) {
                return [];
            }

            seen.add(clipId);
            return rowOf(file, moment, index + 1, isReadyClip(made.get(clipId)?.moment ?? moment)) ?? [];
        })
    );
}

/** Notes what a person decided about a prepared clip. No file of the clip is deleted. */
export function setDraftState(clipId: string, state: DraftFile["state"], by: Actor = PERSON): DraftRow {
    if (!readDraft(clipId)) {
        throw new Error(`${clipId} is not a prepared clip`);
    }

    decideClip(clipId, state === "draft" ? null : state === "picked" ? "kept" : "dropped", by);
    const row = draftRows().find((item) => item.clipId === clipId);

    if (!row) {
        throw new Error(`${clipId} is in no prepared source any more`);
    }

    return row;
}
