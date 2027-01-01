import { existsSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { readClip } from "../clip";
import { EFFECTS } from "../director";
import { type Box, factsOf, readFacts } from "../facts";
import { isHeard } from "../heard-words";
import { transcriptPathFor } from "../paths";
import { plainError } from "../plain-error";
import type { Proposal, ProposalsFile } from "../proposals";
import { readStreamerMemory } from "../streamer-memory";
import { linesOf } from "../titles";
import { editMark, isTouched } from "./draft-mark";
import type { PrepareDeps, StepContext } from "./live";
import {
    type ClipStep,
    changeDraft,
    type DraftFile,
    type PreparedClip,
    type PreparedSource,
    readDraft,
    type StepState,
    saveDraft,
} from "./state";
import { isDraftBase, worthTaking } from "./taste";

const { log } = logger.scoped("clips-prepare");

export interface StepInput {
    moment: PreparedClip;
    source: PreparedSource;
    deps: PrepareDeps;
    context: StepContext;
    webcamBox: Box | null;
}

type StepAnswer = Pick<StepState, "state" | "message"> & { clipId?: string };

const done = (message: string | null = null): StepAnswer => ({ state: "done", message });
const skipped = (message: string): StepAnswer => ({ state: "skipped", message });
const HEARD =
    "A model on this Mac heard the words, and some can be wrong. Read them, then accept the captions and a hook";
const PERSON = "You changed this clip, so it stays as it is";

function draftOf({ moment }: StepInput): DraftFile {
    const draft = moment.clipId ? readDraft(moment.clipId) : undefined;

    if (!draft) {
        throw new Error("The clip's folder is gone");
    }

    return draft;
}

const drawn = (file: ProposalsFile, wanted: (proposal: Proposal) => boolean) =>
    file.proposals.filter((item) => item.state === "proposed" && item.ops.length > 0 && wanted(item));

/** Takes proposals as one change. When the editor refuses them together, each one is tried alone. */
async function take(
    deps: PrepareDeps,
    movie: string,
    proposals: readonly Proposal[],
    words: boolean
): Promise<string[]> {
    const ids = proposals.map((item) => item.id);

    if (ids.length === 0) {
        return [];
    }

    try {
        await deps.accept(movie, ids, words);
        return [];
    } catch (error) {
        log.warn({ error, movie, ids }, "the proposals do not go in together");
    }

    const refused: string[] = [];

    for (const id of ids) {
        try {
            await deps.accept(movie, [id], words);
        } catch (error) {
            const effect = EFFECTS.find((item) => item.id === proposals.find((proposal) => proposal.id === id)?.effect);
            log.warn({ error, movie, id }, "a proposal does not go in");
            refused.push(`"${effect?.title ?? "One effect"}" could not be used. ${plainError(error).say}`);
        }
    }

    return refused;
}

/** Changes the edit only while nobody else did, and remembers how it was left. */
async function change(draft: DraftFile, movie: string, work: () => Promise<string[]>): Promise<string[]> {
    changeDraft(draft.clipId, () => ({ notes: draft.notes, left: null }));
    const notes = await work();
    const left = editMark(movie);
    changeDraft(draft.clipId, (now) => ({ notes: [...new Set([...now.notes, ...notes])], left }));
    return notes;
}

/** The layout and the good part first, because every text and zoom is placed on them; then what the budget of the director lets through. */
export async function acceptDefaults(deps: PrepareDeps, movie: string): Promise<string[]> {
    const heard = isHeard(movie);
    const first = await deps.propose(movie, !heard);
    const layouts = drawn(first, (item) => isDraftBase(item.effect));
    const refused = await take(deps, movie, layouts, !heard);
    const placed = await deps.guard(movie, !heard);
    refused.push(...(await take(deps, movie, worthTaking(placed.proposals, { heard }), !heard)));
    // The rude words that this level hides, each by itself. Without words that somebody has read there is none.
    await deps.hide(movie, !heard);
    const last = await deps.propose(movie, !heard);

    if (heard) {
        // The list that a person sees holds what the words would allow too.
        await deps.propose(movie, true);
    }

    const warnings = last.proposals.filter((item) => item.state === "proposed" && item.ops.length === 0);
    const facts = heard ? readFacts(movie) : undefined;
    const said = facts !== undefined && factsOf(facts, "word").length > 0;
    return [...(said ? [HEARD] : []), ...warnings.map((item) => item.reason), ...refused];
}

export const RUN_STEP: Record<ClipStep, (input: StepInput) => Promise<StepAnswer>> = {
    async cut({ moment, source, deps, context }) {
        const { clip, quality, notes } = await deps.cut(moment, source, context.signal);

        if (!readDraft(clip.id)) {
            saveDraft({
                version: 1,
                clipId: clip.id,
                sourceId: source.id,
                state: "draft",
                notes,
                left: editMark(clip.movie),
                quality,
                preview: null,
                poster: null,
                preparedAt: new Date().toISOString(),
            });
        }

        return { ...done(), clipId: clip.id };
    },
    async scan(input) {
        const { movie } = readClip(draftOf(input).clipId);
        await input.deps.scan(movie, input.webcamBox, input.context);
        return done();
    },
    async propose(input) {
        const draft = draftOf(input);
        const { movie } = readClip(draft.clipId);

        if (isTouched(draft, movie)) {
            return skipped(PERSON);
        }

        // The warnings are read anew: a run with words knows more than the one without.
        await change({ ...draft, notes: draft.notes.filter((note) => !note.startsWith("The cut at")) }, movie, () =>
            acceptDefaults(input.deps, movie)
        );
        return done();
    },
    async titles(input) {
        const draft = draftOf(input);
        const clip = readClip(draft.clipId);

        if (!existsSync(transcriptPathFor(clip.movie))) {
            return skipped("The clip has no words yet");
        }

        if (linesOf(clip.movie, clip.durationSec).length === 0) {
            return skipped("No words could be understood in this clip");
        }

        const touched = isTouched(draft, clip.movie);
        await input.deps.titles(clip, input.context.signal);

        if (touched) {
            return done("The hooks are written; the edit stays as you left it");
        }

        if (isHeard(clip.movie)) {
            await input.deps.propose(clip.movie, true);
            return done("The hooks are written; accept one when its words are right");
        }

        await change(draft, clip.movie, async () => {
            const file = await input.deps.propose(clip.movie, true);
            const hooks = drawn(file, (item) => item.effect === "hook-text");
            return take(input.deps, clip.movie, hooks, true);
        });
        return done();
    },
    async preview(input) {
        const draft = draftOf(input);
        const clip = readClip(draft.clipId);
        const atSec = Math.max(0, input.moment.peakSec - clip.source.fromSec);
        const { movie, poster } = await input.deps.preview(clip, atSec, input.context.signal);
        changeDraft(draft.clipId, () => ({ preview: movie, poster }));
        return done();
    },
    async cutout(input) {
        const clip = readClip(draftOf(input).clipId);

        if (clip.streamer && readStreamerMemory(clip.streamer).cutout === "never") {
            return skipped("You do not want his head on the cards");
        }

        const { verdict, reasons } = await input.deps.cutout(clip.movie, input.context);
        return done(verdict === "show" ? undefined : reasons[0]);
    },
};
