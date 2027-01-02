import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { fillerListsOf, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { mapFields } from "@genesiscz/utils/object";
import { isArbitrationBusy, withPathArbitrationSync } from "@genesiscz/utils/process/path-arbitration";
import { cachedAnalysis } from "@genesiscz/utils/recording-editor/analysis-cache";
import { type AudioFacts, audioLanesOf, movieTracksPlayed } from "@genesiscz/utils/recording-editor/audio-lanes";
import { bubbleFromSidecar, cameraMoviePath, readCameraSidecar } from "@genesiscz/utils/recording-editor/camera";
import { cutIssues, type EditIssue } from "@genesiscz/utils/recording-editor/check";
import {
    audioTrackCount,
    DENOISE_PREVIEW_SECONDS,
    type DenoisePreviewInput,
    denoisedSourcePath,
    denoiseFilter,
    denoisePreviewArgv,
    denoisePreviewPath,
    denoiseSchema,
    ensureDenoisedSource,
    removeOldDenoisePreviews,
    syncDenoisedTranscript,
} from "@genesiscz/utils/recording-editor/denoise";
import { isMovieExportFormat, recordExport } from "@genesiscz/utils/recording-editor/exports";
import { exportVideoArgv } from "@genesiscz/utils/recording-editor/ffmpeg";
import { findIdle } from "@genesiscz/utils/recording-editor/idle";
import { missingLayerSentence, missingLayers } from "@genesiscz/utils/recording-editor/layer-files";
import { integratedLoudness, recordingLaneInputs } from "@genesiscz/utils/recording-editor/loudness";
import { cardsLeadUs } from "@genesiscz/utils/recording-editor/overlays";
import { type TimeValue, timeToUs } from "@genesiscz/utils/recording-editor/plan";
import {
    applyOp,
    type EditClock,
    type EditMarker,
    type EditOp,
    type EditProject,
    EXPORT_FORMATS,
    type ExportFormat,
    editMarkerSchema,
    lineFixOf,
    type OpFacts,
    opPlacementWarnings,
    opTimeWarnings,
    outputTimeOf,
    parseProject,
    partOf,
    projectPathFor,
    readProject,
    savedProjectSchema,
    transcriptCachePath,
    transcriptFixKey,
    transcriptLines,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { readFrameFolder } from "@genesiscz/utils/recording-editor/source";
import { formatSubtitles, type SubtitleFormat, subtitleCues } from "@genesiscz/utils/recording-editor/subtitles";
import {
    type CutMatch,
    FILLER_LEVELS,
    type FillerLevel,
    type FillerLists,
    fillerCuts,
    fillerList,
    foldWord,
    lineAt,
    type TranscriptSegment,
    transcriptFileSchema,
    wordCuts,
    wordSpans,
    wordsNow,
} from "@genesiscz/utils/recording-editor/transcript-cuts";
import { audioFileDurationUs, voiceoverFile } from "@genesiscz/utils/recording-editor/voiceovers";
import { RPC_ERRORS, RpcError } from "@genesiscz/utils/screen-recorder/control";
import {
    type RecordingManifest,
    readRecordingManifest,
    readRecordingManifestSafe,
} from "@genesiscz/utils/screen-recorder/library";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { inThisHome } from "@genesiscz/utils/storage/root";
import { probeVideo, VIDEO_PROBE_LIMITS, type VideoProbeLimits } from "@genesiscz/utils/video/probe";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { privateHitsOf, scanOf, textHitsOf, waitsOf } from "./fx-analysis";
import { type ExportAnswer, movieOf, resolveRecording } from "./library";
import {
    chapterMetadata,
    chaptersOfPart,
    EMBEDDED_CHAPTER_MIN_SECONDS,
    exportChapterPoints,
    recordedMarkersOf,
} from "./moments";
import { PROXY_FILE, proxyAudioInputPaths, proxySoundSources } from "./proxy";
import { requestSignal, requestWriter, throwIfRequestCancelled } from "./request-context";
import { hostExport } from "./service-client";

const { log } = logger.scoped("recorder-edit");

export interface OpenedProject {
    path: string;
    project: EditProject;
    /** The file did not exist: this project keeps the whole movie and is not saved yet. */
    fresh: boolean;
    /** Runtime facts only. A fresh project can pass its first probe on to the session. */
    audioFacts?: AudioFacts;
    /** The source stretches a removeIdle op cut, in microseconds. */
    removedIdleUs?: Array<[number, number]>;
    /** A normalize op: the loudness it measured at volume 1 (null: no audio) and the volume it set. */
    loudness?: { measuredLufs: number | null; volume: number };
    /** What an edit changed that its caller may not expect: a time past the end clamped to it. */
    warnings?: string[];
    /** An undo: the ops of the change it took back, in the order they ran. */
    undone?: string[];
    /** A redo: the ops of the change it made again. */
    redone?: string[];
    /**
     * `editProject` on the file: true when it saved a revision. Absent when an open session made the change, since the
     * session tells its subscribers itself.
     */
    saved?: boolean;
}

/** The movie file a movie recording's recording.json names (`settings.video.file`); undefined for a frames recording. */
function recordedMovieName(folder: string): string | undefined {
    const manifest = join(folder, "recording.json");

    if (!existsSync(manifest)) {
        return undefined;
    }

    try {
        const file = SafeJSON.parse(readFileSync(manifest, "utf8"), { strict: true })?.settings?.video?.file;
        return typeof file === "string" && file.length > 0 ? basename(file) : undefined;
    } catch (error) {
        logger.debug({ manifest, error }, "recording.json does not parse; the movie's name is unknown");
        return undefined;
    }
}

/** The frames `tools recorder proxy` would read (the same reader); undefined when they cannot be read. */
function frameCountOf(folder: string): number | undefined {
    try {
        return readFrameFolder(folder).length;
    } catch (error) {
        logger.debug({ folder, error }, "the frames of a folder without a movie could not be read");
        return undefined;
    }
}

/** The movie a recording argument names: the folder's movie, or the movie an edit file points at. */
function movieFor(path: string): string {
    if (path.endsWith(".json")) {
        return readProject(path).source.video;
    }

    if (existsSync(path) && statSync(path).isDirectory()) {
        const movie = movieOf(path);

        if (!movie) {
            const lost = recordedMovieName(path);

            // A movie recording whose movie went away: a proxy makes nothing there ("has no frames to make a movie of").
            if (lost) {
                throw new Error(
                    `${join(path, lost)} is missing: recording.json names it, but the file was moved or removed`
                );
            }

            // No frames either: offering a proxy only led to "has no frames to make a movie of".
            if (frameCountOf(path) === 0) {
                throw new Error(`${path} has no movie and no frames: there is nothing to edit`);
            }

            throw new Error(`${path} has no movie yet; make one with ${toolCommand("recorder proxy", basename(path))}`);
        }

        return movie;
    }

    return path;
}

/** Opens a recording's edit (a library id, `last`, a folder, a movie or an edit file), or a new one of the whole movie. */
/** A recording the editor opens may be a whole meeting, or a whole day. */
export const EDITOR_VIDEO_LIMITS: VideoProbeLimits = VIDEO_PROBE_LIMITS;

/**
 * An open edit session of this process (the recorder service's), seen from the file functions below: while one
 * holds an edit, they read and change it through the session, so a REPL or CLI call the service makes never writes
 * past the window's unsaved changes. Its changes are saved at once (`flush`), so the file a caller reads next is
 * current.
 */
export interface OwnedEdit {
    readonly current: { project: EditProject; revision: number; audioFacts?: AudioFacts };
    readonly undoDepth: number;
    apply(
        ops: readonly EditOp[],
        options: { by: string; baseRevision?: number; playheadUs?: number }
    ): Promise<{
        project: EditProject;
        warnings?: string[];
        removedIdleUs?: Array<[number, number]>;
        loudness?: { measuredLufs: number | null; volume: number };
    }>;
    undo(options: { by: string }): Promise<{ project: EditProject; undone: string[] }>;
    redo(options: { by: string }): Promise<{ project: EditProject; redone: string[] }>;
    collapseUndo(depth: number): void;
    flush(): void;
}

/** Who holds edits open in this process; none outside the recorder service. */
export interface EditOwner {
    sessionOf(editPath: string): OwnedEdit | undefined;
}

let editOwner: EditOwner | undefined;

/** The recorder service registers its sessions here while it runs, and clears them when it stops. */
export function setEditOwner(owner: EditOwner | undefined): void {
    editOwner = owner;
}

/** The session of this process that holds the edit now, if one does (`withEditSession` runs on it). */
export function ownedEdit(editPath: string): OwnedEdit | undefined {
    return editOwner?.sessionOf(editPath);
}

/** Ops that read the whole recording once; the analysis cache keeps what they read. */
const READS_RECORDING: ReadonlySet<string> = new Set<EditOp["op"]>([
    "hideText",
    "hidePrivate",
    "speedUpWaits",
    "removeIdle",
    "normalize",
]);

/** Takes the name of an op as it came, also before anything checked it. */
export function readsRecording(name: unknown): boolean {
    return typeof name === "string" && READS_RECORDING.has(name);
}

/**
 * Reads what `ops` need of the recording into the analysis cache, and changes nothing. An open session does it before
 * the ops take their turn: a first read takes minutes, and every change behind it would wait and then be too late.
 */
export async function readRecordingFor(project: EditProject, ops: readonly EditOp[]): Promise<void> {
    for (const op of ops.filter(({ op }) => readsRecording(op))) {
        await probeFacts({ project, op });
    }
}

/** The edit file of a recording argument, whether or not it exists yet. */
export function editPathOf(value: string): string {
    const resolved = resolveRecording(value);
    return resolved.endsWith(".json") ? resolved : projectPathFor(movieFor(resolved));
}

/** The actual movie tracks and the original files that can replace the mixed track of a frames proxy. */
export async function audioFactsOf(
    movie: string,
    options: { manifest?: RecordingManifest; prepare?: boolean } = {}
): Promise<AudioFacts> {
    const movieTracks = await audioTrackCount(movie);
    if (basename(movie) !== PROXY_FILE) {
        return { movieTracks, mixedFrom: [] };
    }

    const folder = dirname(movie);
    const manifest = options.manifest ?? readRecordingManifestSafe(folder)?.manifest;
    return { movieTracks, mixedFrom: await proxySoundSources({ folder, manifest, prepare: options.prepare ?? false }) };
}

/** Opening an edit with its movie offline still permits inspecting the project and its undo history. */
export async function editorAudioFacts(options: {
    project: EditProject;
    manifest?: RecordingManifest;
    prepare: boolean;
}): Promise<AudioFacts | undefined> {
    const movie = options.project.source.video;
    if (!existsSync(movie)) {
        return undefined;
    }
    try {
        const facts = await audioFactsOf(movie, options);
        const lanes = options.project.audio.lanes;
        if (basename(movie) === PROXY_FILE && !facts.mixedFrom.length && lanes) {
            // A saved file lane still replaces track 0 if an original goes missing. Re-enabling the mix here
            // would play any surviving source twice and unmute a source the user had muted.
            facts.mixedFrom = lanes.flatMap(({ source, file, offsetMs }) =>
                file && (source === "mic" || source === "system") ? [{ source, file, offsetMs }] : []
            );
        }
        return facts;
    } catch (error) {
        log.warn({ movie, error }, "the editor cannot read the recording's sound sources");
        return undefined;
    }
}

export async function openProject(value: string, options: { prepareAudio?: boolean } = {}): Promise<OpenedProject> {
    const resolved = resolveRecording(value);
    const path = editPathOf(value);
    const owned = ownedEdit(path);

    if (owned) {
        return { path, project: owned.current.project, audioFacts: owned.current.audioFacts, fresh: false };
    }

    if (existsSync(path)) {
        return { path, project: inItsFolder(path, readProject(path)), fresh: false };
    }

    const video = movieFor(resolved);
    const info = await probeVideo({ input: video, limits: EDITOR_VIDEO_LIMITS, hdr: "allow" });
    const folder = dirname(video);
    const manifest = readRecordingManifest(folder);
    const cursor = join(folder, "cursor.jsonl");
    const camera = readCameraSidecar(video);
    log.debug({ video, path, durationUs: info.durationUs, camera: camera?.file }, "new edit of a whole movie");
    const project = wholeProject({
        video,
        durationUs: info.durationUs,
        width: info.displayWidth || info.width,
        height: info.displayHeight || info.height,
        ...(existsSync(cursor) ? { cursor } : {}),
        ...(manifest ? { recording: manifest.id } : {}),
    });
    if (manifest?.settings.cursor === "none") {
        project.cursor = { show: false, size: 1, smoothing: 0.5, hideAfterMs: 0 };
    }

    const audioFacts = await editorAudioFacts({ project, manifest, prepare: options.prepareAudio ?? false });
    if (audioFacts) {
        const lanes = audioLanesOf(project, audioFacts);
        if (lanes.length > 1) {
            project.audio.lanes = lanes;
        }
    }

    return {
        path,
        project: camera ? { ...project, camera: bubbleFromSidecar(camera) } : project,
        fresh: true,
        audioFacts,
    };
}

/**
 * A recording folder copied whole keeps an edit.json whose source paths name the ORIGINAL folder, so a transcript or a
 * still of the copy would read (and a refreshed transcript write) beside the original. When the edit's own folder
 * holds the same movie (same name and size), or the original is gone, its paths are read from that folder instead. The
 * paths of a home that was copied or moved are read from this one. The file changes on the next save only.
 */
export function inItsFolder(path: string, saved: EditProject): EditProject {
    const project = inOneHome(path, saved);
    const folder = dirname(path);
    const video = project.source.video;

    if (dirname(video) === folder) {
        return project;
    }

    const here = join(folder, basename(video));

    if (!existsSync(here) || (existsSync(video) && statSync(here).size !== statSync(video).size)) {
        return project;
    }

    const cursor = project.source.cursor ? join(folder, basename(project.source.cursor)) : undefined;
    log.debug({ path, from: dirname(video), to: folder }, "a copied recording folder: its own movie and cursor track");
    return {
        ...project,
        source: {
            ...project.source,
            video: here,
            ...(cursor && existsSync(cursor) ? { cursor } : {}),
        },
    };
}

/** The fields of a project that name a file. Every other string is a person's words, also one that reads like a path. */
const FILE_FIELDS = new Set(["video", "cursor", "recording", "file", "output", "image", "logo", "matte"]);

function inOneHome(path: string, project: EditProject): EditProject {
    let isMoved = false;
    const next = mapFields(project, FILE_FIELDS, (text) => {
        const here = inThisHome(text);
        isMoved ||= here !== text;
        return here;
    });
    return isMoved ? parseProject(SafeJSON.stringify(next, { strict: true }), path) : project;
}

/** What a list of ops did to a project, before anything is saved. */
export interface ComputedEdit {
    /** The project after the ops; its revision is the input's. */
    project: EditProject;
    /** False when the ops left the project as it was (a second annotateClicks); nothing is saved then. */
    changed: boolean;
    /** The facts each op was applied with, in order, so the same ops can be applied again without measuring. */
    facts: OpFacts[];
    removedIdleUs: Array<[number, number]>;
    loudness?: { measuredLufs: number | null; volume: number };
    warnings: string[];
}

/**
 * Applies ops in order to `project`, measuring what each needs first (idle stretches, the loudness, the transcript).
 * One op that fails throws and names the op. `facts` replays ops measured before (a rebase onto a newer file).
 */
export async function computeEdit({
    project,
    ops,
    fresh,
    facts: known,
    playheadUs,
    audioFacts,
    recordedMarkers = [],
}: {
    project: EditProject;
    ops: readonly EditOp[];
    /** The project has no file yet: it changes, and is saved, even when the ops change nothing. */
    fresh: boolean;
    facts?: readonly OpFacts[];
    /** The active window's playhead in source time, when supplied. */
    playheadUs?: number;
    audioFacts?: AudioFacts;
    /** The markers set while it recorded (recordedMarkersOf), so a cut that hides one says so. */
    recordedMarkers?: ReadonlyArray<{ atMs: number; label: string }>;
}): Promise<ComputedEdit> {
    let next = project;
    const removedIdleUs: Array<[number, number]> = [];
    const facts: OpFacts[] = [];
    let loudness: { measuredLufs: number | null; volume: number } | undefined;
    const clamped = ops.flatMap((op) => opTimeWarnings(op, project.source.durationUs));
    const warnings = [...clamped];

    for (const [index, op] of ops.entries()) {
        try {
            const measured = known?.[index] ?? (await probeFacts({ project: next, op, audioFacts, playheadUs }));
            const before = next;
            next = applyOp(next, op, measured);
            warnings.push(...opPlacementWarnings(op, before, next));
            // A text or pattern of a hideText, or a name of a hidePrivate, that no screen text matched hid nothing:
            // said in the answer, not a log.
            warnings.push(...(measured.textMisses ?? []).map((miss) => `${op.op}: ${miss}`));
            facts.push(measured);
            removedIdleUs.push(...(measured.idleUs ?? []).map(([from, to]): [number, number] => [from, to]));

            if (measured.loudnessLufs !== undefined) {
                loudness = { measuredLufs: measured.loudnessLufs, volume: next.audio.volume };
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log.debug({ error, op, index }, "edit op refused");
            const which = ops.length > 1 ? `op ${index + 1} (${op.op})` : op.op;
            throw new Error(`${which} refused, nothing was saved: ${message}`);
        }
    }

    // R5 11: a clamp was a warning in this answer only; the edit keeps it so check() names it until an undo or a reset.
    if (clamped.length > 0) {
        next = { ...next, notes: { ...next.notes, clamped: [...(next.notes?.clamped ?? []), ...clamped].slice(-20) } };
    }

    // Ops that change nothing (a second annotateClicks, a fix to the same words) save no revision and no undo step.
    if (!fresh && SafeJSON.stringify(next) === SafeJSON.stringify(project)) {
        return {
            project,
            changed: false,
            facts,
            removedIdleUs,
            ...(loudness ? { loudness } : {}),
            warnings: [...warnings, "nothing changed, so nothing was saved"],
        };
    }

    // What this edit's cuts cost that they did not before (an item or a marker that no longer plays, a text cut
    // short): say so now, not only in check().
    const costBefore = new Set(cutIssues(project, recordedMarkers).map(costKey));
    warnings.push(
        ...cutIssues(next, recordedMarkers)
            .filter((issue) => !costBefore.has(costKey(issue)))
            .map(
                (issue) =>
                    `${issue.message}${issue.fix ? `; ${issue.fix} ${issue.action?.label === "Remove" ? "removes it" : "fixes it"}` : ""}`
            )
    );

    if (ops.some(({ op }) => op === "layerAdd" || op === "layer")) {
        const before = new Set(project.layers?.media.map(({ file }) => file));
        warnings.push(
            ...missingLayers(next)
                .filter(({ file }) => !before.has(file))
                .map(missingLayerSentence)
        );
    }

    return { project: next, changed: true, facts, removedIdleUs, ...(loudness ? { loudness } : {}), warnings };
}

/** How often an edit runs again on a newer file before it refuses with `staleRevision`. */
export const EDIT_REPLAYS = 3;
/** A save that finds another process saving the edit waits this long before it reads the file again. */
export const ARBITER_BUSY_WAIT_MS = 25;

/**
 * Applies ops in order to the file as it is now (the window may have saved since the last read) and saves once. One
 * op that fails leaves the file as it was and names the op. When another writer saved while the ops ran, they run
 * again on its file; the save only happens on the file the ops last ran on. `baseRevision`: refused with
 * `staleRevision` when the edit is at another revision, then or when it saves, instead of running again.
 */
export async function editProject(
    value: string,
    ops: readonly EditOp[],
    options: { baseRevision?: number; playheadUs?: number } = {}
): Promise<OpenedProject> {
    const path = editPathOf(value);
    const owned = ownedEdit(path);
    const { baseRevision } = options;

    if (owned) {
        const answer = await owned.apply(ops, { ...requestWriter(), ...options });
        owned.flush();
        return { path, fresh: false, ...answer };
    }

    let opened = await openProject(value, { prepareAudio: true });

    if (baseRevision !== undefined && opened.project.revision !== baseRevision) {
        throw notAtBase(opened.project.revision, baseRevision);
    }

    let edit = await computeEdit({
        project: opened.project,
        ops,
        fresh: opened.fresh,
        audioFacts: opened.audioFacts,
        playheadUs: options.playheadUs,
        recordedMarkers: recordedMarkersOf(opened),
    });
    let saved: EditProject | undefined;

    for (let replay = 0; ; replay++) {
        if (!edit.changed) {
            log.debug({ path: opened.path, ops: ops.map((op) => op.op) }, "edit changed nothing, not saved");
            return { path: opened.path, project: opened.project, fresh: false, warnings: edit.warnings, saved: false };
        }

        const base = opened;
        const next = edit.project;
        throwIfRequestCancelled();
        const attempt = saveIfAt(base.path, base.fresh ? null : base.project.revision, () => {
            const written = writeProject(base.path, next);
            pushUndo({
                editPath: base.path,
                before: base.project,
                afterRevision: written.revision,
                ops: ops.map((op) => op.op),
            });
            return written;
        });

        if (attempt.outcome === "saved") {
            saved = attempt.value;
            break;
        }

        if (baseRevision !== undefined && attempt.outcome === "moved") {
            throw notAtBase(diskRevision(base.path) ?? 0, baseRevision);
        }

        if (replay >= EDIT_REPLAYS) {
            throw new RpcError(
                RPC_ERRORS.staleRevision,
                `the edit kept changing on disk while these ops ran (${EDIT_REPLAYS + 1} tries); nothing was saved`
            );
        }

        if (attempt.outcome === "busy") {
            await Bun.sleep(ARBITER_BUSY_WAIT_MS);
        }

        // Another writer (the window, a second CLI) saved while the ops ran: they run again on its file, with the
        // measurements they had, so neither edit is lost.
        const measured = edit.facts;
        opened = await openProject(value);
        log.info(
            { path: opened.path, revision: opened.project.revision, by: opened.project.updatedBy, replay },
            "the edit changed on disk since it was read; the ops run again on the newer file"
        );
        edit = await computeEdit({
            project: opened.project,
            ops,
            fresh: opened.fresh,
            facts: measured,
            recordedMarkers: recordedMarkersOf(opened),
        });
    }

    log.debug({ path: opened.path, ops: ops.map((op) => op.op), warnings: edit.warnings }, "edit applied");
    return {
        path: opened.path,
        project: saved,
        fresh: false,
        saved: true,
        ...(edit.removedIdleUs.length ? { removedIdleUs: edit.removedIdleUs } : {}),
        ...(edit.loudness ? { loudness: edit.loudness } : {}),
        ...(edit.warnings.length ? { warnings: edit.warnings } : {}),
    };
}

/** The refusal of an edit that named `baseRevision` while the edit is at another one. */
function notAtBase(revision: number, baseRevision: number): RpcError {
    return new RpcError(RPC_ERRORS.staleRevision, `the edit is at revision ${revision}, not ${baseRevision}`);
}

/** The revision of the edit file now, or null when it has none. */
function diskRevision(path: string): number | null {
    return existsSync(path) ? readProject(path).revision : null;
}

/**
 * Runs `write` only while the edit file is still at `expected` (null: no file yet). The check and the write are one
 * synchronous step under the path's arbiter, so no writer in this process, and no TypeScript writer in another one,
 * saves between them. `moved`: another writer saved since; `busy`: another process is saving it now.
 */
function saveIfAt<T>(
    path: string,
    expected: number | null,
    write: () => T
): { outcome: "saved"; value: T } | { outcome: "moved" | "busy" } {
    try {
        return withPathArbitrationSync(path, () =>
            diskRevision(path) === expected ? { outcome: "saved", value: write() } : { outcome: "moved" }
        );
    } catch (error) {
        if (isArbitrationBusy(error)) {
            log.debug({ error, path }, "another process saves the edit now");
            return { outcome: "busy" };
        }

        throw error;
    }
}

/** The items of an edit that never show because their whole time is cut (check()'s first kind of issue). */
/** One cost of a cut: the item it is about and what it costs, so a text cut shorter again is a new one. */
function costKey(issue: EditIssue): string {
    return `${issue.item}\n${issue.message}`;
}

/** The cached transcript's lines (with word times when the provider gave them); throws when there is none. */
export function readTranscriptSegments(project: EditProject): TranscriptSegment[] {
    const cache = transcriptCachePath(project.source.video);

    if (!existsSync(cache)) {
        throw new Error(
            "this movie has no transcript yet; transcribe it first with movie.transcript() (the movies REPL toolset)"
        );
    }

    return transcriptFileSchema.parse(SafeJSON.parse(readFileSync(cache, "utf8"), { strict: true })).segments;
}

/**
 * The filler lists the meetings config holds (`languages.<code>.fillers`). A config that cannot be read leaves the
 * shipped lists in place, so a movie that is no meeting still edits.
 */
async function configuredFillerLists(): Promise<FillerLists | undefined> {
    try {
        return fillerListsOf((await new MeetingsConfigStore().read()).languages);
    } catch (err) {
        log.warn({ err }, "meetings config not readable; cutFillers uses the shipped filler lists");
        return undefined;
    }
}

/**
 * What `cutWords` or `cutFillers` would cut, without saving: each cut with its source range, the line it is in, whether
 * its time is estimated, and where it plays in the edit now (null when that part is cut already).
 */
export async function previewTranscriptCuts(
    value: string,
    op: Extract<EditOp, { op: "cutWords" | "cutFillers" }>
): Promise<Array<CutMatch & { plays: number | null }>> {
    const { project } = await openProject(value);
    const segments = readTranscriptSegments(project);
    const lists = op.op === "cutFillers" ? await configuredFillerLists() : undefined;
    const cuts =
        op.op === "cutWords"
            ? wordCuts({
                  segments,
                  atSec: timeToUs(op.at) / 1_000_000,
                  words: op.words,
                  occurrence: op.occurrence,
                  padMs: op.padMs,
              })
            : fillerCuts({
                  segments,
                  fillers: fillerList({ language: op.language, words: op.words, level: op.level, lists }),
                  padMs: op.padMs,
              });
    return cuts.map((cut) => {
        const plays = outputTimeOf(project, cut.fromUs);
        return { ...cut, plays: plays === undefined ? null : Math.round(plays / 1000) / 1000 };
    });
}

/** A transcript line as `cutWords` reads it: its source seconds, where it plays now, and its words. */
export interface TranscriptLineWords {
    start: number;
    end: number;
    text: string;
    /** Output seconds where the line starts in the edit now; null when that moment is cut. */
    plays: number | null;
    /** `fold` is the form `cutWords` matches (lowercase, no punctuation around it); times are source seconds. */
    words: Array<{
        word: string;
        fold: string;
        start: number;
        end: number;
        estimated: boolean;
        /** The level at which `cutFillers` takes this word; absent for every other word. */
        filler?: FillerLevel;
        /** What the corrected line says here, "" when the word before says it too. Absent while it says what was heard. */
        now?: string;
        /** The corrected line leaves the word out: he says it, and no caption shows it. */
        hidden?: true;
    }>;
}

/**
 * The words of each transcript line (or only of the line spoken at `at`), as `cutWords` splits and times them, so a
 * caller can pick words and send `{ op: "cutWords", at, words, occurrence }` without splitting a line itself.
 */
export async function transcriptWords(value: string, options: { at?: TimeValue } = {}): Promise<TranscriptLineWords[]> {
    const { project } = await openProject(value);
    const segments = readTranscriptSegments(project);
    const lists = await configuredFillerLists();
    const levels = FILLER_LEVELS.map((level) => ({
        level,
        words: new Set(fillerList({ level, lists }).map(foldWord)),
    }));
    const picked =
        options.at === undefined ? segments : [lineAt(segments, timeToUs(options.at) / 1_000_000)].filter(Boolean);
    const owned = new Set(segments.map(({ start }) => transcriptFixKey(start)));

    return picked.flatMap((segment) => {
        if (!segment) {
            return [];
        }

        const plays = outputTimeOf(project, Math.round(segment.start * 1_000_000));
        const spans = wordSpans(segment);
        const fix = lineFixOf(project.transcript?.fixes ?? {}, segment.start, owned);
        const now =
            fix === undefined
                ? undefined
                : wordsNow(
                      spans.map(({ word }) => word),
                      fix
                  );
        return [
            {
                start: segment.start,
                end: segment.end,
                text: segment.text.trim(),
                plays: plays === undefined ? null : Math.round(plays / 1000) / 1000,
                words: spans.map((span, index) => {
                    const fold = foldWord(span.word);
                    const filler = levels.find((each) => each.words.has(fold))?.level;
                    const says = now?.[index];
                    return {
                        ...span,
                        fold,
                        ...(filler ? { filler } : {}),
                        ...(says === null
                            ? { hidden: true as const }
                            : says === undefined || says === span.word.trim()
                              ? {}
                              : { now: says }),
                    };
                }),
            },
        ];
    });
}

/**
 * A measurement of the movie that the analysis cache keeps, so that an op that was read ahead finds it in its turn.
 * `of` is all that the answer depends on besides the movie.
 */
async function measuredOnce<T>({
    video,
    name,
    of,
    schema,
    measure,
}: {
    video: string;
    name: string;
    of: Record<string, unknown>;
    schema: z.ZodType<T>;
    measure: () => Promise<T>;
}): Promise<T> {
    // A movie that is not there has no content key; the measurement says so in its own words.
    return existsSync(video)
        ? cachedAnalysis({ video, name, key: SafeJSON.stringify(of), schema, compute: measure })
        : measure();
}

const idleSchema = z.array(z.tuple([z.number(), z.number()]));

/** What an op needs measured on the movie before it applies: idle stretches, the loudness, or the transcript. */
async function probeFacts({
    project,
    op,
    audioFacts,
    playheadUs,
}: {
    project: EditProject;
    op: EditOp;
    audioFacts?: AudioFacts;
    playheadUs?: number;
}): Promise<OpFacts> {
    if ((op.op === "audioLane" || op.op === "audioMute" || op.op === "audioUnmute") && !project.audio.lanes) {
        return { audioFacts: audioFacts ?? (await audioFactsOf(project.source.video, { prepare: true })) };
    }

    if (op.op === "layerAdd") {
        const facts: OpFacts = op.startUs === undefined && playheadUs !== undefined ? { playheadUs } : {};
        if (op.kind === "video" && op.file !== undefined && op.endUs === undefined) {
            const info = await probeVideo({
                input: resolve(dirname(project.source.video), op.file),
                limits: EDITOR_VIDEO_LIMITS,
                hdr: "allow",
            });
            facts.videoDurationUs = info.durationUs;
        }
        return facts;
    }

    if (op.op === "removeIdle") {
        const { video, durationUs, cursor } = project.source;
        const minUs = op.minSeconds * 1_000_000;
        const keepUs = op.keepSeconds * 1_000_000;
        const { include, mutedTracks } = project.audio;
        const pointer = cursor && existsSync(cursor) ? [cursor, statSync(cursor).size, statSync(cursor).mtimeMs] : null;
        return {
            idleUs: await measuredOnce({
                video,
                name: "idle",
                of: { durationUs, minUs, keepUs, include, mutedTracks, pointer },
                schema: idleSchema,
                measure: () => findIdle({ video, durationUs, minUs, keepUs, audio: project.audio, cursor }),
            }),
        };
    }

    if (op.op === "normalize") {
        // What the export plays of the recording's own sound: the kept clips at their speed, from the cleaned copy the
        // export renders from when denoise is on (music, voiceovers and the click keep their own volume).
        const denoise = project.audio.denoise;
        const cleaned = denoise ? denoisedSourcePath(project.source.video, denoise) : undefined;
        let video = cleaned && existsSync(cleaned) ? cleaned : project.source.video;
        const facts = project.audio.lanes ? (audioFacts ?? (await recordingLaneFacts(project))) : undefined;
        let lanes = project.audio.lanes;
        if (lanes && facts && denoise) {
            const clean = await cleanRecordingAudio({ project, facts, settings: denoise });
            video = clean.path;
            lanes = clean.lanes;
        }
        const heard = {
            mutedTracks: project.audio.mutedTracks,
            clips: project.clips.map(({ fromUs, toUs, speed }) => ({ fromUs, toUs, speed })),
            ...(facts && lanes
                ? {
                      mix: {
                          lanes: recordingLaneInputs({ video, lanes, facts }),
                          durationUs: project.source.durationUs,
                      },
                  }
                : {}),
        };
        return {
            loudnessLufs: await measuredOnce({
                video,
                name: "loudness",
                of: heard,
                schema: z.number().nullable(),
                measure: async () => (await integratedLoudness({ video, ...heard })) ?? null,
            }),
        };
    }

    if (op.op === "denoise" && op.enabled !== false && existsSync(project.source.video)) {
        return { audioTracks: await audioTrackCount(project.source.video) };
    }

    // A muted track the movie does not have mutes nothing; a probe that fails refuses nothing.
    if (op.op === "mute" && op.muted !== false && existsSync(project.source.video)) {
        const audioTracks = await audioTrackCount(project.source.video).catch((error: unknown) => {
            log.debug({ error, video: project.source.video }, "no audio track count to check the muted track against");
            return undefined;
        });
        return audioTracks === undefined ? {} : { audioTracks };
    }

    if (op.op === "cutWords" || op.op === "cutFillers") {
        const fillerLists = op.op === "cutFillers" ? await configuredFillerLists() : undefined;
        return { transcript: readTranscriptSegments(project), ...(fillerLists ? { fillerLists } : {}) };
    }

    // R4 voiceover clips: the clip's length, so ducking and the lists know where it ends.
    if (op.op === "voiceover" && op.file !== undefined) {
        return { voiceoverDurationUs: await audioFileDurationUs(voiceoverFile(op.file)) };
    }

    // A fix is keyed by its line's start; without a transcript the time is taken as that start.
    if (op.op === "fixLine" && existsSync(transcriptCachePath(project.source.video))) {
        return { transcript: readTranscriptSegments(project) };
    }

    // fx B (round 4): the screen text's private data, and the typing and waiting stretches (both cached).
    // CLI-F4: a text, a pattern or a name no screen text matched is a warning of the edit, not a stderr line.
    if (op.op === "hidePrivate") {
        const { hits, warnings } = await privateHitsOf(project, {
            names: op.names,
            exclude: op.exclude,
            excludeFixed: op.excludeFixed,
        });
        return { privateHits: hits, ...(warnings.length > 0 ? { textMisses: warnings } : {}) };
    }

    if (op.op === "hideText") {
        const { hits, warnings } = await textHitsOf(project, {
            text: op.text,
            pattern: op.pattern,
            unit: op.unit,
            texts: op.texts,
            patterns: op.patterns,
            exclude: op.exclude,
            excludeFixed: op.excludeFixed,
            // R8 6: from/to read only that part of the screen.
            scan: scanOf(op.from, op.to),
        });
        return { textHits: hits, ...(warnings.length > 0 ? { textMisses: warnings } : {}) };
    }

    if (op.op === "speedUpWaits") {
        return { waits: await waitsOf(project, { minSeconds: op.minSeconds, maxArea: op.maxArea }) };
    }

    return {};
}

/** At most this many steps are kept in the undo file; the oldest goes first. */
export const UNDO_STEPS = 30;

const undoStepSchema = z.object({
    before: savedProjectSchema,
    afterRevision: z.number().int().nonnegative(),
    /** The ops of the change; absent in a file from before it was kept. */
    ops: z.array(z.string()).optional(),
});
/** One change to undo: the edit as it was before it, and the revision the change saved. */
export type UndoStep = z.infer<typeof undoStepSchema>;

const redoStepSchema = z.object({
    /** The edit as the undo found it, which a redo writes back. */
    after: savedProjectSchema,
    /** The revision the undo saved: a redo is refused once the edit moved past it. */
    undoneRevision: z.number().int().nonnegative(),
    ops: z.array(z.string()).optional(),
});
export type RedoStep = z.infer<typeof redoStepSchema>;

/** `redo` came later than `steps`; a file without it has nothing to redo. Any new change writes `steps` alone. */
const undoFileSchema = z.object({
    steps: z.array(undoStepSchema).default([]),
    redo: z.array(redoStepSchema).default([]),
});

/** `<edit>.undo.json` beside the edit: the agent's and the CLI's undo steps, so an undo outlives one process. */
function undoPath(editPath: string): string {
    return editPath.replace(/\.json$/, ".undo.json");
}

/** The undo file's steps, oldest first; a file that does not read is no steps. */
export function readUndoSteps(editPath: string): UndoStep[] {
    return readUndo(editPath);
}

/** Replaces the undo file's steps (the newest `UNDO_STEPS` of them). */
export function writeUndoSteps(editPath: string, steps: readonly UndoStep[]): void {
    atomicWriteFileSync(undoPath(editPath), SafeJSON.stringify({ steps: steps.slice(-UNDO_STEPS) }));
}

/** The undo file's steps and its redo list, as the service session keeps them while it holds the edit. */
export function readUndoJournal(editPath: string): { steps: UndoStep[]; redo: RedoStep[] } {
    return readJournal(editPath);
}

/** Replaces the undo file's steps and redo list (the newest `UNDO_STEPS` of each). */
export function writeUndoJournal(
    editPath: string,
    journal: { steps: readonly UndoStep[]; redo: readonly RedoStep[] }
): void {
    atomicWriteFileSync(
        undoPath(editPath),
        SafeJSON.stringify({ steps: journal.steps.slice(-UNDO_STEPS), redo: journal.redo.slice(-UNDO_STEPS) })
    );
}

function readUndo(editPath: string): UndoStep[] {
    return readJournal(editPath).steps;
}

function readJournal(editPath: string): { steps: UndoStep[]; redo: RedoStep[] } {
    const path = undoPath(editPath);

    if (!existsSync(path)) {
        return { steps: [], redo: [] };
    }

    try {
        return undoFileSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
    } catch (error) {
        log.debug({ error, path }, "the undo file does not read; it starts again empty");
        return { steps: [], redo: [] };
    }
}

/** Remembers the edit as it was before a change that saved `afterRevision`. */
export function pushUndo({
    editPath,
    before,
    afterRevision,
    ops,
}: {
    editPath: string;
    before: EditProject;
    afterRevision: number;
    ops: string[];
}): void {
    const steps = [...readUndo(editPath), { before, afterRevision, ops }].slice(-UNDO_STEPS);
    atomicWriteFileSync(undoPath(editPath), SafeJSON.stringify({ steps }));
}

/** How many steps the edit has to undo now. */
export function undoDepth(editPath: string): number {
    return ownedEdit(editPath)?.undoDepth ?? readUndo(editPath).length;
}

export { EXPORT_FORMATS, type ExportFormat };

function isExportFormat(value: string): value is ExportFormat {
    return EXPORT_FORMATS.some((format) => format === value);
}

/**
 * The format an export makes: the asked one, else the out file's extension, else the edit's export.format, else mp4.
 * A whole export and a part both use it, so `--out clip.mp4` writes an MP4 whatever format the window picked. An
 * unknown extension comes back as it is, for the caller to refuse (`formatRefusal`).
 */
export function askedExportFormat({
    format,
    out,
    project,
}: {
    format?: ExportFormat;
    out?: string;
    project: { export: { format?: ExportFormat } };
}): string {
    return format ?? (out ? extname(out).slice(1).toLowerCase() : (project.export.format ?? "mp4"));
}

function formatRefusal(asked: string): { ok: false; error: string } {
    return { ok: false, error: `the format is one of ${EXPORT_FORMATS.join(", ")} (got "${asked}")` };
}

/**
 * The default export name, the same rule as the window's EditExporter.defaultName: the title of the recording.json
 * beside the movie (one the schema refuses too), with / and : made -, spaces and dots trimmed from both ends, cut to
 * 80 characters as the eye counts them ("cursor test 1"); else `<movie>-edited` for a plain movie.
 */
export function defaultExportName(video: string): string {
    const title = readRecordingManifestSafe(dirname(video))?.raw.title;
    const safe = (typeof title === "string" ? title : "").replace(/[/:]/g, "-").replace(/^[\s.]+|[\s.]+$/gu, "");
    const kept = [...new Intl.Segmenter().segment(safe)]
        .slice(0, 80)
        .map((part) => part.segment)
        .join("");
    return kept || `${basename(video, extname(video))}-edited`;
}

// R5 3 export overwrite, progress, size
/** The export's own settings for one run, beside where it goes. */
export interface ExportRun {
    /** Replace the file at the target instead of refusing it; the new movie is written beside it and moved over it. */
    overwrite?: boolean;
    /** The exported picture's exact size in pixels: one side, the other follows the movie's (or the frame's) shape. */
    size?: { width?: number; height?: number };
    /** At most this many frames a second. An app built before the option ignores it. */
    fps?: number;
    /** The share done (0 to 1), about once a percent while the movie renders. */
    onProgress?: (fraction: number) => void;
}

/** `--fps 30`: a number of frames a second from 1 to 240. */
export function parseExportFps(raw: string): number {
    const fps = Number(raw);

    if (!(fps >= 1 && fps <= 240)) {
        throw new Error(`--fps takes a number from 1 to 240 (got "${raw}")`);
    }

    return fps;
}

/** "1920x1080", "1920x" (a width) or "x1080" (a height), as `--size` takes it. */
export function parseExportSize(raw: string): { width?: number; height?: number } {
    const match = /^\s*(\d*)\s*[xX×]\s*(\d*)\s*$/.exec(raw);
    const width = match?.[1] ? Number(match[1]) : undefined;
    const height = match?.[2] ? Number(match[2]) : undefined;

    if (!match || (width === undefined && height === undefined)) {
        throw new Error(`--size takes WIDTHxHEIGHT, WIDTHx or xHEIGHT in pixels (got "${raw}")`);
    }

    for (const side of [width, height]) {
        if (side !== undefined && (side < 16 || side > 8192)) {
            throw new Error(`a --size side is 16 to 8192 pixels (got "${raw}")`);
        }
    }

    return { ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) };
}

/** An onProgress that hands `print` one line per 10 % ("export 30%"). */
export function exportProgressPrinter(print: (line: string) => void): (fraction: number) => void {
    let shown = -1;
    return (fraction) => {
        const tenth = Math.floor(Math.min(1, Math.max(0, fraction)) * 10);

        if (tenth > shown) {
            shown = tenth;
            print(`export ${tenth * 10}%`);
        }
    };
}

/**
 * Renders into `target`. Without `overwrite` an existing target is refused before any work. With it the movie is
 * rendered into a hidden file beside the target and moved over it in one step, so a failed render leaves the old file.
 */
export async function renderInto({
    target,
    overwrite,
    inputs,
    render,
}: {
    target: string;
    overwrite?: boolean;
    /** The files the export reads (exportInputsOf); the target may be none of them, overwrite or not. */
    inputs: string[];
    render: (out: string) => Promise<ExportAnswer>;
}): Promise<ExportAnswer & { replaced?: boolean }> {
    // The renderer's own check sees only the staging name, and the move below would replace the recording itself.
    const refused = overwritesInput(target, inputs);

    if (refused) {
        return refused;
    }

    const exists = existsSync(target);

    if (exists && !overwrite) {
        return {
            ok: false,
            error: `${target} exists already; the export never overwrites a file unless asked (overwrite: true, --overwrite)`,
        };
    }

    if (!overwrite) {
        return render(target);
    }

    const staging = join(dirname(target), `.${basename(target, extname(target))}.rendering${extname(target)}`);
    // A staging file is only ever this function's own leftover from a run that died before its move.
    await rm(staging, { force: true });
    const answer = await render(staging);

    if (!answer.ok || !answer.path) {
        await rm(staging, { force: true });
        return answer;
    }

    await rename(answer.path, target);
    log.debug({ target, replaced: exists }, "the export moved over its target");
    return { ...answer, path: target, ...(exists ? { replaced: true } : {}) };
}

/**
 * The path as the disk names it: symlinks followed (/tmp is /private/tmp) and the case the file has on a
 * case-insensitive volume. A path that does not exist yet keeps its name under its folder's real path.
 */
function canonicalPath(path: string): string {
    const absolute = resolve(path);

    if (existsSync(absolute)) {
        return realpathSync.native(absolute);
    }

    const folder = dirname(absolute);
    return existsSync(folder) ? join(realpathSync.native(folder), basename(absolute)) : absolute;
}

/** The refusal for a target that is one of the export's inputs (the window's ExportError.overwritesInput words). */
function overwritesInput(target: string, inputs: string[]): ExportAnswer | undefined {
    const canonicalTarget = canonicalPath(target);
    const input = inputs.find((path) => canonicalPath(path) === canonicalTarget);
    return input ? { ok: false, error: `the export would overwrite its input ${input}; pick another file` } : undefined;
}

/** The source movie and every media input an export must never replace. */
export function exportInputsOf(project: EditProject, facts?: AudioFacts): string[] {
    const video = project.source.video;
    return [
        video,
        ...(project.camera ? [cameraMoviePath(project.camera, video)] : []),
        ...(project.audio.music ? [resolve(dirname(video), project.audio.music.file)] : []),
        ...(project.audio.voiceovers ?? []).map((voiceover) => resolve(dirname(video), voiceover.file)),
        ...(project.audio.lanes ?? facts?.mixedFrom ?? []).flatMap((lane) =>
            lane.file ? [resolve(dirname(video), lane.file)] : []
        ),
        ...proxyAudioInputPaths(video),
        ...(project.layers?.media ?? []).map((layer) => resolve(dirname(video), layer.file)),
    ];
}

/** `<stem>.<ext>`, or `-2`, `-3`…: an export never overwrites a file. */
function freeOutput(stem: string, extension: string): string {
    for (let index = 1; ; index++) {
        const candidate = `${stem}${index === 1 ? "" : `-${index}`}.${extension}`;

        if (!existsSync(candidate)) {
            return candidate;
        }
    }
}

/** `path` with `~/` as the home folder and a relative path resolved against `base`. */
function absoluteFrom(path: string, base: string): string {
    return resolve(base, path.replace(/^~(?=[/\\]|$)/, homedir()));
}

/**
 * The file an export writes: one rule for the CLI, the REPL, the service, Copy as GIF and the window
 * (EditExporter.outputURL). `out` wins (`~/` is the home folder, a relative path is against the caller's `cwd`); else
 * the file chosen in the editor (`export.output`, stored absolute; an older relative one is against the movie's folder);
 * else the default name beside the movie, with "-2", "-3" unless `overwrite`. The extension always follows the format,
 * so `--out x.mov` of an MP4 writes `x.mp4`. A part without `out` is `<whole name>-part-<from>-<to>` (output seconds,
 * one decimal) in the whole target's folder, so it never takes the whole edit's file.
 */
export function exportTargetOf({
    project,
    format,
    out,
    overwrite,
    part,
    cwd = process.cwd(),
}: {
    /** Only the movie and the chosen file are read, so a caller without the whole edit can ask too. */
    project: { source: { video: string }; export: { output: string } };
    format: ExportFormat;
    out?: string;
    overwrite?: boolean;
    part?: { fromUs: number; toUs: number };
    cwd?: string;
}): string {
    const withFormat = (stem: string) => `${stem}.${format}`;
    const stemOf = (path: string) => join(dirname(path), basename(path, extname(path)));

    if (out) {
        return withFormat(stemOf(absoluteFrom(out, cwd)));
    }

    const video = project.source.video;
    const chosen = project.export.output ? stemOf(absoluteFrom(project.export.output, dirname(video))) : "";
    const whole = chosen || join(dirname(video), defaultExportName(video));
    const stem = part
        ? `${whole}-part-${(part.fromUs / 1_000_000).toFixed(1)}-${(part.toUs / 1_000_000).toFixed(1)}`
        : whole;
    return chosen || overwrite ? withFormat(stem) : freeOutput(stem, format);
}

/**
 * Renders the edit with the editor's renderer; a GIF or WebM is made from that movie by ffmpeg (10 fps and at most
 * 960 wide for a GIF). The intermediate movie lives in a temporary folder and is removed.
 */
/**
 * Writes the edit's subtitles (the cached transcript with its fixes) to `out` as SubRip or WebVTT, beside the movie
 * under its export's name by default. The cues are on the clock of the export they go with: a whole export plays the
 * intro card first, so every cue moves by its length; `clock: "output"` keeps the movie's own times. `part` keeps the
 * lines of an exported part, moved to start at 0 (a part plays no cards).
 */
export async function writeSubtitles({
    value,
    format,
    out,
    part,
    clock,
}: {
    value: string;
    format: SubtitleFormat;
    out?: string;
    part?: { fromUs: number; toUs: number };
    clock?: Exclude<EditClock, "source">;
}): Promise<{ path: string; cues: number; format: SubtitleFormat }> {
    const opened = await openProject(value);
    const cache = transcriptCachePath(opened.project.source.video);

    if (!existsSync(cache)) {
        throw new Error(
            "this movie has no transcript yet; run movie.transcript(), or Transcribe under Captions in the editor, first"
        );
    }

    const lines = transcriptLines(SafeJSON.parse(readFileSync(cache, "utf8"), { strict: true }), opened.project);
    // R4 9 intro card: the renderer plays it before the movie.
    const shift = part || clock === "output" ? 0 : cardsLeadUs(opened.project);
    const cues = subtitleCues(lines, opened.project, part).map((cue) =>
        shift ? { ...cue, fromUs: cue.fromUs + shift, toUs: cue.toUs + shift } : cue
    );
    const path = out
        ? resolve(out)
        : join(dirname(opened.project.source.video), `${defaultExportName(opened.project.source.video)}.${format}`);
    atomicWriteFileSync(path, formatSubtitles(cues, format));
    log.debug({ path, cues: cues.length, format, part, shift }, "subtitles written");
    return { path, cues: cues.length, format };
}

/**
 * Puts the recording's markers into an MP4 as chapters (players list them; QuickTime under View → Chapters): a
 * stream copy through ffmpeg into a file beside it, then moved over it. Answers how many it wrote; 0 leaves the movie.
 * A whole export's chapters are on its own clock (exportChapterPoints: the intro card's title at 0:00, every marker
 * after the card); a part plays no cards, so its chapters are the edit's, moved to start at the part.
 */
export async function embedChapters({
    value,
    movie,
    part,
}: {
    value: string;
    movie: string;
    part?: { fromUs: number; toUs: number };
}): Promise<number> {
    const opened = await openProject(value);
    const chapters = part
        ? chaptersOfPart(exportChapterPoints(opened, { minSeconds: EMBEDDED_CHAPTER_MIN_SECONDS, clock: "output" }), {
              from: part.fromUs / 1_000_000,
              to: part.toUs / 1_000_000,
          })
        : exportChapterPoints(opened, { minSeconds: EMBEDDED_CHAPTER_MIN_SECONDS });

    if (chapters.length === 0) {
        return 0;
    }

    const info = await probeVideo({ input: movie, limits: EDITOR_VIDEO_LIMITS, hdr: "allow" });
    const scratch = await mkdtemp(join(tmpdir(), "recorder-chapters-"));

    try {
        const metadata = join(scratch, "chapters.txt");
        const withChapters = join(dirname(movie), `.${basename(movie)}.chapters${extname(movie)}`);
        atomicWriteFileSync(metadata, chapterMetadata(chapters, info.durationUs / 1_000_000));
        await runVideoCommand({
            command: [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                movie,
                "-f",
                "ffmetadata",
                "-i",
                metadata,
                "-map",
                "0",
                "-map_metadata",
                "1",
                "-map_chapters",
                "1",
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                withChapters,
            ],
            timeoutMs: 10 * 60_000,
        });
        await rename(withChapters, movie);
        log.debug({ movie, chapters: chapters.length, part }, "chapters put into the movie");
        return chapters.length;
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}

/**
 * What an export does after the movie is written, by the edit's settings: the subtitle file beside it and the
 * markers as chapters in an MP4. A missing transcript or a failed chapter step is a warning, never a failed export.
 * `part`: the movie holds only that part of the edit (the window's I and O), which has no intro or end card.
 */
export async function finishExport({
    value,
    answer,
    subtitles,
    part,
    rendered,
}: {
    value: string;
    answer: ExportAnswer;
    subtitles?: SubtitleFormat;
    part?: { fromUs: number; toUs: number };
    /** The edit the movie was rendered from, when the edit of `value` may have changed since. */
    rendered?: EditProject;
}): Promise<ExportAnswer & { subtitles?: string; chapters?: number; warnings?: string[] }> {
    if (!answer.ok || !answer.path) {
        return answer;
    }

    const movie = answer.path;

    // Nothing to add subtitles or chapters to: said as an error, not as warnings under a success.
    if (!existsSync(movie)) {
        throw new Error(`${movie} does not exist; export the movie first (${toolCommand("recorder export", value)})`);
    }

    // Both writers read an edit file, so the rendered edit gets a short-lived one of its own.
    const scratch = rendered ? await mkdtemp(join(tmpdir(), "recorder-finish-")) : undefined;
    const source = scratch ? join(scratch, "rendered.edit.json") : value;

    if (rendered) {
        writeProject(source, rendered);
    }

    const { project } = await openProject(source);
    // The Export tab hides the subtitle file for a GIF, so the edit's default writes none beside one; an ask still does.
    const isGif = extname(movie).toLowerCase() === ".gif";
    const format = subtitles ?? (isGif ? undefined : project.export.subtitles);
    const warnings = [...(answer.warnings ?? [])];
    // R4 9 intro card: the renderer plays it before the movie, so writeSubtitles and embedChapters move a whole
    // export's subtitles and chapters by its length. A part is a clip of the movie without the cards on every route
    // (exportAs here, the window's exportedProject), so it starts at the part's first frame.
    const extras: { subtitles?: string; chapters?: number } = {};

    if (format) {
        const out = join(dirname(movie), `${basename(movie, extname(movie))}.${format}`);

        try {
            extras.subtitles = (await writeSubtitles({ value: source, format, out, part })).path;
        } catch (error) {
            log.debug({ error, value }, "no subtitles beside the export");
            warnings.push(`no subtitles: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    if (extname(movie).toLowerCase() === ".mp4" && project.export.chapters !== false) {
        try {
            const count = await embedChapters({ value: source, movie, part });

            if (count) {
                extras.chapters = count;
            }
        } catch (error) {
            log.warn({ error, movie }, "the chapters could not be put into the movie");
            warnings.push(`no chapters: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    if (scratch) {
        await rm(scratch, { recursive: true, force: true });
    }

    return { ...answer, ...extras, ...(warnings.length ? { warnings } : {}) };
}

/**
 * The edit a denoised export renders: the cleaned movie as its source, no denoise left, the camera file absolute (the
 * copy sits in a scratch folder), and the markers set while it recorded (`recordedMarkersOf`, the reader the MP4
 * chapters use) folded into its own markers. The renderer reads those from the recording.json beside the source movie,
 * and `.denoise/` has none, so without them the progress bar lost them. A label is clipped to the edit markers' cap,
 * and a marker without a label or before the movie's start is left out, so the copy stays a valid edit.
 */
export function denoisedRenderProject(options: {
    opened: OpenedProject;
    cleanedPath: string;
    cleanedLanes?: EditProject["audio"]["lanes"];
}): EditProject {
    const { project } = options.opened;
    const { denoise: _denoise, ...audio } = project.audio;
    const camera = project.camera;
    const recorded = recordedMarkersOf(options.opened).flatMap((marker, index): EditMarker[] => {
        const label = marker.label.trim().slice(0, editMarkerSchema.shape.label.maxLength ?? undefined);

        if (!label || marker.atMs < 0) {
            log.debug({ marker }, "a recorded marker the edit markers cannot hold is left out of the render copy");
            return [];
        }

        return [{ id: `recorded-${index}`, atUs: Math.round(marker.atMs * 1000), label }];
    });
    const markers = [...recorded, ...(project.markers ?? [])].sort((a, b) => a.atUs - b.atUs);
    const folder = dirname(project.source.video);

    return {
        ...project,
        source: { ...project.source, video: options.cleanedPath },
        ...(camera ? { camera: { ...camera, file: resolve(folder, camera.file) } } : {}),
        ...(project.layers
            ? {
                  layers: {
                      ...project.layers,
                      media: project.layers.media.map((layer) => ({ ...layer, file: resolve(folder, layer.file) })),
                  },
              }
            : {}),
        audio: {
            ...audio,
            ...(options.cleanedLanes !== undefined
                ? { lanes: options.cleanedLanes }
                : audio.lanes
                  ? {
                        lanes: audio.lanes.map((lane) =>
                            lane.file ? { ...lane, file: resolve(folder, lane.file) } : lane
                        ),
                    }
                  : {}),
            ...(audio.music ? { music: { ...audio.music, file: resolve(folder, audio.music.file) } } : {}),
            ...(audio.voiceovers
                ? { voiceovers: audio.voiceovers.map((clip) => ({ ...clip, file: resolve(folder, clip.file) })) }
                : {}),
        },
        ...(markers.length ? { markers } : {}),
    };
}

/** Read live facts or retain the saved proxy-track replacements when their original files are missing. */
export async function recordingLaneFacts(project: EditProject, prepare = false): Promise<AudioFacts> {
    return (
        (await editorAudioFacts({ project, prepare })) ?? {
            movieTracks: await audioTrackCount(project.source.video),
            mixedFrom: [],
        }
    );
}

/** File lanes stand in for proxy track 0 and use its noise reduction choice and strength. */
async function cleanRecordingAudio(options: {
    project: EditProject;
    facts: AudioFacts;
    settings: NonNullable<EditProject["audio"]["denoise"]>;
}): Promise<{ path: string; made: boolean; lanes: EditProject["audio"]["lanes"] }> {
    const { project, facts, settings } = options;
    const source = project.source.video;
    const signal = requestSignal();
    const clean =
        facts.movieTracks > 0
            ? await ensureDenoisedSource({ source, settings, signal })
            : { path: source, made: false };
    const lanes = project.audio.lanes ?? (facts.mixedFrom.length ? audioLanesOf(project, facts) : undefined);
    const needsSidecars = settings.tracks?.includes(0) ?? true;
    if (!lanes) {
        return { ...clean, lanes };
    }
    const adjusted = [];
    for (const lane of lanes) {
        if (!lane.file) {
            adjusted.push(lane);
            continue;
        }
        const file = resolve(dirname(source), lane.file);
        if (
            needsSidecars &&
            (lane.source === "mic" || lane.source === "system") &&
            !lane.muted &&
            lane.volume > 0 &&
            existsSync(file)
        ) {
            const { path } = await ensureDenoisedSource({
                source: file,
                settings: { ...settings, tracks: [0] },
                signal,
            });
            adjusted.push({ ...lane, file: path });
        } else {
            adjusted.push({ ...lane, file });
        }
    }
    return { ...clean, lanes: adjusted };
}

/**
 * The noise reduction of the edit made audible before an export: `seconds` (5) of the recording's sound from SOURCE
 * second `atSec`, mixed as the export mixes it (EditRenderer): nothing when the edit's sound is off, else every lane of
 * `audioLanesOf` (the saved lanes, or the ones the movie's tracks and sidecars make, muted tracks included) that is not
 * muted or silent, at its volume times the recording's volume, a sidecar from its offset. Each goes through the
 * filters the export uses (`denoiseFilter`, a sidecar lane at track 0's strength, as `cleanRecordingAudio` cleans it)
 * into one file in the denoise cache beside the movie. The edit's noise reduction is used, or the default strength when
 * it is off. Each new preview removes the earlier ones of the movie; the same start, settings and mix reuse the file.
 */
export async function previewDenoise(
    value: string,
    options: { atSec: number; seconds?: number }
): Promise<{ path: string; fromSec: number; seconds: number; reductionDb: number; made: boolean; removed: number }> {
    const { project } = await openProject(value);

    if (!project.audio.include) {
        throw new Error("the edit's sound is off, so there is nothing to preview");
    }

    const settings = project.audio.denoise ?? denoiseSchema.parse({});
    const source = project.source.video;
    const seconds = options.seconds ?? DENOISE_PREVIEW_SECONDS;
    const fromSec = Math.max(0, Math.round(options.atSec * 1000) / 1000);
    const facts = await recordingLaneFacts(project, false);
    const lanes = audioLanesOf(project, facts);
    const played = new Set(movieTracksPlayed(lanes, facts));
    const cleans = (track: number) => settings.tracks?.includes(track) ?? true;
    const gain = (volume: number) => volume * project.audio.volume;
    const inputs: DenoisePreviewInput[] = [];
    // The renderer mixes music and voiceovers apart; a muted lane or a silent one adds nothing.
    const playing = lanes.filter(
        (lane) => lane.source !== "music" && lane.source !== "voiceover" && !lane.muted && gain(lane.volume) > 0
    );
    const tracks = playing.flatMap((lane) =>
        !lane.file && lane.track !== undefined && played.has(lane.track)
            ? [
                  {
                      track: lane.track,
                      volume: gain(lane.volume),
                      ...(cleans(lane.track) ? { filter: denoiseFilter(settings, lane.track) } : {}),
                  },
              ]
            : []
    );

    if (tracks.length > 0) {
        inputs.push({ file: source, fromSec, tracks });
    }

    for (const lane of playing) {
        const file = lane.file ? resolve(dirname(source), lane.file) : undefined;
        // A lane that starts after the preview's window ends adds nothing to it.
        const laneFromSec = fromSec - lane.offsetMs / 1000;

        if (!file || !existsSync(file) || laneFromSec + seconds <= 0) {
            continue;
        }

        const clean = cleans(0) && (lane.source === "mic" || lane.source === "system");
        inputs.push({
            file,
            fromSec: laneFromSec,
            tracks: [{ track: 0, volume: gain(lane.volume), ...(clean ? { filter: denoiseFilter(settings, 0) } : {}) }],
        });
    }

    const output = denoisePreviewPath({ source, settings, fromSec, seconds, inputs });
    const removed = removeOldDenoisePreviews({ source, keep: output }).length;
    const answer = { path: output, fromSec, seconds, reductionDb: settings.reductionDb, removed };

    if (existsSync(output)) {
        return { ...answer, made: false };
    }

    mkdirSync(dirname(output), { recursive: true });
    const partial = `${output.slice(0, -4)}.${process.pid}.partial.m4a`;

    try {
        await runVideoCommand({
            command: denoisePreviewArgv({ inputs, seconds, output: partial }),
            timeoutMs: 120_000,
        });
        await rename(partial, output);
    } finally {
        await rm(partial, { force: true });
    }

    log.debug({ value, output, fromSec, seconds, inputs: inputs.length, removed }, "made a noise reduction preview");
    return { ...answer, made: true };
}

/**
 * Runs `render` on the edit as it should export: the edit itself, or with `audio.denoise` a copy in a scratch folder
 * (`denoisedRenderProject`) whose source is the cleaned movie (`ensureDenoisedSource`, cached beside the source). The
 * renderer reads the transcript beside its source movie for captions and ducking, so the source's transcript is copied
 * beside the cleaned movie on every export (`syncDenoisedTranscript`), and a new transcription reaches the export.
 */
async function withDenoisedSource<T>(opened: OpenedProject, render: (editPath: string) => Promise<T>): Promise<T> {
    const settings = opened.project.audio.denoise;

    if (!settings) {
        return render(opened.path);
    }

    const source = opened.project.source.video;
    const started = performance.now();
    const facts = opened.audioFacts?.mixedFrom.length
        ? opened.audioFacts
        : await recordingLaneFacts(opened.project, true);
    const cleaned = await cleanRecordingAudio({ project: opened.project, facts, settings });
    log.info(
        { source, cleaned: cleaned.path, made: cleaned.made, ms: Math.round(performance.now() - started) },
        "the export renders from the cleaned sound"
    );
    if (cleaned.path !== source) {
        syncDenoisedTranscript({ transcript: transcriptCachePath(source), copy: transcriptCachePath(cleaned.path) });
    }
    const scratch = await mkdtemp(join(tmpdir(), "recorder-denoise-"));

    try {
        const copy = join(scratch, "denoised.edit.json");
        writeProject(copy, denoisedRenderProject({ opened, cleanedPath: cleaned.path, cleanedLanes: cleaned.lanes }));
        return await render(copy);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}

export async function exportAs(
    value: string,
    options: {
        out?: string;
        format?: ExportFormat;
        part?: { fromUs: number; toUs: number };
        /** A subtitle file beside the export; absent is the edit's export.subtitles (none beside a GIF). */
        subtitles?: SubtitleFormat;
    } & ExportRun = {}
): Promise<ExportAnswer & { subtitles?: string; chapters?: number; warnings?: string[]; replaced?: boolean }> {
    if (options.part) {
        // A part is a trimmed copy of the edit in a scratch folder; the edit on disk stays as it is.
        const whole = await openProject(value);
        // The copy is told the whole edit's answer, so the out extension beats export.format here too.
        const asked = askedExportFormat({ format: options.format, out: options.out, project: whole.project });

        if (!isExportFormat(asked)) {
            return formatRefusal(asked);
        }

        const scratch = await mkdtemp(join(tmpdir(), "recorder-part-"));

        try {
            const copy = join(scratch, "part.edit.json");
            // R4 9 intro and end cards: a part is a clip of the movie, without the cards around it.
            const { cards: _cards, ...trimmed } = partOf(whole.project, options.part.fromUs, options.part.toUs);
            writeProject(copy, trimmed);
            const out = exportTargetOf({
                project: whole.project,
                format: asked,
                out: options.out,
                overwrite: options.overwrite,
                part: options.part,
            });
            log.debug({ value, part: options.part, clips: trimmed.clips.length, out }, "exporting a part of the edit");
            // A part is never recorded in the export ledger, so Copy Movie never hands it out as the movie.
            const answer = await renderExport(copy, {
                out,
                format: asked,
                overwrite: options.overwrite,
                size: options.size,
                fps: options.fps,
                onProgress: options.onProgress,
            });
            // Finished on the whole edit, as the window's `recorder finish --from --to` is, so the chapter current at
            // the part start names 0:00; the trimmed copy has cut the markers before the part.
            return await finishExport({
                value,
                answer,
                subtitles: options.subtitles,
                part: options.part,
                rendered: whole.project,
            });
        } finally {
            await rm(scratch, { recursive: true, force: true });
        }
    }

    const rendered: RenderedExport = { revision: null };
    const answer = await renderExport(value, options, rendered);

    // Copy Movie and a drag hand out only a movie export of the edit as it is now (shareableMovieOf); a GIF is no movie.
    if (answer.ok && answer.path && rendered.format !== undefined && isMovieExportFormat(rendered.format)) {
        await recordExport({ folder: dirname(editPathOf(value)), file: answer.path, revision: rendered.revision });
    }

    // finishExport applies the edit's export.subtitles default, which a GIF leaves out.
    return finishExport({ value, answer, subtitles: options.subtitles, rendered: rendered.project });
}

/** What `renderExport` rendered, for the export ledger: the edit's revision (null without an edit.json) and format. */
interface RenderedExport {
    revision: number | null;
    format?: ExportFormat;
    /** The edit as it was when the render started: the subtitles and chapters are made from it. */
    project?: EditProject;
}

/**
 * Renders the whole edit into its export target in the asked format; finishExport adds the subtitles and chapters.
 * `rendered` gets the edit's revision it rendered and the format, for the export ledger.
 */
async function renderExport(
    value: string,
    options: { out?: string; format?: ExportFormat } & ExportRun,
    rendered: RenderedExport = { revision: null }
): Promise<ExportAnswer & { replaced?: boolean }> {
    const opened = await openProject(value);
    rendered.revision = opened.fresh ? null : opened.project.revision;
    const asked = askedExportFormat({ format: options.format, out: options.out, project: opened.project });

    if (!isExportFormat(asked)) {
        return formatRefusal(asked);
    }

    rendered.format = asked;
    rendered.project = opened.project;

    const host = { size: options.size, fps: options.fps, onProgress: options.onProgress };
    const output = exportTargetOf({
        project: opened.project,
        format: asked,
        out: options.out,
        overwrite: options.overwrite,
    });
    // The denoised render reads a cleaned copy, but the target is still checked against the recording's own files.
    const facts =
        opened.audioFacts ??
        (basename(opened.project.source.video) === PROXY_FILE
            ? await editorAudioFacts({ project: opened.project, prepare: false })
            : undefined);
    const inputs = exportInputsOf(opened.project, facts);
    const refused = overwritesInput(output, inputs);

    if (refused) {
        return refused;
    }

    if (asked === "mp4") {
        if (opened.project.audio.denoise) {
            return renderInto({
                target: output,
                overwrite: options.overwrite,
                inputs,
                render: (to) => withDenoisedSource(opened, (edit) => hostExport({ path: edit, out: to, ...host })),
            });
        }

        const recording = resolveRecording(value);
        return renderInto({
            target: output,
            overwrite: options.overwrite,
            inputs,
            render: (to) => hostExport({ path: recording, out: to, ...host }),
        });
    }

    const format = asked;

    if (opened.fresh) {
        rendered.revision = writeProject(opened.path, opened.project).revision;
    }

    if (existsSync(output) && !options.overwrite) {
        return {
            ok: false,
            error: `${output} exists already; the export never overwrites a file unless asked (overwrite: true, --overwrite)`,
        };
    }

    const started = performance.now();
    const scratch = await mkdtemp(join(tmpdir(), "recorder-export-"));

    try {
        const movie = await withDenoisedSource(opened, (render) =>
            hostExport({ path: render, out: join(scratch, "render.mp4"), ...host })
        );
        const rendered = movie.path;

        if (!movie.ok || !rendered) {
            return movie;
        }

        return await renderInto({
            target: output,
            overwrite: options.overwrite,
            inputs,
            render: async (to) => {
                await runVideoCommand({
                    // The window's render already holds one mixed audio track.
                    command: exportVideoArgv({ input: rendered, output: to, format, audioTracks: 1 }),
                    timeoutMs: 30 * 60_000,
                });
                const bytes = (await stat(to)).size;
                log.debug({ output: to, format, bytes }, "converted the export");
                return {
                    ok: true,
                    path: to,
                    bytes,
                    seconds: Math.round((performance.now() - started) / 10) / 100,
                    warnings: movie.warnings,
                };
            },
        });
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}
