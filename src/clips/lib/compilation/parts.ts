import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { exportInputsOf } from "@app/recorder/lib/edit";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import { mapPool } from "@genesiscz/utils/async";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { clipOutputUs, type EditProject } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import type { Audience } from "../audience/levels";
import { type Clip, knownClip, movieGone } from "../clip";
import { readCacheFile, writeJsonFile } from "../json-file";
import { clipDir } from "../paths";
import { contentOf } from "../studio/made-files";
import type { CaptionState } from "./captions";
import { type Card, cardEntry, cardKey, cardOf } from "./cards";
import type { ClipMusicState } from "./clip-music";
import { faceForPart } from "./face-memory";
import { textBands } from "./note-place";
import { type EntryWords, wordsOf } from "./part-words";
import type { Compilation, Entry, Played, TextBand, Trim } from "./types";

/** Raise it when a part is rendered in another way, so that every part is made anew. */
export const PART_RENDERER = 3;
export const FACE_KINDS = ["own", "derived", "by-hand"] as const;
export type FaceKind = (typeof FACE_KINDS)[number];

/** One entry of the plan as it would be rendered now. Reading it writes nothing. */
export interface PartPlan extends EntryWords {
    entry: Entry;
    clip: Clip | null;
    /** Why it cannot be rendered, or null. */
    gone: string | null;
    face: FaceKind;
    captions: CaptionState;
    music: ClipMusicState;
    /** The intro or the end, which is drawn; null for a clip. */
    card: Card | null;
    /** What is rendered of a clip, already trimmed; null when it is gone, and for a card. */
    edit: EditProject | null;
    plays: Played[];
    texts: TextBand[];
    /** How long the clip plays without the trim, and which part of that the trim leaves. */
    wholeSec: number;
    played: Trim;
    seconds: number;
    key: string;
}

/** The pieces that are left of a clip between two seconds of its movie. */
function trimmed(edit: EditProject, trim: Trim | null): EditProject {
    if (!trim) {
        return edit;
    }

    const [from, to] = [Math.round(trim.fromSec * 1e6), Math.round(trim.toSec * 1e6)];
    const clips = edit.clips.flatMap((piece) => {
        const next = { ...piece, fromUs: Math.max(piece.fromUs, from), toUs: Math.min(piece.toUs, to) };
        return next.toUs > next.fromUs ? [next] : [];
    });
    return { ...edit, clips };
}

/** Only the clip itself: its cards, its bar and its file settings belong to a video that stands alone. */
const asPart = ({ cards: _cards, progress: _progress, export: _export, ...edit }: EditProject): EditProject => ({
    ...edit,
    export: { codec: "h264", maxHeight: 0, output: "" },
});

const playsOf = ({ clips }: Pick<EditProject, "clips">): Played[] =>
    clips.map(({ fromUs, toUs, speed }) => ({ fromSec: fromUs / 1e6, toSec: toUs / 1e6, speed }));
const secondsOf = ({ clips }: Pick<EditProject, "clips">): number =>
    clips.reduce((sum, piece) => sum + clipOutputUs(piece), 0) / 1e6;

/** Of everything that is seen and heard in a part. Two parts with one key are the same file. */
export function partKey({
    movieSha,
    edit,
    trim,
    format,
    lufs,
    files = [],
    renderer = PART_RENDERER,
}: {
    movieSha: string;
    edit: EditProject;
    trim: Trim | null;
    format: string;
    lufs: number;
    /** The content of what the edit plays beside the movie: sounds, pictures. */
    files?: readonly string[];
    renderer?: number;
}): string {
    const { source, revision: _revision, updatedBy: _updatedBy, notes: _notes, ...drawn } = asPart(edit);
    const { video: _video, recording: _recording, ...size } = source;
    return hashOf([movieSha, size, drawn, trim, format, lufs, files, renderer]).slice(0, 24);
}

/** Seconds of a clip as it plays, as seconds of its movie. The end belongs to the piece before it. */
export function movieSecond(edit: Pick<EditProject, "clips">, playedSec: number, edge: "start" | "end"): number {
    let left = Math.max(0, playedSec * 1e6);

    for (const [index, piece] of edit.clips.entries()) {
        const length = clipOutputUs(piece);
        const isLast = index === edit.clips.length - 1;

        if (left < length || (edge === "end" && left === length) || isLast) {
            return Math.min(piece.toUs, piece.fromUs + left * piece.speed) / 1e6;
        }

        left -= length;
    }

    return 0;
}

/** Which part of the played clip a trim leaves, in seconds of the clip as it plays. */
function playedRange(edit: Pick<EditProject, "clips">, trim: Trim | null, wholeSec: number): Trim {
    if (!trim) {
        return { fromSec: 0, toSec: wholeSec };
    }

    let at = 0;
    const seen: Trim[] = [];

    for (const piece of edit.clips) {
        const from = Math.max(piece.fromUs / 1e6, trim.fromSec);
        const to = Math.min(piece.toUs / 1e6, trim.toSec);

        if (to > from) {
            const start = piece.fromUs / 1e6;
            seen.push({ fromSec: at + (from - start) / piece.speed, toSec: at + (to - start) / piece.speed });
        }

        at += clipOutputUs(piece) / 1e6;
    }

    return { fromSec: seen[0]?.fromSec ?? 0, toSec: seen.at(-1)?.toSec ?? 0 };
}

const shaSchema = z.object({ version: z.literal(1), stamp: z.string(), sha: z.string() });

/** The content of a clip's movie. It is read once and remembered beside the clip, because a list of sixty asks for it. */
function movieSha({ id, movie }: Clip): string {
    const path = join(clipDir(id), "content.json");
    const { size, mtimeMs } = statSync(movie);
    const stamp = `${basename(movie)}:${size}:${Math.round(mtimeMs)}`;
    const saved = readCacheFile(path, shaSchema, 1);
    return saved?.stamp === stamp
        ? saved.sha
        : writeJsonFile(path, shaSchema, { version: 1, stamp, sha: contentOf(movie) }).sha;
}

const NOTHING_LEFT = "Nothing of this clip plays between the two ends that were chosen for it.";

/** So many clips are read at once: each one asks ffprobe and waits, and the pages of a video ask for all of them. */
const CLIPS_AT_ONCE = 8;

/** One entry as it would be rendered now. */
async function planEntry(
    compilation: Compilation,
    { entry, said, atLeast }: { entry: Entry; said: EntryWords; atLeast: Audience | undefined }
): Promise<PartPlan> {
    const { loudness } = compilation;
    const format = formatNamed(compilation.format);
    const clip = knownClip(entry.clipId);
    const gone = clip ? movieGone(clip) : "This clip was deleted.";

    if (!clip || gone) {
        return {
            ...{ entry, clip, ...said, gone, face: "derived", captions: "none", music: "none", card: null, edit: null },
            ...{ plays: [], texts: [], key: "", seconds: 0, wholeSec: 0, played: { fromSec: 0, toSec: 0 } },
        };
    }

    const face = await faceForPart(clip, format, { plan: compilation, entry, atLeast });
    const { edit: whole, kind, captions, music } = face;
    const edit = asPart(trimmed(whole, entry.trim));
    const wholeSec = secondsOf(whole);
    const files = [...new Set(exportInputsOf(edit))].filter((path) => path !== clip.movie && existsSync(path));
    const isEmpty = edit.clips.length === 0;
    return {
        ...{ entry, clip, ...said, face: kind, captions, music, card: null, wholeSec, plays: playsOf(edit) },
        seconds: secondsOf(edit),
        texts: textBands(edit, format),
        gone: isEmpty ? NOTHING_LEFT : null,
        edit: isEmpty ? null : edit,
        played: playedRange(whole, entry.trim, wholeSec),
        key: partKey({
            ...{ movieSha: movieSha(clip), edit, trim: null, format: format.id, lufs: loudness.lufs },
            files: files.map((path) => `${basename(path)} ${contentOf(path)}`),
        }),
    };
}

/** Every entry as it would be rendered now, in the order of the plan. `atLeast`: the level of the account it goes to. */
export async function planParts(compilation: Compilation, atLeast?: Audience): Promise<PartPlan[]> {
    const words = wordsOf(compilation);
    return mapPool({
        items: compilation.entries,
        jobs: CLIPS_AT_ONCE,
        task: (entry) => {
            const said = words.get(entry.id) ?? { title: entry.clipId, streamer: null, lines: [] };
            return planEntry(compilation, { entry, said, atLeast });
        },
    });
}

function planCard(compilation: Compilation, kind: "intro" | "end"): PartPlan[] {
    const card = cardOf(compilation, kind);

    if (!card) {
        return [];
    }

    const { words, seconds } = card;
    const whole = { fromSec: 0, toSec: seconds };
    return [
        {
            ...{ entry: cardEntry(kind), clip: null, title: words, streamer: null, lines: [], gone: null },
            ...{ face: "own", captions: "none", music: "none", card, edit: null, texts: [] },
            key: cardKey(card, compilation.format),
            ...{ plays: [{ ...whole, speed: 1 }], seconds, wholeSec: seconds, played: whole },
        },
    ];
}

/** Everything that the movie is joined from: the clips, with the intro before them and the end after them. */
export const planWhole = (compilation: Compilation, clips: readonly PartPlan[]): PartPlan[] => [
    ...planCard(compilation, "intro"),
    ...clips,
    ...planCard(compilation, "end"),
];
