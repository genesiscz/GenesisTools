import { type MeetingsConfig, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingsStateError } from "@genesiscz/utils/meetings/conflict";
import type { MeetingItem, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { engineSuggestion } from "../answer-checks";
import { linesOfRange } from "../engine/learning/heard-voice";
import {
    itemsNamed,
    openQuestions,
    type QuestionItem,
    questionLabel,
    questionRank,
    withinListenThreshold,
} from "../questions";
import { askerOf } from "../shared-voices/plan";
import type { MeetingVoice } from "../shared-voices/read";
import { isCopy, openVoices, sharedGroups } from "../shared-voices/settle";
import { copiedTranscript } from "../sources";
import { QUEUE_LIMIT, QUEUE_SCHEMA, type QuestionQueue, type QueueQuestion } from "./schema";

const keyOf = (meeting: string, question: string) => `${meeting}/${question}`;

const isOpenRange = (item: MeetingItem) => item.kind === "speaker-range" && item.status === "suggested";

/** The transcript lines that each of a meeting's ranges covers, read from the record's own copy of its source. */
type LineKeys = (record: MeetingRecord, ranges: readonly MeetingItem[]) => string[];

/**
 * A range can cover many lines, so the lines are counted and not the ranges. A record without a copy, or a range whose
 * lines the copy no longer has, counts as one line under the range's own id.
 */
function lineKeys(store: MeetingStore): LineKeys {
    const read = new Map<string, TranscriptLines | undefined>();

    return (record, ranges) => {
        if (!read.has(record.id)) {
            const transcript = copiedTranscript(record, store);
            read.set(record.id, transcript && new TranscriptLines(transcript));
        }

        const lines = read.get(record.id);
        const keys = ranges.flatMap((range) => {
            const covered = lines && range.kind === "speaker-range" ? linesOfRange(range, lines) : [];
            return covered.length > 0 ? covered.map((index) => `line ${index}`) : [range.id];
        });
        return [...new Set(keys)];
    };
}

const rangesOfVoice = (record: MeetingRecord, voice: unknown) =>
    record.items.filter((item) => isOpenRange(item) && item.evidence?.voiceGroup === voice);

/** The open ranges of its own meeting that an answer names: the ones it decides, and the others of its voice. */
function ownRanges(record: MeetingRecord, question: QuestionItem): MeetingItem[] {
    const voice = question.evidence?.voiceGroup;
    return [
        ...new Set([
            ...itemsNamed(record, question.decides).filter(isOpenRange),
            ...(typeof voice === "string" ? rangesOfVoice(record, voice) : []),
        ]),
    ];
}

/**
 * The open speaker questions of every meeting, the one whose answer settles the most open lines first.
 *
 * A question about a voice that speaks in several meetings counts the lines of all of them: the groups are those of
 * ADR 0128, read afresh, so a meeting that no look has seen yet counts too. Such a voice stands in the queue once. Inside
 * one meeting, and between equal questions, the order is the one that `listen` asks in (`questionRank`).
 *
 * A read: it opens no recording and writes nothing.
 */
export async function questionQueue(options: {
    store: MeetingStore;
    /** `suggest.applyAbove`: a question about a surer line is not asked, as in `listen`. */
    applyAbove?: number;
    /** Only questions whose answer reaches a meeting of this project. */
    project?: string;
    limit?: number;
}): Promise<QuestionQueue> {
    const { store, project } = options;
    const records = new Map(
        store.list().flatMap((record) => (isCopy(store, record) ? [] : [[record.id, record] as const]))
    );
    const projects = new Set([...records.values()].flatMap((record) => record.project ?? []));

    if (project !== undefined && !projects.has(project)) {
        throw new MeetingsStateError(
            "no-project-meetings",
            `No meeting has the project "${project}". Projects with meetings: ${[...projects].sort().join(", ") || "none"}.`
        );
    }

    const keys = lineKeys(store);
    const groups = sharedGroups(store, await openVoices({ store, records: [...records.values()] }));
    /** The group of each question about a shared voice. */
    const groupOf = new Map<string, MeetingVoice[]>();
    /** Questions of a group that another one asks for. */
    const asked = new Set<string>();

    for (const group of groups) {
        const open = group.flatMap((voice) =>
            voice.question?.status === "suggested"
                ? [{ meeting: voice.meeting, voice: voice.voice, seconds: voice.seconds, item: voice.question }]
                : []
        );
        const asker = askerOf(open);
        for (const { meeting, item } of open) {
            groupOf.set(keyOf(meeting, item.id), group);
            if (item !== asker?.item) {
                asked.add(keyOf(meeting, item.id));
            }
        }
    }

    const place = (record: MeetingRecord, lines: readonly string[]): QueueQuestion["meetings"][number] => ({
        meeting: record.id,
        title: record.title || record.id,
        start: record.start,
        ...(record.project ? { project: record.project } : {}),
        items: lines.length,
    });
    const rows = [...records.values()].flatMap((record) =>
        openQuestions(record)
            .filter((item) => item.about === "speaker" && withinListenThreshold(item, options.applyAbove))
            .filter((item) => !asked.has(keyOf(record.id, item.id)))
            .map((item) => {
                const lines = new Map([[record.id, keys(record, ownRanges(record, item))]]);
                for (const voice of groupOf.get(keyOf(record.id, item.id)) ?? []) {
                    const other = records.get(voice.meeting);
                    if (other && other !== record) {
                        const found = keys(other, rangesOfVoice(other, voice.voice));
                        lines.set(other.id, [...new Set([...(lines.get(other.id) ?? []), ...found])]);
                    }
                }

                const [own, ...others] = [...lines].map(([id, found]) => place(records.get(id)!, found));
                return {
                    record,
                    item,
                    lines: [...lines].flatMap(([id, found]) => found.map((line) => keyOf(id, line))),
                    meetings: [own!, ...others.sort((x, y) => y.items - x.items)],
                };
            })
    );
    const wanted = rows
        .filter(({ meetings }) => project === undefined || meetings.some((one) => one.project === project))
        .sort(
            (a, b) =>
                b.lines.length - a.lines.length ||
                questionRank(b.item) - questionRank(a.item) ||
                b.record.start.localeCompare(a.record.start) ||
                a.item.fromSec - b.item.fromSec
        );
    return {
        schema: QUEUE_SCHEMA,
        ...(project === undefined ? {} : { project }),
        total: {
            questions: wanted.length,
            // Two questions can be about one line, and it counts once.
            settles: new Set(wanted.flatMap(({ lines }) => lines)).size,
            meetings: new Set(wanted.flatMap(({ meetings }) => meetings.map(({ meeting }) => meeting))).size,
        },
        questions: wanted.slice(0, options.limit).map(({ record, item, meetings, lines }): QueueQuestion => {
            const suggested = item.proposed?.answer ?? engineSuggestion(record, item);
            return {
                key: keyOf(record.id, item.id),
                meeting: record.id,
                title: record.title || record.id,
                start: record.start,
                ...(record.project ? { project: record.project } : {}),
                question: item.id,
                label: questionLabel(record, item.id),
                text: item.question,
                choices: item.choices,
                ...(suggested ? { suggested } : {}),
                ...(item.confidence === undefined ? {} : { confidence: item.confidence }),
                fromSec: item.fromSec,
                toSec: item.toSec,
                settles: lines.length,
                meetings,
            };
        }),
    };
}

/** The queue as the command, the service and the REPL read it: the apply line of the config, and a page by default. */
export async function readQuestionQueue(options: {
    store: MeetingStore;
    project?: string;
    limit?: number;
    config?: MeetingsConfig;
}): Promise<QuestionQueue> {
    const { config, limit = QUEUE_LIMIT, ...rest } = options;
    const { suggest } = (config ?? (await new MeetingsConfigStore().read())).global;
    return questionQueue({ ...rest, limit, applyAbove: suggest.applyAbove });
}
