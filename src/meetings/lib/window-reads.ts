import { readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, MeetingsConfigStore, resolveDictionary } from "@genesiscz/utils/meetings/config";
import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import { reasonText } from "@genesiscz/utils/meetings/proposals";
import {
    MEETING_FILE,
    type MeetingRecord,
    MeetingStore,
    MOMENTS_FOLDER,
    SOURCE_COPY_FOLDER,
    type SpeakerAssignment,
} from "@genesiscz/utils/meetings/record";
import type { FrameRecorder } from "@genesiscz/utils/screen-recorder/types";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { TranscriptFormat } from "@genesiscz/utils/transcribe/render";
import {
    type SpeakerOrigin,
    type SpeakerStat,
    type SpeakerStats,
    speakerStats,
} from "@genesiscz/utils/transcribe/speakers";
import { type AssignDeps, type AssignView, skipReason, viewProposals } from "./assign";
import { captureCost } from "./capture-cost";
import { configValueAt, parseConfigPath } from "./config-edit";
import { DecisionJournal } from "./decision-journal";
import { transcriptMarkdown } from "./export";
import { localSpeechDbPath } from "./local-speech";
import { type MatchDraft, matchDraftSchema } from "./match-preview";
import { type CaptureBlockersView, captureBlockersRead } from "./never-capture";
import { OpenedMeeting } from "./opened-meeting";
import { type MeetingsOverview, meetingsOverview } from "./overview";
import { lineNotes } from "./own-recording/words";
import type { ReviewRows } from "./review-row-schema";
import { hasClockStep, readSoundClock, SOUND_CLOCK_FILE } from "./sound-clock";
import { inRecordFolder, type LinkedSource, linkedSource, otherSources, sourceRefOf } from "./sources";
import { type CorrectedTranscript, correctTranscript } from "./transcript-corrections";
import { meetingWordTimingCache } from "./word-timings";

const { log } = logger.scoped("meetings-window-reads");

/**
 * The reads the Meetings window makes, each as the value its command prints with `--json`. The CLI commands and the
 * hub server doors both serialize these with `windowJson`, so a door's answer is byte-identical to the command's.
 * The values hold no comments, so the native writer gives the same bytes as comment-json at a tenth of its CPU
 * (the screen timeline: 11.7 to 1.1 ms a call, 2026-11-07).
 */
export function windowJson(value: unknown): string {
    return SafeJSON.stringify(value, { strict: true }, 2);
}

/** `meetings overview --days <n>`: the meetings of the last `days`, with what needs the user. */
export async function overviewRead(options: {
    days: number;
    now: Date;
    store?: MeetingStore;
}): Promise<MeetingsOverview> {
    const { days, now } = options;
    const bounded = (options.store ?? new MeetingStore()).listBounded({
        since: new Date(now.getTime() - days * 86_400_000),
    });
    const view = meetingsOverview({
        records: bounded.records,
        config: await new MeetingsConfigStore().read(),
        now,
        days,
    });
    view.olderMeetings += bounded.olderMeetings;
    return view;
}

/** Per part of the Meetings window, a token of what it reads: an equal token means the part would read the same. */
export interface WindowRevisions {
    meeting: string;
    show: string;
    /** Null when the meeting's source cannot tell (it would ask a remote service): the window reads it again. */
    transcript: string | null;
    speakers: string | null;
    /** Null as well when the source cannot tell: the timeline's clock comes from the source. */
    timeline: string | null;
}

/** What each part reads, already reduced to identities; `source` is null when the source cannot tell. */
export interface RevisionFacts {
    meeting: string;
    recordFile: unknown;
    config: unknown;
    source: string | null;
    screen: unknown[];
    transcriptEvidence?: string | null;
    /**
     * What the Speakers pane's evidence reads beside the record and the source: the meeting's `evidence/` caches and
     * the local speech history (with its WAL), so a call that became `spoken` after the read changes the token.
     */
    speakerEvidence?: unknown[];
}

/**
 * The tokens of `revisionsRead`. The timeline holds the source's revision too: its times count from the source's
 * recording clock (`CallTimeline.forRecord`), so a source that changed its clock changes the Screen tab's times.
 */
export function revisionTokens(facts: RevisionFacts): WindowRevisions {
    const { meeting, recordFile, config, source, screen } = facts;
    const stamp = (...parts: unknown[]) => Bun.hash(SafeJSON.stringify(parts, { strict: true })).toString(36);
    return {
        meeting,
        show: stamp(recordFile),
        transcript:
            source === null || facts.transcriptEvidence === null
                ? null
                : stamp(recordFile, config, source, facts.transcriptEvidence),
        speakers: source === null ? null : stamp(recordFile, source, config, facts.speakerEvidence ?? []),
        timeline: source === null ? null : stamp(recordFile, screen, source),
    };
}

/**
 * `meetings revisions <id>`: one token per window part, from the identities (inode, size, mtime, ctime) of the files
 * the part reads and its source's revision. Reads no transcript and no frame, so the window can ask it on every
 * return and read again only the parts whose token changed.
 */
export async function revisionsRead(options: {
    store: MeetingStore;
    record: MeetingRecord;
    /** The record's source, when the caller holds it already (a test's fake one); else its linked source. */
    linked?: LinkedSource;
}): Promise<WindowRevisions> {
    const { store, record, linked } = options;
    const folder = store.folder(record.id);
    const recordFile = fileIdentity(join(folder, MEETING_FILE));
    const config = fileIdentity(new MeetingsConfigStore().path);
    let source: string | null = "no source";

    if (linked || sourceRefOf(record)) {
        try {
            // The source the transcript reads: a joined record's own copy, a single record's source behind its copy.
            const reader = linked ?? (await linkedSource(record, store, { saveCopy: false }));
            const owner = await reader.source.revision(reader.sourceMeetingId);
            const others = await Promise.all(
                (await otherSources(record, store, { saveCopy: false })).map(async (other) => {
                    const revision = await other.source.revision(other.sourceMeetingId);

                    if (revision !== null) {
                        return `${other.source.id}:${revision}`;
                    }

                    // Our own recording answers null when the folder has none of its files, which is a known
                    // state. A provider's null means its change cannot be seen.
                    return inRecordFolder(other.source.id) ? "" : null;
                })
            );
            const known = others.filter(Boolean);
            const unknown = others.includes(null);
            source = owner === null || unknown ? null : known.length === 0 ? owner : [owner, ...known].join("\n");
        } catch (error) {
            log.debug({ error, meeting: record.id }, "the source gave no revision; the window reads it again");
            source = null;
        }
    }

    // The timeline reads the frame index and ocr.jsonl and checks each frame file; a frame added or removed changes its
    // folder's identity.
    // Cut Moment clips are no screen data: a play must not make the window read the Screen tab again. The record's
    // source copy is no screen data either; its changes follow the source's own revision. Of `evidence/` only the clock
    // counts, and it is below: every file saved there gives the folder a new identity.
    const entries = readdirSync(folder, { withFileTypes: true }).filter(
        (entry) => entry.name !== MOMENTS_FOLDER && entry.name !== SOURCE_COPY_FOLDER
    );
    const screen = [
        fileIdentity(join(folder, "frames.jsonl")),
        fileIdentity(join(folder, "ocr.jsonl")),
        entries.map((entry) => entry.name).sort(),
        ...entries
            .filter((entry) => entry.isDirectory() && entry.name !== "evidence")
            .map((entry) => [entry.name, fileIdentity(join(folder, entry.name))]),
        // A hole in the source's recording moves every picture after it.
        ...(hasClockStep(readSoundClock(folder)) ? [fileIdentity(join(folder, SOUND_CLOCK_FILE))] : []),
    ];
    const evidenceFolder = join(folder, "evidence");
    // A folder removed since the listing above reads as empty, so a revision poll never throws on that race.
    const evidenceNames = entries.some((entry) => entry.name === "evidence" && entry.isDirectory())
        ? await readdir(evidenceFolder).catch((error: unknown): string[] => {
              log.debug({ error, meeting: record.id }, "the evidence folder went away while it was read");
              return [];
          })
        : [];
    const evidenceFiles = evidenceNames.sort().map((name) => [name, fileIdentity(join(evidenceFolder, name))]);
    const speechDb = localSpeechDbPath();
    return revisionTokens({
        meeting: record.id,
        recordFile,
        config,
        source,
        screen,
        transcriptEvidence: meetingWordTimingCache(record.id).inputRevision(),
        speakerEvidence: [evidenceFiles, fileIdentity(speechDb), fileIdentity(`${speechDb}-wal`)],
    });
}

/**
 * `meetings record cost`: what a kept frame and each capture choice cost, from the recordings so far, and a fresh read
 * of the never-capture windows (no recording needed).
 */
export async function captureCostRead(
    options: { store?: MeetingStore; recorder?: FrameRecorder } = {}
): Promise<ReturnType<typeof captureCost> & { neverCapture: CaptureBlockersView }> {
    const store = options.store ?? new MeetingStore();
    const config = await new MeetingsConfigStore().read();
    return {
        ...captureCost({ store, records: store.list(), config }),
        neverCapture: await captureBlockersRead({
            config,
            ...(options.recorder ? { recorder: options.recorder } : {}),
        }),
    };
}

/** `meetings config show [path]`: the config file's path and the value at `path` (the whole config without one). */
export async function configShowRead(path?: string): Promise<{ path: string; value: unknown }> {
    const store = new MeetingsConfigStore();
    const config = await store.read();
    const value = path ? configValueAt(config, parseConfigPath(path)) : config;
    return { path: store.path, value: value ?? null };
}

export interface DictionaryShowView {
    project: string | null;
    abbrExpansion: ReturnType<typeof resolveDictionary>["abbrExpansion"];
    entries: Array<ReturnType<typeof resolveDictionary>["entries"][number] & { level: string }>;
}

/**
 * `meetings projects preview [--draft <json>] [--limit n]`'s flags: the parsed draft (undefined without one, which the
 * table view needs) and the newest meetings to check. The Meetings service's `projects.preview` reads the rows.
 */
export function matchPreviewFlags(flags: { draft?: string; limit?: string }): {
    draft: MatchDraft | undefined;
    limit: number;
} {
    const draft = flags.draft ? matchDraftSchema.parse(SafeJSON.parse(flags.draft, { strict: true })) : undefined;
    const limit = Number(flags.limit ?? "20");
    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error("--limit must be a positive integer");
    }

    return { draft, limit };
}

/** `meetings dictionary show [--project p]`: the merged dictionary, each entry with the level it comes from. */
export function dictionaryShowRead(config: MeetingsConfig, project?: string): DictionaryShowView {
    if (project && !config.projects[project]) {
        const known = Object.keys(config.projects).join(", ") || "none yet";
        throw new Error(
            `Unknown project ${project}. Known: ${known}. Add it: ${toolCommand("meetings", "projects", "add", project)}`
        );
    }

    const merged = resolveDictionary(config, { project });
    const projectValues = new Set(
        (project ? config.projects[project]?.dictionary?.entries : [])?.map((entry) => entry.value)
    );
    const rows = merged.entries.map((entry) => ({
        ...entry,
        level: projectValues.has(entry.value) ? `project ${project}` : "global",
    }));
    return { project: project ?? null, abbrExpansion: merged.abbrExpansion, entries: rows };
}

/** A label's origin as a view shows it: `recorder` is the `self` label of a meeting someone else recorded. */
export type SpeakerViewOrigin = SpeakerOrigin | "recorder";

export type SpeakerStatsView = { meeting: string; gapSec: number; assignments?: SpeakerAssignment[] } & Omit<
    SpeakerStats,
    "speakers"
> & { speakers: Array<Omit<SpeakerStat, "origin"> & { origin: SpeakerViewOrigin }> };

/** `meetings speakers stats <id>`: per label its turns, spoken time and spans, on the stays the record keeps. */
export async function speakerStatsRead(options: {
    store: MeetingStore;
    record: MeetingRecord;
    gapSec: number;
    attendance?: string;
    /** The record's source, when the caller holds it already (a test's fake one); else its linked source. */
    linked?: LinkedSource;
    /** The caller's opened meeting, so a read that also builds the evidence loads the source and stays once. */
    opened?: OpenedMeeting;
}): Promise<SpeakerStatsView> {
    const { store, record, gapSec } = options;
    const opened = options.opened ?? OpenedMeeting.of(store, record, options.linked);
    const meeting = await opened.meeting();
    const stats = speakerStats(meeting.transcript, {
        gapSec,
        participants: meeting.speakers,
        presence: await opened.presence(options.attendance),
    });
    const assignments = record.speakers.assignments ?? [];
    // In a meeting someone else recorded, the `self` label is the person at that microphone, not the user.
    const speakers = record.recordedBy
        ? stats.speakers.map((stat) => (stat.origin === "self" ? { ...stat, origin: "recorder" as const } : stat))
        : stats.speakers;
    return { meeting: record.id, gapSec, ...stats, speakers, ...(assignments.length > 0 ? { assignments } : {}) };
}

/**
 * The review rows of a meeting (`meetings rows --json`, `meeting.rows`). A meeting without a readable transcript still
 * has rows, without the words said. `minPriority`: the config's `playback.listen.minPriority` when absent.
 */
export async function rowsRead(options: {
    store: MeetingStore;
    record: MeetingRecord;
    linked?: LinkedSource;
    minPriority?: number;
    lowPriority?: "hide" | "show";
    applyAbove?: number;
    /** The caller's opened meeting, so a caller that reads the transcript again loads the source once. */
    opened?: OpenedMeeting;
    /** The longest stretch a question plays; the config's `playback.listen.longestClipSec` when absent. */
    longestClipSec?: number;
}): Promise<ReviewRows> {
    const { store, record } = options;
    const opened = options.opened ?? OpenedMeeting.of(store, record, options.linked);
    const transcript = await opened
        .meeting()
        .then((meeting) => meeting.transcript)
        .catch((error: unknown) => {
            log.debug({ error, meeting: record.id }, "rows without the words said: the transcript does not read");
            return undefined;
        });
    const { playback, suggest } = (await opened.config()).global;
    const minPriority = options.minPriority ?? playback.listen.minPriority;
    const applyAbove = options.applyAbove ?? suggest.applyAbove;
    // Loaded here: the row builder reads the decision journal's actor words, which no other window read needs.
    const { reviewRows } = await import("./review-rows");
    const rows = reviewRows(record, {
        devices: opened.roomDevices,
        name: meetingNamer(record, opened.peopleMerges),
        ...(transcript ? { transcript } : {}),
        minPriority,
        longestClipSec: options.longestClipSec ?? playback.listen.longestClipSec,
        ...(options.lowPriority ? { lowPriority: options.lowPriority } : {}),
    });
    // A guess is judged on the item's confidence: a voice range's row shows its cosine, while the gate decided it.
    const confidences = new Map(record.items.map((item) => [item.id, item.confidence]));
    for (const row of rows.rows) {
        const confidence = confidences.get(row.id);
        if (
            row.kind === "speaker-range" &&
            row.status === "suggested" &&
            confidence !== undefined &&
            confidence < applyAbove
        ) {
            row.guess = true;
        }
    }
    return rows;
}

/** The transcript flags that change what `meetings transcript` applies or prints. */
export interface TranscriptReadOptions {
    applyAbove?: number;
    withSuggested?: boolean;
    dictionary?: boolean;
    frontmatter?: boolean;
    timestamps?: boolean;
    playLinks?: boolean;
}

/**
 * `meetings transcript <id> --format <f>`: the source's transcript with the record's corrections applied, and for
 * `md` the whole document. `applied` carries what each correction did, which the command reports on stderr.
 */
export async function correctedTranscriptRead(options: {
    store: MeetingStore;
    record: MeetingRecord;
    format: TranscriptFormat;
    flags: TranscriptReadOptions;
    /** The record's source, when the caller holds it already (a test's fake one); else its linked source. */
    linked?: LinkedSource;
    /** The caller's opened meeting, so a read that also enriches the lines loads the source once. */
    opened?: OpenedMeeting;
}): Promise<{
    markdown?: ReturnType<typeof transcriptMarkdown>;
    applied: CorrectedTranscript;
    config: MeetingsConfig;
    /** What the lines lack, in sentences (`lineNotes`). */
    notes: string[];
}> {
    const { store, record, format, flags, linked } = options;
    const opened = options.opened ?? OpenedMeeting.of(store, record, linked);
    const meeting = await opened.meeting();
    const config = await new MeetingsConfigStore().read();
    // One name per person in every format and in the window: the people book's merges reach each line's name.
    const merges = opened.peopleMerges;
    if (flags.applyAbove !== undefined) {
        const threshold = Number(flags.applyAbove);
        if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
            throw new Error("--apply-above must be between 0 and 1");
        }
        config.global.suggest.applyAbove = threshold;
    }
    const deciders = new DecisionJournal({ store }).nameDeciders(record);
    const notes = lineNotes(store, record);
    const markdown =
        format === "md"
            ? transcriptMarkdown({
                  record,
                  transcript: meeting.transcript,
                  config,
                  ...(flags.withSuggested !== undefined ? { withSuggested: flags.withSuggested } : {}),
                  ...(flags.applyAbove !== undefined ? { applyAbove: flags.applyAbove } : {}),
                  ...(flags.dictionary !== undefined ? { dictionary: flags.dictionary } : {}),
                  merges,
                  deciders,
                  notes,
                  frontmatter: flags.frontmatter !== false,
                  timestamps: flags.timestamps === true,
                  playLinks: flags.playLinks === true,
              })
            : undefined;
    const applied =
        markdown?.applied ??
        correctTranscript({ ...flags, record, transcript: meeting.transcript, config, format, merges, deciders });
    return { ...(markdown ? { markdown } : {}), applied, config, notes };
}

/** `meetings transcript <id> --format json`: the corrected lines. */
export function transcriptJsonView(
    record: MeetingRecord,
    applied: CorrectedTranscript
): { meeting: string; entries: CorrectedTranscript["entries"] } {
    return { meeting: record.id, entries: applied.entries };
}

/** The same corrected entries with their source-clock ends, shared by service and JSON CLI reads. */
export function timedTranscriptView(record: MeetingRecord, applied: CorrectedTranscript) {
    const view = transcriptJsonView(record, applied);
    const lines = new TranscriptLines(view.entries);
    return {
        ...view,
        entries: view.entries.map((entry, index) => {
            const endSec = lines.end(index);
            return endSec === undefined ? entry : { ...entry, endSec };
        }),
    };
}

/** `meetings assign proposals <id>`: the ranked projects with their facts, and why the sweep would not ask. */
export async function proposalsRead(options: {
    store: MeetingStore;
    record: MeetingRecord;
    deps: AssignDeps;
}): Promise<{ view: AssignView; skipped: string | undefined }> {
    const { store, record, deps } = options;
    const view = await viewProposals(store, record, deps);
    const { assign } = (await deps.config.read()).global;
    const skipped = skipReason({ record, store, now: deps.now(), retryFailedMin: assign.retryFailedMin });
    return { view, skipped };
}

/** The JSON of `meetings assign proposals <id> --json`: the view without its record. `because` words the reasons. */
export function proposalsJsonView(record: MeetingRecord, read: { view: AssignView; skipped: string | undefined }) {
    const { proposals } = read.view;
    const projects = proposals.projects.map((one) => ({ ...one, because: one.reasons.map(reasonText) }));
    return {
        meeting: record.id,
        skipped: read.skipped,
        ...read.view,
        proposals: { ...proposals, projects },
        record: undefined,
    };
}
