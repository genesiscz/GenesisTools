import { lstatSync } from "node:fs";
import { basename } from "node:path";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import type { SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import { frameIndexPath, ocrPath } from "../../frame-index";
import { type ContextProject, contextProject } from "../../project-suggestions";
import { readScreenRecord, type ScreenRecordRead } from "../../screen-boxes";
import { alignScreenContext, type ScreenContextTimeline, type TimedScreenText } from "../../screen-timeline";
import { sourceRefOf } from "../../sources";
import { type ContextTermLead, contextTermLeads } from "../../suggest-terms";

export type MeetingContextMode = "metadata-only" | "stored-ocr";

type ScreenUnavailable = "missing" | "unsafe-input" | "unreadable" | "unverified-clock" | "unbound";

export type MeetingContextScreen =
    | { kind: "omitted" }
    | { kind: "unavailable"; reason: Exclude<ScreenUnavailable, "unbound">; frames: number }
    | { kind: "unavailable"; reason: "unbound"; frames: number; pending: number; unbound: number; duplicates: number }
    | { kind: "ready"; frames: number; pending: number; unbound: number; duplicates: number };

type ReadingSource = "record" | "source";

export interface ContextPlatformReading {
    atSec: number;
    validUntilSec?: number;
    /** Undefined when unread or when readings disagree at that instant. */
    speaking?: string[];
    muted?: string[];
    sources: ReadingSource[];
    observationGroup: string;
}

export interface MeetingContextResult {
    mode: MeetingContextMode;
    metadata: {
        meeting: string;
        sourceMeetingId: string;
        title: string;
        platform?: MeetingRecord["platform"];
        calendar?: string;
        context: Array<Pick<MeetingRecord["context"][number], "id" | "kind" | "title" | "addedBy">>;
    };
    project: ContextProject;
    screen: MeetingContextScreen;
    observations: {
        attendance: Array<NonNullable<MeetingRecord["attendance"]>["people"][number] & { source: string }>;
        platform: ContextPlatformReading[];
        ocr: TimedScreenText[];
    };
    terms: ContextTermLead[];
}

export interface MeetingContextInput {
    mode: MeetingContextMode;
    record: MeetingRecord;
    meeting: SourceMeeting;
    config: MeetingsConfig;
    screen?: ScreenRecordRead;
}

function agreedNames(values: Array<readonly string[] | undefined>): string[] | undefined {
    const known = values.flatMap((names) =>
        names === undefined
            ? []
            : [[...new Set(names.map((name) => name.trim().normalize("NFC")).filter(Boolean))].sort()]
    );
    const first = known[0];
    return first && known.every((names) => Bun.deepEquals(first, names)) ? first : undefined;
}

/** Source and stored snapshots of the same instant are one platform observation. */
function platformReadings(options: {
    stored: readonly SpeakingObservation[];
    source: readonly SpeakingObservation[];
    observationGroup: string;
}): ContextPlatformReading[] {
    const tag = (observations: readonly SpeakingObservation[], source: ReadingSource) =>
        observations.filter((entry) => Number.isFinite(entry.tSec)).map((entry) => ({ entry, source }));
    const mixed = [...tag(options.stored, "record"), ...tag(options.source, "source")];
    const byTime = Map.groupBy(mixed, ({ entry }) => entry.tSec);
    return [...byTime.entries()]
        .sort(([a], [b]) => a - b)
        .map(([atSec, parts]) => {
            const speaking = agreedNames(
                parts.map(({ entry }) => (entry.speakingUnknown ? undefined : entry.speaking))
            );
            const muted = agreedNames(parts.map(({ entry }) => entry.muted));
            const ends = parts.flatMap(({ entry }) =>
                entry.validUntilSec !== undefined &&
                Number.isFinite(entry.validUntilSec) &&
                entry.validUntilSec >= atSec
                    ? [entry.validUntilSec]
                    : []
            );
            return {
                atSec,
                ...(ends.length ? { validUntilSec: Math.min(...ends) } : {}),
                ...(speaking !== undefined ? { speaking } : {}),
                ...(muted !== undefined ? { muted } : {}),
                sources: [...new Set(parts.map(({ source }) => source))],
                observationGroup: options.observationGroup,
            };
        });
}

function unavailable(reason: Exclude<ScreenUnavailable, "unbound">, frames = 0): MeetingContextScreen {
    return { kind: "unavailable", reason, frames };
}

function storedContextScreen(
    input: MeetingContextInput,
    observationGroup: string
): {
    screen: MeetingContextScreen;
    timeline?: ScreenContextTimeline;
} {
    const { screen: read } = input;
    if (!read) {
        return { screen: unavailable("missing") };
    }

    const ref = sourceRefOf(input.record);
    if (
        !Number.isFinite(read.zeroMs) ||
        (read.clockUncertaintySec !== undefined &&
            (!Number.isFinite(read.clockUncertaintySec) || read.clockUncertaintySec < 0)) ||
        (read.meetingId !== undefined && read.meetingId !== input.record.id) ||
        (ref && ref.sourceMeetingId !== input.meeting.sourceMeetingId)
    ) {
        return { screen: unavailable("unverified-clock", read.rows.length) };
    }

    const timeline = alignScreenContext({ read, observationGroup });
    const { frames, pending, unbound, duplicates, observations } = timeline;
    if (observations.length) {
        return { screen: { kind: "ready", frames, pending, unbound, duplicates }, timeline };
    }

    return {
        screen: frames
            ? { kind: "unavailable", reason: "unbound", frames, pending, unbound, duplicates }
            : unavailable("missing"),
    };
}

type ScreenAdapter = typeof storedContextScreen;
const SCREEN_ADAPTERS: Record<MeetingContextMode, ScreenAdapter> = {
    "metadata-only": () => ({ screen: { kind: "omitted" } }),
    "stored-ocr": storedContextScreen,
};

/** Cross-checks already collected context. The result has no write, provider, or identity authority. */
export function extractMeetingContext(input: MeetingContextInput): MeetingContextResult {
    const { record, meeting, config, mode } = input;
    const ref = sourceRefOf(record);
    const bound = ref ? ref.sourceMeetingId === meeting.sourceMeetingId : record.start === meeting.start;
    const observationGroup = `meeting-ui:${record.id}`;
    const project = contextProject({ record, meeting: bound ? meeting : { ...meeting, calendar: undefined }, config });
    const { screen, timeline } = SCREEN_ADAPTERS[mode](input, observationGroup);
    const attendance = record.attendance;
    return {
        mode,
        metadata: {
            meeting: record.id,
            sourceMeetingId: meeting.sourceMeetingId,
            title: record.title,
            platform: record.platform,
            calendar: record.calendar?.calendar ?? (bound ? meeting.calendar?.calendar : undefined),
            context: record.context.map(({ id, kind, title, addedBy }) => ({ id, kind, title, addedBy })),
        },
        project,
        screen,
        observations: {
            attendance: (attendance?.people ?? [])
                .filter(({ fromSec, toSec }) => Number.isFinite(fromSec) && Number.isFinite(toSec) && toSec > fromSec)
                .map((stay) => ({ ...stay, source: attendance!.from })),
            platform: platformReadings({
                stored: record.evidence?.indicator ?? [],
                source: bound ? (meeting.observations ?? []) : [],
                observationGroup,
            }),
            ocr: timeline?.observations ?? [],
        },
        terms: bound ? contextTermLeads({ record, entries: meeting.transcript, config, project, timeline }) : [],
    };
}

/** Read the two local capture indexes. Non-regular inputs, unverified clocks and missing files have explicit states. */
export async function loadMeetingContext(
    input: Omit<MeetingContextInput, "screen"> & { store: MeetingStore }
): Promise<MeetingContextResult> {
    const { record, meeting, store } = input;
    const fallback = () => extractMeetingContext(input);
    const without = (reason: Exclude<ScreenUnavailable, "unbound">): MeetingContextResult => ({
        ...fallback(),
        screen: unavailable(reason),
    });
    if (input.mode === "metadata-only") {
        return fallback();
    }

    try {
        if (basename(record.id) !== record.id || record.id === "." || record.id === "..") {
            return without("unsafe-input");
        }

        const folder = store.folder(record.id);
        const directory = lstatSync(folder, { throwIfNoEntry: false });
        if (directory && !directory.isDirectory()) {
            return without("unsafe-input");
        }

        const stats = [frameIndexPath(folder), ocrPath(folder)].map((path) =>
            lstatSync(path, { throwIfNoEntry: false })
        );
        if (stats.some((stat) => stat && !stat.isFile())) {
            return without("unsafe-input");
        }

        if (stats.every((stat) => stat === undefined)) {
            return without("missing");
        }

        const ref = sourceRefOf(record);
        const clock = record.recording?.clock;
        if (
            !clock ||
            !ref ||
            ref.sourceId !== clock.source ||
            ref.sourceMeetingId !== meeting.sourceMeetingId ||
            record.join
        ) {
            return without("unverified-clock");
        }

        return extractMeetingContext({
            ...input,
            screen: readScreenRecord({ store, record, zeroMs: Date.parse(clock.startedAt), savedOnly: true }),
        });
    } catch (_error) {
        return without("unreadable");
    }
}
