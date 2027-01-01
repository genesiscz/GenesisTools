import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { exportsOf } from "../clip-exports";
import { nameOf } from "../clip-name";
import { readFacts } from "../facts";
import { isHeard } from "../heard-words";
import { type Proposal, readProposals } from "../proposals";
import { trimState } from "../trim";
import { drawnTexts } from "./checks/evidence";
import { musicSec, musicSentence } from "./checks/time-rules";
import { keptText, lengthOf } from "./clock";
import { isWholeClip, timeOf, titleOf, writtenBy } from "./on-screen";
import { spokenLines } from "./spoken";

const round = (value: number) => Math.round(value * 100) / 100;

export interface EffectRow {
    id: string;
    what: string;
    from: number;
    to: number;
    state: "in the clip" | "offered" | "dropped" | "warning";
    why: string;
    score: number;
    versions?: string[];
}

function stateOf(item: Proposal): EffectRow["state"] {
    if (item.state === "accepted") {
        return "in the clip";
    }

    return item.state === "dropped" ? "dropped" : item.ops.length === 0 ? "warning" : "offered";
}

export const effectRow = (item: Proposal): EffectRow => ({
    id: item.id,
    what: titleOf(item.effect),
    from: round(item.atSec),
    to: round(item.toSec),
    state: stateOf(item),
    why: item.reason,
    score: round(item.score),
    ...(item.variants ? { versions: item.variants.map((version) => `${item.id}:${version.id}`) } : {}),
});

/** What the clip is and what is in it, in a few lines. */
export async function describeClip(clip: Clip, project: EditProject) {
    const proposals = readProposals(clip.movie)?.proposals ?? [];
    const taken = proposals.filter((item) => item.state === "accepted");
    const open = proposals.filter((item) => item.state === "proposed");
    const lines = spokenLines(clip.movie, project);
    const drawn = drawnTexts(project);
    const written = writtenBy(taken);
    const own = drawn.filter(({ note }) => !written.has(note.text));
    const parts = taken.filter((item) => !isWholeClip(item, project));
    const away = parts.filter((item) => !timeOf(item, project)).map((item) => item.id);
    const music = musicSec({ facts: readFacts(clip.movie) ?? null, project });
    const { beforeSec, afterSec } = await trimState(clip);
    return {
        id: clip.id,
        title: nameOf(clip),
        streamer: clip.streamer,
        from: clip.source.url ? `${clip.source.url} at ${round(clip.source.fromSec)} s` : clip.source.site,
        seconds: { clip: round(clip.durationSec), result: round(lengthOf(project)) },
        plays: keptText(project),
        /** How much more the recording has on each side; trim() loads it. */
        more: { before: round(beforeSec), after: round(afterSec) },
        pieces: project.clips.map((piece) => ({
            id: piece.id,
            from: round(piece.fromUs / 1e6),
            to: round(piece.toUs / 1e6),
            ...(piece.speed === 1 ? {} : { speed: piece.speed }),
        })),
        wholeClip: taken
            .filter((item) => isWholeClip(item, project))
            .map((item) => `${item.id}: ${titleOf(item.effect)}`),
        effects: parts.flatMap((item) => {
            const time = timeOf(item, project);
            return time ? [`${item.id}: ${titleOf(item.effect)}, ${time}`] : [];
        }),
        ...(away.length > 0 ? { inSecondsCutAway: away } : {}),
        texts: own.map(({ note, box }) => ({
            id: note.id,
            text: note.text,
            from: round(note.startUs / 1e6),
            to: round(note.endUs / 1e6),
            place: `${round(box.x)} to ${round(box.x + box.width)} across, ${round(box.y)} to ${round(box.y + box.height)} down`,
        })),
        ...(drawn.length > own.length ? { textsOfEffects: drawn.length - own.length } : {}),
        offers: open.filter((item) => item.ops.length > 0).length,
        warnings: open
            .filter((item) => item.ops.length === 0)
            .flatMap((item) => {
                if (item.effect !== "music-warning" || music === null) {
                    return timeOf(item, project) ? [item.reason] : [];
                }

                return music >= 1 ? [musicSentence(music, project)] : [];
            }),
        words: lines
            ? `${lines.length} lines${isHeard(clip.movie) ? ", heard by a model and not checked" : ""}`
            : "none: the source has no captions, and a transcription needs the owner's yes",
        scanned: readFacts(clip.movie) !== undefined,
        exports: exportsOf(clip.id),
    };
}
