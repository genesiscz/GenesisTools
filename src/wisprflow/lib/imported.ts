import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { cloneOrCopy, type Placement } from "@genesiscz/utils/fs/clone";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { type FileIdentity, FileIdentityCache, fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { calendarSchema, lineShiftSchema, type MeetingCalendar } from "@genesiscz/utils/meetings/record";
import { loadRmConfig, moveToTrash, resolveTarget, rmCallerFromRuntime } from "@genesiscz/utils/rm";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { finalTranscript, parseLive, withoutWordLoops } from "./live";
import { type ListFilter, localAvailable, localMeetingIds, rowLimit } from "./local";
import type { Meeting, MeetingSummary } from "./types";

const { log } = logger.scoped("wisprflow-imported");

const MEETING_FILE = "meeting.json";
/** What a list reads of an import, derived from `meeting.json`: no file of the export. */
const HEAD_FILE = ".head.json";
/** The export's own files, written by `meetings export`. */
const EXPORT_FILES = [MEETING_FILE, "Summary.md", "Transcript.md"] as const;
/** The app's meeting folder files the evidence reader and the audio readers use. */
export const RAW_FILES = [
    "live.ndjson",
    "refined.ndjson",
    "native-language-evidence.json",
    "audio-devices.json",
    "speakers.observations.ndjson",
    ".mic-retained",
    "upload.ogg",
    "mic.m4a",
] as const;
/** The raw files may sit in the export folder itself or in this sub-folder of it. */
const RAW_SUBFOLDER = "wispr-raw";
/** A meeting id names a folder of the store, so it may not walk out of it. */
const MEETING_ID_RE = /^[\w-]+$/;

const participantSchema = z.object({
    speakerId: z.number().optional(),
    name: z.string(),
    origin: z.string().optional(),
    isSelf: z.boolean().optional(),
});

const entrySchema = z.object({
    id: z.string().optional(),
    startSec: z.number().optional(),
    speakerId: z.number().optional(),
    speaker: z.string(),
    text: z.string(),
});

const meetingSchema = z.object({
    id: z.string().regex(MEETING_ID_RE, "a meeting id of letters, digits, '_' and '-'"),
    title: z.string(),
    start: z.string(),
    end: z.string().optional(),
    modifiedAt: z.string().optional(),
    hasTranscript: z.boolean(),
    shareLink: z.string().optional(),
    folders: z.array(z.object({ id: z.string(), name: z.string() })),
    excerpt: z.string().optional(),
    summary: z.string(),
    notes: z.string(),
    participants: z.array(participantSchema),
    transcript: z.array(entrySchema),
    speakerRenamePending: z.boolean().optional(),
    transcriptDraft: z.boolean().optional(),
    lineShifts: z.array(lineShiftSchema).optional(),
    transcriptGap: z
        .object({ refinedUntilSec: z.number(), liveUntilSec: z.number(), appendedLines: z.number() })
        .nullish()
        .transform((gap) => gap ?? undefined),
});

/** `meeting.json` as `tools wisprflow meetings export` writes it. */
const exportSchema = z.object({
    /** Which source answered on the recording Mac: `local`, `mcp`, or `imported` for a re-export. */
    source: z.string(),
    meeting: meetingSchema,
    calendar: calendarSchema.nullish().transform((calendar) => calendar ?? undefined),
});

const headSchema = meetingSchema.omit({ transcript: true, transcriptGap: true, lineShifts: true });

const savedHeadSchema = z.object({
    version: z.literal(1),
    /** The `meeting.json` the head was read from: another identity is another content. */
    identity: z.object({ ino: z.number(), size: z.number(), mtimeMs: z.number(), ctimeMs: z.number() }),
    head: headSchema,
});

export interface ImportedExport {
    source: string;
    meeting: Meeting;
    calendar?: MeetingCalendar;
}

export type ImportStatus = "imported" | "unchanged" | "replaced";

export interface ImportResult {
    status: ImportStatus;
    meetingId: string;
    title: string;
    /** The meeting's folder in the import store. */
    folder: string;
    /** The files put into the store; empty when the same content was there already. */
    copied: Array<{ name: string; from: string; placement: Placement }>;
    /** The known files the export folder lacks. */
    missing: string[];
}

/** A different import of the same meeting is in the store; `--force` replaces it. */
export class ImportConflictError extends Error {
    constructor(
        readonly meetingId: string,
        readonly differing: string[]
    ) {
        super(
            `meeting ${meetingId} is imported already with different content (${differing.join(", ")}); --force replaces it`
        );
        this.name = "ImportConflictError";
    }
}

/** `~/.genesis-tools/wisprflow/imported`: one folder per meeting, laid out like the app's own meeting folder. */
export function importedStoreRoot(): string {
    return toolDataDir("wisprflow", "imported");
}

function parseExport(raw: string, path: string): ImportedExport {
    const parsed = exportSchema.safeParse(SafeJSON.parse(raw, { strict: true }));

    if (!parsed.success) {
        throw new Error(`${path} is not a Wispr Flow meeting export: ${z.prettifyError(parsed.error)}`);
    }

    return parsed.data;
}

/**
 * The export with what this version repairs in a transcript (`finalTranscript`): an export of before 2026-12-26, or of
 * a Mac with an older version, can hold refined lines on the clock of a short sound file, and words in a loop.
 */
function repaired(exported: ImportedExport, folder: string): ImportedExport {
    const placed = withPlacedLines(exported.meeting, join(folder, "live.ndjson"));
    return { ...exported, meeting: { ...placed, transcript: withoutWordLoops(placed.transcript) } };
}

function withPlacedLines(meeting: Meeting, livePath: string): Meeting {
    if (meeting.lineShifts || !existsSync(livePath)) {
        return meeting;
    }

    try {
        const appended = meeting.transcriptGap?.appendedLines ?? 0;
        const refined = meeting.transcript.slice(0, meeting.transcript.length - appended);
        const live = parseLive(readFileSync(livePath, "utf8"));
        const { transcript, gap, shifts } = finalTranscript(refined, live, meeting.participants);
        return shifts.length ? { ...meeting, transcript, transcriptGap: gap, lineShifts: shifts } : meeting;
    } catch (err) {
        log.warn({ err, livePath }, "live transcript unreadable, the export's lines keep their times");
        return meeting;
    }
}

/** The imported meeting's folder, when the store (`root`, the default store when absent) holds it. */
export function importedMeetingFolder(id: string, root: string = importedStoreRoot()): string | undefined {
    if (!MEETING_ID_RE.test(id)) {
        return undefined;
    }

    const folder = join(root, id);
    return existsSync(join(folder, MEETING_FILE)) ? folder : undefined;
}

/**
 * Parsed exports by the identity of their `meeting.json`: one open of an imported meeting asks for it several times
 * (the meeting, its evidence, its calendar), and each ask would parse every transcript line again.
 */
const parsedExports = new FileIdentityCache<ImportedExport>({ limit: 32 });

/** The imported export of one meeting, or undefined when the store (`root`, the default when absent) does not hold it. */
export function readImportedExport(id: string, root: string = importedStoreRoot()): ImportedExport | undefined {
    const folder = importedMeetingFolder(id, root);

    if (!folder) {
        return undefined;
    }

    const path = join(folder, MEETING_FILE);
    const identity = fileIdentity(path);
    const cached = parsedExports.get(path, identity);

    if (cached) {
        // A copy: a caller may change what it was given, and the next caller must still get the file's content.
        return structuredClone(cached);
    }

    const parsed = repaired(parseExport(readFileSync(path, "utf8"), path), folder);

    if (identity) {
        parsedExports.set(path, identity, structuredClone(parsed));
    }

    return parsed;
}

/**
 * Whether the app holds a meeting, read once, on the first ask. A list leaves such an import out whether or not the
 * app's row passes its filter, because `loadMeeting` opens the app's.
 */
export function appMeetingHolds(): (id: string) => boolean {
    let ids: ReadonlySet<string> | undefined;
    const read = (): ReadonlySet<string> => {
        try {
            return localAvailable() ? localMeetingIds() : new Set();
        } catch (error) {
            log.warn({ error }, "the app's meetings do not read; no import is left out of the list");
            return new Set();
        }
    };

    return (id) => {
        ids ??= read();
        return ids.has(id);
    };
}

/** The meetings of the import store that match the filter, newest first, read as `listLocalMeetings` reads the app's. */
export function listImportedMeetings(
    filter: ListFilter,
    root: string = importedStoreRoot(),
    appHolds: (id: string) => boolean = () => false
): MeetingSummary[] {
    if (!existsSync(root)) {
        return [];
    }

    const since = filter.since ? Date.parse(filter.since) : Number.NEGATIVE_INFINITY;
    const until = filter.until ? Date.parse(filter.until) : Number.POSITIVE_INFINITY;
    const query = filter.query?.toLowerCase();
    const folder = filter.folder?.toLowerCase();
    const meetings = readdirSync(root).flatMap((id): ImportedHead[] => {
        try {
            const meeting = appHolds(id) ? undefined : importedMeetingHead(id, root);
            return meeting ? [meeting] : [];
        } catch (error) {
            log.warn({ error, id }, "an imported export does not read; the list goes on without it");
            return [];
        }
    });

    return meetings
        .filter((meeting) => {
            const start = Date.parse(meeting.start);
            return (
                start >= since &&
                start < until &&
                (!folder || meeting.folders.some(({ name }) => name.toLowerCase().includes(folder))) &&
                (!query ||
                    [meeting.title, meeting.summary, meeting.notes].some((text) => text.toLowerCase().includes(query)))
            );
        })
        .sort((a, b) => Date.parse(b.start) - Date.parse(a.start))
        .slice(0, rowLimit(filter.limit))
        .map(({ id, title, start, end, modifiedAt, hasTranscript, shareLink, folders, excerpt }) => ({
            id,
            title,
            start,
            end,
            modifiedAt,
            hasTranscript,
            shareLink,
            folders,
            excerpt,
            imported: true,
        }));
}

/** What the export of an imported meeting says beside its lines. */
export type ImportedHead = Omit<Meeting, "transcript" | "transcriptGap" | "lineShifts">;

/**
 * The imported meeting without its lines, for a list and for the owner of a recording. It is kept beside the export
 * (`.head.json`), so the transcript of an import is read once and not by every list.
 */
export function importedMeetingHead(id: string, root: string = importedStoreRoot()): ImportedHead | undefined {
    const folder = importedMeetingFolder(id, root);

    if (!folder) {
        return undefined;
    }

    const path = join(folder, MEETING_FILE);
    const identity = fileIdentity(path);
    const saved = identity ? readSavedHead(folder, identity) : undefined;

    if (saved) {
        return saved;
    }

    const cached = parsedExports.get(path, identity);
    const head = headSchema.parse((cached ?? parseExport(readFileSync(path, "utf8"), path)).meeting);

    if (identity) {
        saveHead(folder, identity, head);
    }

    return head;
}

function readSavedHead(folder: string, identity: FileIdentity): ImportedHead | undefined {
    const path = join(folder, HEAD_FILE);

    if (!existsSync(path)) {
        return undefined;
    }

    try {
        const saved = savedHeadSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));

        if (!saved.success) {
            return undefined;
        }

        const { ino, size, mtimeMs, ctimeMs } = saved.data.identity;
        const current =
            ino === identity.ino &&
            size === identity.size &&
            mtimeMs === identity.mtimeMs &&
            ctimeMs === identity.ctimeMs;
        return current ? saved.data.head : undefined;
    } catch (error) {
        log.debug({ error, path }, "saved meeting head does not read; the export is read instead");
        return undefined;
    }
}

function saveHead(folder: string, identity: FileIdentity, head: ImportedHead): void {
    try {
        atomicWriteFileSync(join(folder, HEAD_FILE), SafeJSON.stringify({ version: 1, identity, head }));
    } catch (error) {
        log.debug({ error, folder }, "meeting head not saved; the next list reads the export again");
    }
}

/** The recording user of an imported meeting: its participant marked as self on the recording Mac. */
export function importedSelfName(meeting: Pick<Meeting, "participants">): string | undefined {
    return meeting.participants.find((person) => person.isSelf)?.name;
}

/** Who recorded an imported meeting: someone at another Mac, named when the export marks its self. */
export function importedRecordedBy(meeting: Pick<Meeting, "participants">): { owner: false; person?: string } {
    const person = importedSelfName(meeting);
    return { owner: false, ...(person ? { person } : {}) };
}

/** What an imported meeting is read from, as a token; undefined when the store does not hold the meeting. */
export function importedMeetingRevision(id: string): string | undefined {
    const folder = importedMeetingFolder(id);

    if (!folder) {
        return undefined;
    }

    const files = [MEETING_FILE, "live.ndjson", "speakers.observations.ndjson"].map((name) =>
        fileIdentity(join(folder, name))
    );
    return Bun.hash(SafeJSON.stringify(files)).toString(36);
}

/** True for a regular file that is not a link: an export from another Mac may not point the import at a file elsewhere. */
function isPlainFile(path: string): boolean {
    return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function findFile(folder: string, name: string): string | undefined {
    const candidates = [join(folder, name)];

    // `wispr-raw` may not be a link either, or every file under it would come from somewhere else.
    if (lstatSync(join(folder, RAW_SUBFOLDER), { throwIfNoEntry: false })?.isDirectory()) {
        candidates.push(join(folder, RAW_SUBFOLDER, name));
    }

    return candidates.find(isPlainFile);
}

function sameFile(a: string, b: string): boolean {
    return statSync(a).size === statSync(b).size && sha256File(a) === sha256File(b);
}

/** The files that differ between a planned import and the stored one, by name. Empty when they hold the same. */
function differences(sources: Map<string, string>, stored: string): string[] {
    const storedNames = readdirSync(stored).filter((name) => !name.startsWith(HEAD_FILE));
    const extra = storedNames.filter((name) => !sources.has(name));
    const changed = [...sources].filter(([name, from]) => {
        const target = join(stored, name);
        return !existsSync(target) || !sameFile(from, target);
    });
    return [...changed.map(([name]) => name), ...extra].sort();
}

function trash(path: string, rule: string): void {
    const config = loadRmConfig();
    const batch = moveToTrash([{ target: resolveTarget(path, importedStoreRoot()), rule }], {
        config,
        caller: rmCallerFromRuntime(),
        graceMinutes: config.grace.otherMinutes,
    });

    if (!batch || existsSync(path)) {
        throw new Error(`${path} could not be moved to the trash`);
    }
}

/** A replaced import is moved here first and goes to the trash only once its replacement is in place. */
function asidePrefix(id: string): string {
    return `.${id}.replaced-`;
}

/** A replacement that was cut off between its two renames left the old import aside: it comes back. */
function restoreInterrupted(root: string, id: string, target: string): void {
    if (existsSync(target) || !existsSync(root)) {
        return;
    }

    const aside = readdirSync(root)
        .filter((name) => name.startsWith(asidePrefix(id)))
        .sort()
        .at(-1);

    if (aside) {
        renameSync(join(root, aside), target);
        log.warn({ id, aside }, "an interrupted replacement left the previous import aside; it is restored");
    }
}

/**
 * Copies an export folder of `tools wisprflow meetings export` (with the raw Wispr files beside it or in `wispr-raw/`)
 * into the import store, so a meeting recorded on another Mac and account reads like one of this Mac's. Each file is
 * an APFS clone where the volume allows it. The same content again changes nothing; different content is refused
 * unless `force`, and then the old import goes to the trash once the new one is in place. Imports of one meeting
 * take turns (a lock per meeting id), and a replacement that cannot be published puts the old import back.
 */
export async function importExport(options: { folder: string; force?: boolean }): Promise<ImportResult> {
    const metaPath = findFile(options.folder, MEETING_FILE);

    if (!metaPath) {
        throw new Error(`${options.folder} has no ${MEETING_FILE}; export the meeting with 'meetings export' first`);
    }

    const exported = parseExport(readFileSync(metaPath, "utf8"), metaPath);
    const root = importedStoreRoot();
    mkdirSync(root, { recursive: true });
    return withFileLock(join(root, `.${exported.meeting.id}.lock`), async () => importLocked(options, exported), {
        timeoutMs: 60_000,
    });
}

export interface RemovedImport {
    meetingId: string;
    title: string;
    folder: string;
}

/**
 * Moves one import out of the store, into the trash of `tools rm`. It takes the import's lock, so an import of the same
 * meeting that runs at the moment is finished first. Only a meeting of this store can be named: the app's own
 * recordings live elsewhere and are never touched.
 */
export async function removeImport(id: string): Promise<RemovedImport> {
    const root = importedStoreRoot();
    const absent = () => new Error(`meeting ${id} is not an imported export; 'meetings list' shows the imported ones`);

    if (!importedMeetingFolder(id, root)) {
        throw absent();
    }

    return withFileLock(
        join(root, `.${id}.lock`),
        async () => {
            const folder = importedMeetingFolder(id, root);

            if (!folder) {
                throw absent();
            }

            const title = readImportedExport(id, root)?.meeting.title ?? id;
            trash(folder, "wisprflow-import-removed");
            return { meetingId: id, title, folder };
        },
        { timeoutMs: 60_000 }
    );
}
function importLocked(options: { folder: string; force?: boolean }, exported: ImportedExport): ImportResult {
    const id = exported.meeting.id;
    const sources = new Map<string, string>();
    const missing: string[] = [];

    for (const name of [...EXPORT_FILES, ...RAW_FILES]) {
        const from = findFile(options.folder, name);

        if (from) {
            sources.set(name, from);
        } else {
            missing.push(name);
        }
    }

    const root = importedStoreRoot();
    const target = join(root, id);
    const base = { meetingId: id, title: exported.meeting.title, folder: target, missing };
    restoreInterrupted(root, id, target);
    const existed = existsSync(target);

    if (existed) {
        const differing = differences(sources, target);

        if (differing.length === 0) {
            log.debug({ id, target }, "the same export is imported already");
            return { status: "unchanged", copied: [], ...base };
        }

        if (!options.force) {
            throw new ImportConflictError(id, differing);
        }
    }

    // Staged beside the target, then renamed into place: a failed copy never leaves a half import behind.
    const stamp = `${process.pid}-${Date.now()}`;
    const staging = join(root, `.${id}.staging-${stamp}`);
    const aside = existed ? join(root, `${asidePrefix(id)}${stamp}`) : undefined;
    mkdirSync(staging);
    const copied: ImportResult["copied"] = [];

    try {
        for (const [name, from] of sources) {
            const placement = cloneOrCopy({
                source: from,
                destination: join(staging, name),
                mode: 0o600,
                mayCopy: true,
            });
            copied.push({ name, from, placement });
        }

        // The file read under the lock is not necessarily the one validated before it: check the staged copy.
        const staged = join(staging, MEETING_FILE);

        if (!existsSync(staged) || parseExport(readFileSync(staged, "utf8"), staged).meeting.id !== id) {
            throw new Error(`${options.folder} changed while it was imported; run the import again`);
        }

        if (aside) {
            renameSync(target, aside);
        }

        try {
            renameSync(staging, target);
        } catch (error) {
            if (aside) {
                renameSync(aside, target);
            }

            throw error;
        }
    } catch (error) {
        if (existsSync(staging)) {
            trash(staging, "wisprflow-import-unfinished");
        }

        throw error;
    }

    if (aside) {
        try {
            trash(aside, "wisprflow-import-replaced");
        } catch (error) {
            // The new import is in place; the old one stays aside, hidden, until it is moved by hand.
            log.warn({ error, aside }, "the replaced import could not be moved to the trash");
        }
    }

    try {
        importedMeetingHead(id, root);
    } catch (error) {
        log.debug({ error, id }, "meeting head not saved at import; the next list reads the export");
    }

    log.debug({ id, target, copied: copied.length, missing }, "export imported");
    return { status: existed ? "replaced" : "imported", copied, ...base };
}
