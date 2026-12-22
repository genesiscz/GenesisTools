import { type LinkGate, linkGate } from "@genesiscz/utils/browser-router/link-gate";
import { routerLink } from "@genesiscz/utils/browser-router/router-link";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfigStore, preservesSourceAudio } from "@genesiscz/utils/meetings/config";
import { MeetingsConflictError } from "@genesiscz/utils/meetings/conflict";
import { absorbNames, sameParticipant } from "@genesiscz/utils/meetings/participant-names";
import {
    heldSourceMeetings,
    type MeetingCreator,
    type MeetingParticipant,
    type MeetingRecord,
    type MeetingStore,
    missingMeetingText,
    parseSourceRef,
} from "@genesiscz/utils/meetings/record";
import type { SourceMeeting, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { resolveProject } from "./project";
import { type SourceAudioSync, syncSourceAudio } from "./source-audio";
import { withSourceAudioRecordLock } from "./source-audio-discovery";
import { captureSourceCopy } from "./source-copy";
import { inRecordFolder, meetingSource, sourceCopyHolder, sourceRefOf } from "./sources";

const { log } = logger.scoped("meetings-link");

/**
 * People from the source join the record's list; a person already there gains the source in `from`, and a name the
 * source gives a person the record knew only by an account becomes the person's name (`sameParticipant`).
 */
function mergeParticipants(current: MeetingParticipant[], incoming: MeetingParticipant[]): MeetingParticipant[] {
    const merged = current.map((person) => ({ ...person, from: [...person.from] }));

    for (const person of incoming) {
        const known = merged.find((existing) => sameParticipant(existing, person));

        if (!known) {
            merged.push(person);
            continue;
        }

        absorbNames(known, person);
        known.from = [...new Set([...known.from, ...person.from])];
        known.self ||= person.self;
        known.firstSeenSec = person.firstSeenSec ?? known.firstSeenSec;
        known.stays ??= person.stays;
    }

    return merged;
}

/** The records other than `exceptId` that hold this source meeting (its whole id, never a prefix). */
export function sourceHolders(options: {
    store: MeetingStore;
    sourceId: string;
    sourceMeetingId: string;
    exceptId?: string;
}): MeetingRecord[] {
    return options.store
        .list()
        .filter(
            (record) =>
                record.id !== options.exceptId &&
                heldSourceMeetings(record).some(
                    (held) => held.sourceId === options.sourceId && held.sourceMeetingId === options.sourceMeetingId
                )
        );
}

/**
 * Refuses to link a source meeting that another record holds: two records of one call split its frames, its items and
 * its project, and the source reference no longer names one meeting (2026-11-05: a second record made by hand during
 * the call and linked afterwards). The way out is to merge the two records.
 */
export function assertSourceFree(options: {
    store: MeetingStore;
    sourceId: string;
    sourceMeetingId: string;
    targetId: string;
    /** Refreshing an existing link adds no second holder. */
    refresh?: boolean;
}): void {
    if (
        options.refresh &&
        options.store.read(options.targetId)?.sources[options.sourceId]?.meetingId === options.sourceMeetingId
    ) {
        return;
    }

    const holders = sourceHolders({ ...options, exceptId: options.targetId });
    const holder = holders[0];

    if (!holder) {
        return;
    }

    throw new MeetingsConflictError(
        "source-linked",
        `${options.sourceId}:${options.sourceMeetingId} is linked to ${holders.map((record) => record.id).join(", ")} already. ` +
            `Merge the two records instead: ${toolCommand("meetings", "merge", options.targetId, "--into", holder.id)}`
    );
}

/**
 * The source fills what the record does not have. With `refresh` (the source ended a meeting it was live for) its title
 * and end win, unless a person gave the record its title.
 */
export function applySource(options: {
    record: MeetingRecord;
    sourceId: string;
    block: Record<string, unknown>;
    meeting: SourceMeeting;
    refresh?: boolean;
}): void {
    const { record, meeting } = options;
    const titledByHand = record.history.some((entry) => entry.command === "set" && entry.change.includes(`title "`));
    record.sources[options.sourceId] = options.block;
    record.title =
        options.refresh && meeting.title.trim() && !titledByHand ? meeting.title : record.title || meeting.title;
    record.end = options.refresh ? (meeting.end ?? record.end) : laterEnd(record.end, meeting.end);

    const ownsLines = sourceRefOf(record)?.sourceId === options.sourceId;

    // A record made when a screen recording started began after the call did: the call's start is the meeting's. A
    // source beside the owner of the lines changes no clock: the lines, and every item on them, keep their seconds.
    if (ownsLines && meeting.start && Date.parse(meeting.start) < Date.parse(record.start)) {
        record.start = meeting.start;
    }

    record.participants = mergeParticipants(record.participants, meeting.participants);
    // One microphone per recording: when the source names who sat at it, nobody else keeps the mark (a relink to an
    // export someone else recorded must not leave two people as the recorder). The people themselves stay.
    const atMicrophone = new Set(meeting.participants.filter((person) => person.self).map((person) => person.name));
    if (atMicrophone.size > 0) {
        for (const person of record.participants) {
            if (person.self && !meeting.participants.some((one) => one.self && sameParticipant(one, person))) {
                delete person.self;
            }
        }
    }

    if (meeting.recordedBy) {
        record.recordedBy = { ...meeting.recordedBy, from: options.sourceId };
    } else if (atMicrophone.size > 0 && record.recordedBy?.from === options.sourceId) {
        delete record.recordedBy;
    }
    if (ownsLines && meeting.observations) {
        record.evidence ??= {};
        record.evidence.indicator = meeting.observations;
    }
    record.calendar ??= meeting.calendar;
}

/**
 * A link keeps the record's end unless the source's is later: a call the source paused and resumed was refreshed with
 * the pause as its end, and the later link of the whole call left it there (2026-11-09: 14:49 for a call to 16:58).
 */
function laterEnd(recordEnd: string | undefined, sourceEnd: string | undefined): string | undefined {
    if (!recordEnd || !sourceEnd) {
        return recordEnd ?? sourceEnd;
    }

    return Date.parse(sourceEnd) > Date.parse(recordEnd) ? sourceEnd : recordEnd;
}

export interface LinkResult {
    record: MeetingRecord;
    created: boolean;
    audio?: SourceAudioSync["status"];
}

/**
 * Attaches a source's meeting (`wisprflow:<id>`) to a meeting record: the record named by `meetingRef`, the one
 * already linked to that source meeting, or a new one. The source fills what the record does not have yet.
 */
export async function linkSource(options: Parameters<typeof linkSourceUnlocked>[0]): Promise<LinkResult> {
    const ref = parseSourceRef(options.sourceRef);
    if (!ref) {
        throw new Error(`Invalid source reference: ${options.sourceRef}`);
    }
    return withSourceAudioRecordLock({
        store: options.store,
        sourceId: ref.source,
        sourceMeetingId: ref.id,
        fn: () => linkSourceUnlocked(options),
    });
}

async function linkSourceUnlocked(options: {
    store: MeetingStore;
    config: MeetingsConfigStore;
    sourceRef: string;
    meetingRef?: string;
    project?: string;
    command: string;
    createdBy: MeetingCreator;
    quiet?: boolean;
    /** The source ended the meeting: its title and end replace those it had while live. */
    refresh?: boolean;
    /** The source to read; tests pass a fake one, production opens the reference's source. */
    source?: TranscriptSource;
}): Promise<LinkResult> {
    const ref = parseSourceRef(options.sourceRef);

    if (!ref) {
        throw new Error(`"${options.sourceRef}" is not a source reference; write it as wisprflow:<meeting id>`);
    }

    const source = options.source ?? (await meetingSource(ref.source, options.store));

    const holder = options.meetingRef && options.store.resolve(options.meetingRef);

    if (inRecordFolder(ref.source) && (!holder || holder.id !== ref.id)) {
        throw new Error(`${options.sourceRef} is the recording of the meeting ${ref.id} and belongs to it alone.`);
    }

    const meeting = await source.load(ref.id);
    const block = source.describe(meeting);
    const existing = options.meetingRef
        ? options.store.resolve(options.meetingRef)
        : options.store.resolve(`${ref.source}:${meeting.sourceMeetingId}`);

    if (options.meetingRef && !existing) {
        throw new Error(
            missingMeetingText(
                options.store,
                options.meetingRef,
                `No meeting "${options.meetingRef}" (${toolCommand("meetings", "list")})`
            )
        );
    }

    if (existing) {
        assertSourceFree({
            store: options.store,
            sourceId: ref.source,
            sourceMeetingId: meeting.sourceMeetingId,
            targetId: existing.id,
            refresh: options.refresh,
        });
    }

    const names = new Set(meeting.participants.map((person) => person.name.toLowerCase()));
    const titleWords = new Set(
        meeting.title
            .toLowerCase()
            .split(/\W+/)
            .filter((word) => word.length > 3)
    );
    const suggested = [
        ...new Set(
            options.store
                .list()
                .filter(
                    (record) =>
                        record.project &&
                        (record.participants.filter((person) => names.has(person.name.toLowerCase())).length >= 2 ||
                            record.title
                                .toLowerCase()
                                .split(/\W+/)
                                .filter((word) => titleWords.has(word)).length >= 2)
                )
                .map((record) => record.project!)
        ),
    ];
    const { project } = await resolveProject({
        suggested,
        config: options.config,
        flag: options.project,
        current: existing?.project,
        facts: {
            source: { id: source.id, folders: meeting.folders },
            calendar: meeting.calendar?.calendar,
            title: meeting.title,
        },
        quiet: options.quiet,
    });
    const change = `${source.label} ${meeting.sourceMeetingId}: ${meeting.transcript.length} lines, ${meeting.participants.length} people`;
    log.debug({ source: ref.source, id: meeting.sourceMeetingId, existing: existing?.id, project }, "link source");
    // The source's "preserve audio" setting decides whether a link or a refresh keeps a copy of its recording; an
    // explicit `audio apply` still copies it.
    const preserveAudio = preservesSourceAudio(await options.config.read(), source.id);
    const linked = async (record: MeetingRecord, created: boolean): Promise<LinkResult> => {
        // The record keeps its own copy of the transcript: the source is one driver, and it may not answer later.
        await captureSourceCopy({
            folder: sourceCopyHolder(options.store, record, {
                sourceId: source.id,
                sourceMeetingId: meeting.sourceMeetingId,
            }),
            source,
            meeting,
        }).catch((error: unknown) => {
            log.warn({ error, meeting: record.id }, "the record's source copy could not be saved");
        });

        if (!preserveAudio) {
            return { record, created };
        }

        const audio = await syncSourceAudio({
            store: options.store,
            record,
            source,
            sourceMeetingId: meeting.sourceMeetingId,
        });
        return { record: audio.record, created, audio: audio.status };
    };

    if (existing) {
        const record = await options.store.update(existing.id, { command: options.command, change }, (current) => {
            applySource({ record: current, sourceId: ref.source, block, meeting, refresh: options.refresh });
            current.project ??= project;
        });
        return linked(record, false);
    }

    const record = await options.store.create(
        {
            title: meeting.title,
            start: meeting.start,
            createdBy: options.createdBy,
            ...(project ? { project } : {}),
            ...(meeting.end ? { end: meeting.end } : {}),
            sources: { [ref.source]: block },
            participants: meeting.participants,
            ...(meeting.recordedBy ? { recordedBy: { ...meeting.recordedBy, from: ref.source } } : {}),
            ...(meeting.observations ? { evidence: { indicator: meeting.observations } } : {}),
            ...(meeting.calendar ? { calendar: meeting.calendar } : {}),
        },
        { command: options.command, change: `created from ${change}` }
    );
    return linked(record, true);
}

/** The `--play-links` of a transcript: a link per time that plays the meeting from there, and what to warn about. */
export interface PlayLinks {
    link: (atSec: number) => string | null;
    warning?: string;
}

/**
 * Play links for `transcript --play-links`. With the `meetings-play` preset off the links are written anyway, since
 * switching it on makes every link in the file work, and `warning` says how; only without a link host is there none.
 */
export function playLinksFor(meetingId: string, gate: LinkGate = linkGate()): PlayLinks {
    const build = (atSec: number, judged: LinkGate) =>
        routerLink({
            preset: "meetings-play",
            action: "play",
            data: { meeting: meetingId, at: formatClock(atSec) },
            gate: judged,
            fallback: () => "",
        });
    const probe = build(0, gate);

    if (probe.link !== null) {
        return { link: (atSec) => build(atSec, gate).link };
    }

    const enable = toolCommand("browser-router", "presets", "enable", "meetings-play");

    if (probe.error?.code !== "preset-off") {
        return {
            link: () => null,
            warning: `No play links: ${probe.error?.message ?? "the router gives none"} (${probe.error?.reason ?? ""}).`,
        };
    }

    const row = gate.presets["meetings-play"];
    const routed: LinkGate = {
        ...gate,
        presets: {
            ...gate.presets,
            "meetings-play": { ...row, available: true, enabled: true, routed: true, missing: [] },
        },
    };

    return {
        link: (atSec) => build(atSec, routed).link,
        warning: `The play links open nothing until the router preset is on: ${enable}.`,
    };
}
