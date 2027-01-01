import { existsSync, linkSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { editPathOf, openProject, readUndoJournal, writeUndoJournal } from "@app/recorder/lib/edit";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    type EditOp,
    type EditProject,
    projectFileText,
    readProject,
    transcriptFixKey,
} from "@genesiscz/utils/recording-editor/project";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { readCandidates } from "./candidates";
import { type Clip, changeClip, readClip } from "./clip";
import { onClip } from "./clip-line";
import { commitOps, editMark, editMarks, openClip, readSteps, saveSteps } from "./clip-state";
import { movedFaces } from "./compilation/face-moves";
import { pauseCuts, sentenceCuts } from "./cut-edges";
import { factsOf, readFacts, readSavedFacts, saveFacts } from "./facts";
import { forgetAhead, type LoadedPart, type LoadLonger, longerPiece, readAhead, saveGone } from "./longer-movie";
import { MovieChangedError } from "./movie-mark";
import { clipDir, proposalsPathFor, stepsPathFor, transcriptPathFor } from "./paths";
import { type ClipCuts, clipCuts, mainParts, type Piece, piecesOf } from "./pieces";
import { readProposals, saveProposals } from "./proposals";
import { type Shift, shiftedId, shiftList, shiftTimes, withNames } from "./shift-times";
import { providerOfUrl } from "./sites";
import { levelsOf } from "./trim-levels";
import { voicePathFor } from "./voice";

/**
 * The first and the last second of a clip. Inside its movie that is one operation of the edit. Outside of it, more of
 * the recording is loaded first, and everything that is written down about the clip moves with its moment.
 */

/** The most that one drag can add on a side. A clip that needs more is another clip. */
const MOST_MORE_SEC = 60;
const SHORTEST_SEC = 1;
const SAME_SEC = 0.02;

export interface TrimState extends ClipCuts {
    /** What plays, in seconds of the clip's movie. */
    fromSec: number;
    toSec: number;
    /** How much more the recording has before the first and after the last second of the movie. */
    beforeSec: number;
    afterSec: number;
    /** What a person reads when the bracket stops there. */
    whyBefore: string;
    whyAfter: string;
    /** Clean places for a cut: between two sentences, else in a pause. The window holds on to them softly. */
    edges: { starts: number[]; ends: number[] };
    /** What plays, piece by piece. More than one: somebody cut inside the clip. */
    pieces: Piece[];
}

const tidy = (value: number) => Math.round(value * 1000) / 1000;

const MOST = "One drag adds at most a minute.";

type Room = Pick<TrimState, "beforeSec" | "afterSec" | "whyBefore" | "whyAfter">;

function room(clip: Clip): Room {
    const { source } = clip;
    const none = (why: string): Room => ({ beforeSec: 0, afterSec: 0, whyBefore: why, whyAfter: why });

    if (!source.url || source.site === "file") {
        return none("This clip came as a file, so there is no more of it.");
    }

    const ahead = readAhead(clip);

    if (ahead?.state === "gone") {
        return none(ahead.why);
    }

    if (ahead?.state === "ready" && ahead.isAll) {
        return {
            beforeSec: tidy(Math.max(0, source.fromSec - ahead.fromSec)),
            afterSec: tidy(Math.max(0, ahead.toSec - source.fromSec - clip.durationSec)),
            whyBefore: "The viewer's clip starts here, and the recording is gone.",
            whyAfter: "The viewer's clip ends here, and the recording is gone.",
        };
    }

    // A clip of a viewer stands somewhere in a recording, and only a load that found the place proves that it is there.
    if (!ahead && isViewersClip(source.url)) {
        return none("This is a viewer's clip, and its place in the recording is not looked up yet.");
    }

    const vod = readCandidates(`${source.site}-${idOf(source.url)}`)?.vod;
    // Without the length of the recording its end is found when it is loaded.
    const left = vod ? Math.max(0, vod.durationSec - source.toSec) : MOST_MORE_SEC;
    return {
        beforeSec: tidy(Math.min(MOST_MORE_SEC, source.fromSec)),
        afterSec: tidy(Math.min(MOST_MORE_SEC, left)),
        whyBefore: source.fromSec < MOST_MORE_SEC ? "The recording starts here." : MOST,
        whyAfter: left < MOST_MORE_SEC ? "The recording ends here." : MOST,
    };
}

function isViewersClip(url: string): boolean {
    const provider = providerOfUrl(url);

    try {
        return provider !== null && CLIP_PROVIDERS[provider].parseTarget(url).kind === "clip";
    } catch (error) {
        // An address that nobody can read leads to no recording either.
        logger.debug({ error, url }, "[clips] the address of a clip does not read");
        return true;
    }
}

const idOf = (url: string) =>
    url
        .replace(/[?#].*$/u, "")
        .replace(/\/+$/u, "")
        .split("/")
        .at(-1) ?? "";

/** A breath in a loud game is no place to stop at; the bracket would hold on every second. */
const CLEAR_PAUSE = 0.35;

/** Where a cut sounds clean: between two sentences, and where nobody speaks. */
async function edgesOf(movie: string): Promise<TrimState["edges"]> {
    const facts = readFacts(movie);
    const words = facts ? factsOf(facts, "word") : [];
    const pauses = pauseCuts(await levelsOf(movie)).filter((point) => point.strength >= CLEAR_PAUSE);
    const points = [...(words.length > 0 ? sentenceCuts(words) : []), ...pauses];
    const seconds = (list: number[]) => [...new Set(list.map(tidy))].sort((a, b) => a - b);
    return {
        starts: seconds(points.map((point) => point.startSec)),
        ends: seconds(points.map((point) => point.endSec)),
    };
}

export async function trimState(clip: Clip, edit?: EditProject): Promise<TrimState> {
    const project = edit ?? (await openProject(clip.movie)).project;
    const parts = mainParts(project);
    return {
        fromSec: Math.min(...parts.map((part) => part.fromUs)) / 1e6,
        toSec: Math.max(...parts.map((part) => part.toUs)) / 1e6,
        ...room(clip),
        pieces: piecesOf(project),
        ...clipCuts(clip.movie, project),
        edges: await edgesOf(clip.movie).catch((error) => {
            logger.debug({ error, clip: clip.id }, "[clips] no clean places for a cut");
            return { starts: [], ends: [] };
        }),
    };
}

/** The operations that make these the first and the last second. A cut that somebody made inside stays. */
export function trimOps(project: EditProject, { fromSec, toSec }: { fromSec: number; toSec: number }): EditOp[] {
    const parts = mainParts(project);
    const first = parts.reduce((a, b) => (b.fromUs < a.fromUs ? b : a));
    const last = parts.reduce((a, b) => (b.toUs > a.toUs ? b : a));
    const starts = first.fromUs / 1e6;
    const ends = last.toUs / 1e6;
    const ops: EditOp[] = [];

    if (fromSec < starts - SAME_SEC) {
        ops.push({ op: "trim", clip: first.id, from: fromSec });
    }

    if (toSec > ends + SAME_SEC) {
        ops.push({ op: "trim", clip: last.id, to: toSec });
    }

    if (fromSec > starts + SAME_SEC) {
        ops.push({ op: "cut", from: starts, to: fromSec });
    }

    if (toSec < ends - SAME_SEC) {
        ops.push({ op: "cut", from: toSec, to: ends });
    }

    return ops;
}

/** The files of a clip whose times are plain seconds under other names. */
const transcriptSchema = z
    .object({
        duration: z.number().optional(),
        segments: z.array(
            z
                .object({
                    start: z.number(),
                    end: z.number(),
                    words: z.array(z.object({ start: z.number(), end: z.number() }).passthrough()).optional(),
                })
                .passthrough()
        ),
    })
    .passthrough();

/** A transcript with every line and word `bySec` later, for a movie that is `afterSec` long now. */
function laterTranscript(transcript: z.infer<typeof transcriptSchema>, { bySec, afterSec }: Shift) {
    const later = <T extends { start: number; end: number }>(item: T): T => ({
        ...item,
        start: tidy(item.start + bySec),
        end: tidy(item.end + bySec),
    });
    const segments = transcript.segments.map((line) => ({
        ...later(line),
        ...(line.words ? { words: line.words.map(later) } : {}),
    }));
    return { ...transcript, duration: afterSec, segments };
}

const readTranscript = (path: string) =>
    transcriptSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));

/**
 * For a file that was written from the movie as it was (`was`), while somebody made the clip longer: its times move
 * along, as the ones of the files that were there already did.
 */
export async function followMove(was: Clip, paths: readonly string[]): Promise<void> {
    await onClip(was.movie, async () => {
        const now = readClip(was.id);
        const bySec = tidy(was.source.fromSec - now.source.fromSec);

        if (bySec <= 0) {
            return;
        }

        const shift: Shift = { bySec, beforeSec: was.durationSec, afterSec: now.durationSec };

        for (const path of paths.filter((item) => existsSync(item))) {
            const moved =
                path === transcriptPathFor(now.movie)
                    ? laterTranscript(readTranscript(path), shift)
                    : shiftTimes(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }), shift);
            put(path, json(moved));
        }
    });
}

function longerProject(project: EditProject, shift: Shift, size: { width: number; height: number }): EditProject {
    const moved = shiftTimes(project, shift);
    const fixes = moved.transcript?.fixes;
    // A correction is named by the millisecond at which its line starts, and the lines move with the movie.
    const later = fixes && {
        fixes: Object.fromEntries(
            Object.entries(fixes).map(([ms, text]) => [transcriptFixKey(Number(ms) / 1000 + shift.bySec), text])
        ),
    };
    return {
        ...moved,
        ...(later ? { transcript: later } : {}),
        source: { ...moved.source, ...size, durationUs: Math.round(shift.afterSec * 1e6) },
    };
}

/** Replaces a file at once: a reader sees the old one or the new one. */
function put(path: string, text: string): void {
    const next = `${path}.next`;
    writeFileSync(next, text);
    renameSync(next, path);
}

const json = (value: unknown) => `${SafeJSON.stringify(value, { strict: true }, 2)}\n`;

/** Notes, titles and choices of a clip that carry times under the usual names. */
function otherFiles(movie: string): string[] {
    const dir = dirname(movie);
    const known = new Set(
        [
            transcriptPathFor(movie),
            proposalsPathFor(movie),
            editPathOf(movie),
            `${movie}.facts.json`,
            stepsPathFor(movie),
        ].map((path) => basename(path))
    );
    return readdirSync(dir)
        .filter((name) => name.startsWith(`${basename(movie)}.`) && name.endsWith(".json") && !known.has(name))
        .map((name) => join(dir, name));
}

/** What a scan wrote beside the movie on the movie's own clock: the mask of the person, and the voice alone. */
const BESIDE = [(movie: string) => `${movie}.matte.mov`, voicePathFor];

/** The same file beginning later. Its frames are copied, so nothing of it is worked out anew. */
async function beginLater(path: string, bySec: number, signal?: AbortSignal): Promise<string> {
    const later = path.replace(/(\.\w+)$/u, ".next$1");
    await runVideoCommand({
        command: ["ffmpeg", "-v", "error", "-y", "-itsoffset", bySec.toFixed(6), "-i", path, "-c", "copy", later],
        signal,
    });
    return later;
}

/** Moves the clip into the longer movie. The old and the new one show the same picture at the same moment afterwards. */
export async function moveInto(clip: Clip, part: LoadedPart, signal?: AbortSignal): Promise<Clip> {
    const { movie } = clip;
    const shift: Shift = { bySec: part.clipStartsAtSec, beforeSec: clip.durationSec, afterSec: part.durationSec };
    const size = { width: part.width, height: part.height };
    const facts = readSavedFacts(movie);
    const proposals = readProposals(movie);
    const editPath = editPathOf(movie);
    const journal = readUndoJournal(editPath);
    const project = existsSync(editPath) ? readProject(editPath) : null;
    const transcript = existsSync(transcriptPathFor(movie)) ? readTranscript(transcriptPathFor(movie)) : null;
    const steps = readSteps(movie);
    const others = otherFiles(movie).map((path) => ({
        path,
        text: json(shiftTimes(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }), shift)),
    }));
    const longer = (edit: EditProject) => longerProject(edit, shift, size);
    const lists = [...(proposals ? [proposals] : []), ...steps.map((step) => step.file)];
    // The ids of proposals name their second, and the marks of steps name the edit that they belong to.
    const names = new Map([
        ...lists.flatMap((list) => list.proposals.map((item) => [item.id, shiftedId(item, shift)] as const)),
        ...[...(project ? [project] : []), ...journal.steps.map((step) => step.before)].flatMap((edit) =>
            editMarks(edit).map((mark) => [mark, editMark(longer(edit))] as const)
        ),
    ]);
    const beside = await Promise.all(
        BESIDE.map((pathOf) => pathOf(movie))
            .filter((path) => existsSync(path))
            .map(async (path) => ({ path, later: await beginLater(path, shift.bySec, signal) }))
    );

    const faces = movedFaces(clip, { shift, longer });

    // Everything is read and ready, so what follows takes a few milliseconds. A write that fails puts all of it back:
    // a longer movie beside an edit on the old clock would show every cut and text at another moment.
    const change = beginChange([dirname(movie), clipDir(clip.id)], [{ path: movie, from: part.path }, ...beside]);

    try {
        writeMoved();
        const moved = changeClip(clip.id, () => ({
            durationSec: part.durationSec,
            source: { ...clip.source, ...movedSource() },
        }));
        change.keep();
        return moved;
    } catch (error) {
        change.undo();
        throw error;
    }

    function movedSource() {
        const fromSec = Math.max(0, tidy(clip.source.fromSec - part.clipStartsAtSec));
        return { fromSec, toSec: tidy(fromSec + part.durationSec) };
    }

    function writeMoved(): void {
        if (project) {
            put(editPath, projectFileText(longer(project)));
            writeUndoJournal(editPath, {
                steps: journal.steps.map((step) => ({ ...step, before: longer(step.before) })),
                redo: [],
            });
        }

        if (transcript) {
            put(transcriptPathFor(movie), json(laterTranscript(transcript, shift)));
        }

        if (facts) {
            // The next scan looks at the new seconds too; until then the old ones are known.
            saveFacts({ ...shiftTimes(facts, shift), durationSec: shift.afterSec, sensors: [] });
        }

        if (proposals) {
            saveProposals(withNames(shiftList(proposals, shift), names));
        }

        if (steps.length > 0) {
            const moved = steps.map((step) => ({ ...step, file: shiftList(step.file, shift) }));
            saveSteps(movie, withNames(moved, names));
        }

        for (const { path, text } of others) {
            put(path, text);
        }

        for (const write of faces) {
            write();
        }
    }
}

/** Every file of the records in these folders and below them: what is written about a clip and its shapes. */
function recordsIn(folders: readonly string[]): Map<string, Buffer> {
    const found = new Map<string, Buffer>();

    for (const folder of folders.filter((item) => existsSync(item))) {
        for (const name of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
            if (/\.jsonl?$/u.test(name)) {
                const path = join(folder, name);
                found.set(path, readFileSync(path));
            }
        }
    }

    return found;
}

/**
 * Puts new media in the place of old, and can take that back together with every record that was written after it. The
 * old media keep a second name until the change is kept, and the new ones go back to where they came from.
 */
function beginChange(
    folders: readonly string[],
    media: ReadonlyArray<{ path: string; from?: string; later?: string }>
) {
    const before = recordsIn(folders);
    const swaps = media.map(({ path, from, later }) => ({ path, next: from ?? later ?? path, old: `${path}.before` }));
    const done: typeof swaps = [];
    const undoMedia = () => {
        for (const { path, next, old } of done.splice(0)) {
            renameSync(path, next);
            renameSync(old, path);
        }
    };

    try {
        for (const swap of swaps) {
            rmSync(swap.old, { force: true });
            linkSync(swap.path, swap.old);

            try {
                renameSync(swap.next, swap.path);
            } catch (error) {
                rmSync(swap.old, { force: true });
                throw error;
            }

            done.push(swap);
        }
    } catch (error) {
        undoMedia();
        throw error;
    }

    return {
        keep(): void {
            for (const { old } of done) {
                rmSync(old, { force: true });
            }
        },
        undo(): void {
            undoMedia();

            for (const path of recordsIn(folders).keys()) {
                // Only what a move can write for the first time; a record that somebody else added stays.
                if (!before.has(path) && /\.(?:undo|steps|proposals)\.json$/u.test(path)) {
                    rmSync(path, { force: true });
                }
            }

            for (const [path, bytes] of before) {
                try {
                    if (!existsSync(path) || !readFileSync(path).equals(bytes)) {
                        writeFileSync(`${path}.back`, bytes);
                        renameSync(`${path}.back`, path);
                    }
                } catch (error) {
                    logger.error({ error, path }, "[clips] a record could not be put back after a failed change");
                }
            }
        },
    };
}

export interface Trimmed {
    clip: Clip;
    /** Seconds that every time of the clip moved; 0 when nothing was loaded. */
    shiftedSec: number;
    /** The new seconds were never looked at, so the clip wants a scan. */
    loaded: boolean;
}

/**
 * Makes `fromSec` and `toSec` (seconds of the clip's movie, also below 0 or past its end) the ends of the clip, as one
 * change that one undo takes back.
 */
export async function trimClip(
    clipId: string,
    { fromSec, toSec }: { fromSec: number; toSec: number },
    { load, signal }: { load?: LoadLonger; signal?: AbortSignal } = {}
): Promise<Trimmed> {
    const clip = readClip(clipId);

    if (toSec - fromSec < SHORTEST_SEC) {
        throw new Error("A clip is at least one second long");
    }

    const before = Math.max(0, -fromSec);
    const after = Math.max(0, toSec - clip.durationSec);
    const { beforeSec, afterSec, whyBefore, whyAfter } = room(clip);

    if (before > beforeSec + SAME_SEC) {
        throw new Error(whyBefore);
    }

    if (after > afterSec + SAME_SEC) {
        throw new Error(whyAfter);
    }

    if (before <= SAME_SEC && after <= SAME_SEC) {
        await cutEnds(clip.movie, { fromSec: Math.max(0, fromSec), toSec: Math.min(clip.durationSec, toSec) });
        return { clip, shiftedSec: 0, loaded: false };
    }

    const { height } = await probeVideo({ input: clip.movie, hdr: "allow", signal });
    const asked = {
        fromSec: Math.max(0, clip.source.fromSec - before),
        toSec: clip.source.fromSec + Math.max(clip.durationSec, toSec),
    };
    const ends = editEnds(clip);
    const part = await longerPiece(clip, asked, { load, height, signal });

    try {
        signal?.throwIfAborted();

        if (part.durationSec < clip.durationSec - 0.5) {
            throw new Error("The recording gave a shorter part than the clip has, so the clip keeps its seconds.");
        }

        const by = part.clipStartsAtSec;
        // Loading took a while, so what was planned for the clip is right only when nobody made it longer since then.
        const next = await onClip(clip.movie, async () => {
            const now = readClip(clipId);

            if (now.durationSec !== clip.durationSec || now.source.fromSec !== clip.source.fromSec) {
                throw new Error("Somebody else made this clip longer in the meantime. Look at it and try again.");
            }

            if (editEnds(now) !== ends) {
                throw new MovieChangedError(
                    "You cut this clip while more of it was loaded, so your cut stays. Drag the edge again."
                );
            }

            const longer = await moveInto(now, part, signal);
            await cutEnds(longer.movie, {
                fromSec: Math.max(0, fromSec + by),
                toSec: Math.min(longer.durationSec, toSec + by),
            });
            return longer;
        });
        forgetAhead(clip);

        if (part.isAll) {
            saveGone(clip);
        }

        return { clip: next, shiftedSec: by, loaded: true };
    } finally {
        rmSync(part.path, { force: true });
    }
}

/** Where the edit begins and ends now, in seconds of the clip's movie. */
function editEnds({ movie, durationSec }: Clip): string {
    const path = editPathOf(movie);
    const parts = existsSync(path) ? mainParts(readProject(path)) : [];
    const from = parts.length > 0 ? Math.min(...parts.map((part) => part.fromUs)) / 1e6 : 0;
    const to = parts.length > 0 ? Math.max(...parts.map((part) => part.toUs)) / 1e6 : durationSec;
    return `${from.toFixed(3)}-${to.toFixed(3)}`;
}

const cutEnds = (movie: string, ends: { fromSec: number; toSec: number }): Promise<void> =>
    onClip(movie, () => cutNow(movie, ends));

async function cutNow(movie: string, ends: { fromSec: number; toSec: number }): Promise<void> {
    const { project } = await openProject(movie);
    const ops = trimOps(project, ends);

    if (ops.length === 0) {
        return;
    }

    // A clip that no scan has seen has no list of steps to write a name into.
    if (!readFacts(movie)) {
        await applyEdit(movie, ops);
        return;
    }

    const starts = Math.min(...mainParts(project).map((part) => part.fromUs)) / 1e6;
    const moved = Math.abs(ends.fromSec - starts) > SAME_SEC;
    await commitOps(await openClip(movie), ops, moved ? "The start of the clip" : "The end of the clip");
}
