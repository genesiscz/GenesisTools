import { sha256Json } from "@genesiscz/utils/hash";
import { type MeetingsConfig, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import {
    type DecisionActor,
    isPersonActor,
    joinAliases,
    type MeetingItem,
    type MeetingRecord,
    type MeetingStore,
    toJoinedSec,
    VOICE_JOIN,
} from "@genesiscz/utils/meetings/record";
import { readVoiceLibrary } from "@genesiscz/utils/meetings/voice-library";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { AnswerRecheckAction } from "./decision-actions";
import { callerActor, DecisionJournal, type JournalReadEntry, same } from "./decision-journal";
import { microphoneVoiceOf } from "./engine/evidence/SharedMicrophone";
import { heardSamples } from "./engine/learning/heard-samples";
import { linesOfRange } from "./engine/learning/heard-voice";
import { coversLine } from "./engine/review/contradiction";
import { aboutVoice } from "./engine/review/WholeVoiceQuestions";
import { meetingsNoting, undoNoted, writeNoted } from "./journaled-changes";
import { decidedLines } from "./listen-answers";
import { OpenedMeeting } from "./opened-meeting";
import { playedEnough, playedPart } from "./played-part";
import { cutToPlayed, runsOf } from "./question-answers";
import type { QuestionItem, RangeItem } from "./questions";
import type { LinkedSource } from "./sources";
import { standingAssignment } from "./speaker-assign";

/**
 * The past under the rule of ADR 0116. Until 2026-12-22 an answer to a speaker question confirmed every line of the
 * question's stretch, raised other ranges of the same label and settled other questions. This takes back what the
 * question's clip does not play, with the functions that a new answer uses, and nothing that a person decided in
 * another way. The clip was not cut at `longestClipSec` then, so a person can have heard some of these lines.
 */

const KIND: AnswerRecheckAction["kind"] = "answer-recheck";

/** One thing that a recheck takes back. */
export interface RecheckedItem {
    meeting: string;
    /** `opened`: lines that an answer named outside its clip; `lowered`: a guess it raised; `asked`: a question open again. */
    change: keyof typeof CHANGES;
    /** The item as the answer left it. */
    item: string;
    /** The question whose answer did it. */
    question: string;
    fromSec: number;
    toSec: number;
    /** How many lines lose the name of the answer (`opened`). */
    lines?: number;
}

/** What each change is counted as. */
const CHANGES = { opened: "lines", lowered: "raised", asked: "questions" } as const;

interface RecheckCount {
    /** Lines that lose the name of an answer: a guess again, or what somebody had decided before that answer. */
    lines: number;
    /** Ranges that an answer had raised, back in their state before it. */
    raised: number;
    /** Questions that are open again: an answer had settled them, or its own clip plays none of their lines. */
    questions: number;
}

export interface AnswerRecheck {
    status: "preview" | "applied";
    items: RecheckedItem[];
    meetings: Array<RecheckCount & { meeting: string }>;
    total: RecheckCount & { meetings: number; skipped: number };
    /** The meetings that hold such answers and whose transcript does not read: nobody knows what is to do there. */
    skipped: Array<{ meeting: string; reason: string }>;
    planToken: string;
    /** Applied only: `undoAnswerRecheck` takes it. Absent when there was nothing to do. */
    token?: string;
    /** The folder with the records, journals and voice library as they were. */
    backup?: string;
}

interface RecheckAccess {
    store: MeetingStore;
    linkedSource?: (record: MeetingRecord) => LinkedSource | undefined;
    config?: () => Promise<MeetingsConfig>;
}

/** The answer still names the range as it left it: the same decision over the same lines. */
function standsAs(item: MeetingItem | undefined, after: MeetingItem | undefined, token: string): item is RangeItem {
    return (
        item?.kind === "speaker-range" &&
        after?.kind === "speaker-range" &&
        item.status === "confirmed" &&
        after.status === "confirmed" &&
        item.decision?.token === token &&
        item.label === after.label &&
        item.fromSec === after.fromSec &&
        item.toSec === after.toSec
    );
}

/** A guess that an answer raised by the old rule. The new rule marks its own guesses with `notPlayedBy` too. */
function raisedBy(item: MeetingItem | undefined, question: string): boolean {
    return (
        item?.kind === "speaker-range" &&
        item.status === "suggested" &&
        item.evidence?.propagatedFrom === question &&
        item.evidence.notPlayedBy === undefined
    );
}

/**
 * Every item that an answer changed, as it was before the answer. An answer that replaced an earlier one of the same
 * question starts from what the earlier one left, so its own past starts before that one.
 */
function statesBefore(entry: JournalReadEntry, entryOf: ReadonlyMap<string, JournalReadEntry>) {
    const states = new Map<string, MeetingItem | undefined>(entry.changes.map(({ id, before }) => [id, before]));
    let at: JournalReadEntry | undefined = entry;

    while (at?.action.kind === "answer" && at.action.replaces) {
        at = entryOf.get(at.action.replaces);

        for (const { id, before, after } of at?.changes ?? []) {
            const state = states.get(id);
            const token = state?.decision?.token;

            if (state && (token ? token === after?.decision?.token : same(state, after))) {
                states.set(id, before);
            }
        }
    }

    return states;
}

interface SpeakerAnswer {
    entry: JournalReadEntry;
    /** The question before and after its answer. */
    asked: QuestionItem;
    answered: QuestionItem;
    states: ReturnType<typeof statesBefore>;
}

/** The answers to speaker questions that stand, newest first: one that gives way can show an older one below it. */
function speakerAnswers(entries: readonly JournalReadEntry[]): SpeakerAnswer[] {
    const entryOf = new Map(entries.map((entry) => [entry.token, entry]));
    return entries.flatMap((entry) => {
        if (entry.action.kind !== "answer" || entry.copiedFrom || entry.revertedBy || !entry.question) {
            return [];
        }

        const states = statesBefore(entry, entryOf);
        const asked = states.get(entry.question);
        const answered = entry.changes.find(({ id }) => id === entry.question)?.after;
        return asked?.kind === "question" && asked.about === "speaker" && answered?.kind === "question"
            ? [{ entry, asked, answered, states }]
            : [];
    });
}

/** Whether a recheck has to look at the meeting's transcript at all. */
function hasCandidates(record: MeetingRecord, answers: readonly SpeakerAnswer[]): boolean {
    const items = new Map(record.items.map((item) => [item.id, item]));
    return answers.some(
        ({ entry }) =>
            entry.settled.length > 0 ||
            entry.changes.some(
                ({ id, after }) =>
                    standsAs(items.get(id), after, entry.token) || raisedBy(items.get(id), entry.question!)
            )
    );
}

type LineDecided = (line: { index: number; label: string }, since?: { answer: string; range: string }) => boolean;

/**
 * The lines that a person decided in another way than by the answer: an assignment, a played voice sample they named,
 * or a later decision about another range of the line. An agent's assignment is no person's word.
 */
function decidedByPerson(options: {
    store: MeetingStore;
    journal: DecisionJournal;
    record: MeetingRecord;
    lines: TranscriptLines;
}): LineDecided {
    const { store, journal, record, lines } = options;
    const { assignments } = journal.nameDeciders(record);
    const played = heardSamples(store, record.id);
    const aliases = joinAliases(record);
    const samples = (played.size > 0 ? readVoiceLibrary().library.samples : []).flatMap((sample) => {
        const offsetMs = aliases.get(sample.meeting) ?? (sample.meeting === record.id ? 0 : undefined);
        return played.has(sample.id) && offsetMs !== undefined
            ? [{ fromSec: toJoinedSec(sample.fromSec, offsetMs), toSec: toJoinedSec(sample.toSec, offsetMs) }]
            : [];
    });
    return ({ index, label }, since) => {
        const span = lines.span(index);

        if (!span) {
            return false;
        }

        const { fromSec, toSec } = span;
        const assigned = standingAssignment(record.speakers.assignments, { label, atSec: fromSec, index });
        return (
            (assigned !== undefined && assignments.get(assigned.at) !== "agent") ||
            samples.some((sample) => sample.fromSec < toSec && sample.toSec > fromSec) ||
            (since !== undefined &&
                record.items.some(
                    (item) =>
                        item.kind === "speaker-range" &&
                        item.id !== since.range &&
                        item.status === "confirmed" &&
                        isPersonActor(item.decision?.actor?.kind) &&
                        Date.parse(item.decidedAt ?? "") > Date.parse(since.answer) &&
                        coversLine(item, { index, label, fromSec })
                ))
        );
    };
}

interface RecheckInput {
    answers: readonly SpeakerAnswer[];
    lines: TranscriptLines;
    longestSec: number;
    decided: LineDecided;
    now: string;
}

/** Takes back in one record what its old answers named outside the clip, raised and settled. Mutates `record`. */
function recheckRecord(record: MeetingRecord, input: RecheckInput): RecheckedItem[] {
    const { answers, lines, decided } = input;
    const rows: RecheckedItem[] = [];
    const itemOf = (id: string) => record.items.find((item) => item.id === id);
    const putBack = (item: MeetingItem, state: MeetingItem | undefined) => {
        record.items.splice(record.items.indexOf(item), 1, ...(state ? [structuredClone(state)] : []));
    };
    const note = (
        change: RecheckedItem["change"],
        item: { id: string; fromSec: number; toSec: number },
        answer: SpeakerAnswer,
        count?: number
    ) => {
        const { id, fromSec, toSec } = item;
        rows.push({
            meeting: record.id,
            change,
            item: id,
            question: answer.asked.id,
            fromSec,
            toSec,
            ...(count === undefined ? {} : { lines: count }),
        });
    };

    for (const answer of answers) {
        const { entry, asked, answered, states } = answer;
        const targets = new Set([...asked.decides, ...answered.decides]);
        const named = entry.changes.flatMap(({ id, after }) => {
            const item = itemOf(id);
            return standsAs(item, after, entry.token) ? [item] : [];
        });
        const keeps = (range: RangeItem) => (index: number) =>
            decided({ index, label: range.label }, { answer: entry.at, range: range.id });
        const own = named.filter(({ id }) => targets.has(id));
        // The question about one part of a split line plays that part, and an answer by the new rule is cut already.
        const cut =
            asked.evidence?.lineTurn !== undefined ||
            entry.changes.some(({ after }) => after?.evidence?.notPlayedBy === asked.id);

        if (own.length > 0 && !cut) {
            const current = new Set(record.items.map(({ id }) => id));
            const items = [
                ...record.items.map((item) => states.get(item.id) ?? item),
                ...[...states].flatMap(([id, state]) => (state && !current.has(id) ? [state] : [])),
            ];
            const part = playedPart({
                record: { ...record, items },
                question: asked,
                lines,
                longestSec: input.longestSec,
            });
            const cuts = own.map((range) => runsOf({ range, lines, part, keeps: keeps(range) }));
            const heard = own
                .flatMap((range) => linesOfRange(range, lines))
                .filter((index) => playedEnough(part, lines.span(index) ?? asked)).length;
            const oneVoice =
                heard > 0 &&
                !answered.answer?.includes(VOICE_JOIN) &&
                (aboutVoice(asked) || microphoneVoiceOf(asked) !== undefined);

            for (const { range, runs } of cuts) {
                for (const run of runs.filter((one) => !one.heard)) {
                    const at = (line: number | undefined, otherwise: number) =>
                        (line === undefined ? undefined : lines.entries[line]?.startSec) ?? otherwise;
                    const span = { fromSec: at(run.lines[0], range.fromSec), toSec: at(run.lines.at(-1), range.toSec) };
                    note("opened", { id: range.id, ...span }, answer, Math.max(1, run.lines.length));
                }
            }

            const question = itemOf(asked.id);

            if (cuts.every(({ runs }) => runs.every((run) => !run.heard))) {
                // A new answer is refused then and its question stays open. A confirmed question would keep teaching
                // the voice samples of the lines that it no longer names.
                for (const range of own) {
                    putBack(range, states.get(range.id));
                }

                if (question?.kind === "question" && question.status === "confirmed") {
                    note("asked", asked, answer);
                    putBack(question, asked);
                }
            } else {
                cutToPlayed({
                    record,
                    question: question?.kind === "question" ? question : structuredClone(answered),
                    cuts,
                    lines,
                    heard,
                    now: input.now,
                    ...(oneVoice && answered.answer ? { voice: answered.answer } : {}),
                    guessOf: ({ id }) => {
                        const state = states.get(id);
                        return state?.kind === "speaker-range" ? state : undefined;
                    },
                });
            }
        }

        // The ranges of the questions that the answer settled: nobody was asked about them.
        for (const range of named.filter(({ id }) => !targets.has(id))) {
            const indexes = linesOfRange(range, lines);

            if (!indexes.some(keeps(range))) {
                note("opened", range, answer, Math.max(1, indexes.length));
                putBack(range, states.get(range.id));
            }
        }

        for (const { id, after } of entry.changes) {
            const item = itemOf(id);

            if (item?.kind === "speaker-range" && raisedBy(item, asked.id) && same(item, after)) {
                note("lowered", item, answer);
                putBack(item, states.get(id));
            }
        }
    }

    // After every answer gave its lines back: a line of a settled question can stand on another answer.
    for (const answer of answers) {
        for (const id of answer.entry.settled) {
            const item = itemOf(id);
            const state = answer.states.get(id);
            const after = answer.entry.changes.find((change) => change.id === id)?.after;

            if (
                item?.kind === "question" &&
                state?.kind === "question" &&
                state.about === "speaker" &&
                same(item, after) &&
                state.decides.every((target) => itemOf(target)) &&
                linesOpen(record, state, lines, decided)
            ) {
                note("asked", state, answer);
                putBack(item, state);
            }
        }
    }

    return rows;
}

/** Whether a question has lines and none of them has a decided name. */
function linesOpen(record: MeetingRecord, question: QuestionItem, lines: TranscriptLines, decided: LineDecided) {
    const asked = decidedLines({ record, question, transcript: lines });
    return (
        asked.length > 0 &&
        asked.every(({ index, speaker, startSec = question.fromSec }) => {
            const line = { index, label: speaker, fromSec: startSec };
            return (
                !decided(line) &&
                !record.items.some(
                    (item) => item.kind === "speaker-range" && item.status === "confirmed" && coversLine(item, line)
                )
            );
        })
    );
}

function countOf(items: readonly RecheckedItem[]): RecheckCount {
    const count: RecheckCount = { lines: 0, raised: 0, questions: 0 };

    for (const { change, lines = 1 } of items) {
        count[CHANGES[change]] += lines;
    }

    return count;
}

/**
 * What the answers of the past named outside the clip of their question, in one meeting or in all. Reads only, until `apply`: then the
 * lines are guesses again, the raised guesses fall back and the settled questions are open, after a backup.
 */
export async function recheckAnswers(
    options: RecheckAccess & { meeting?: string; apply?: boolean; planToken?: string; actor?: DecisionActor }
): Promise<AnswerRecheck> {
    const { store } = options;
    const journal = new DecisionJournal({ store });
    const now = new Date().toISOString();
    const config = await (options.config?.() ?? new MeetingsConfigStore().read());
    const longestSec = config.global.playback.listen.longestClipSec;
    const transcripts = new Map<string, TranscriptLines>();
    const skipped: AnswerRecheck["skipped"] = [];
    const recheck = (record: MeetingRecord): RecheckedItem[] => {
        const lines = transcripts.get(record.id);
        return lines
            ? recheckRecord(record, {
                  answers: speakerAnswers(journal.read(record.id)),
                  lines,
                  longestSec,
                  decided: decidedByPerson({ store, journal, record, lines }),
                  now,
              })
            : [];
    };
    const items: RecheckedItem[] = [];

    // One after another: each transcript is a read of the source's own database.
    for (const record of store.list()) {
        if (
            (options.meeting !== undefined && record.id !== options.meeting) ||
            !hasCandidates(record, speakerAnswers(journal.read(record.id)))
        ) {
            continue;
        }

        try {
            const opened = OpenedMeeting.of(store, record, options.linkedSource?.(record), config);
            const { transcript } = await opened.meeting();

            if (transcript.length === 0) {
                throw new Error("its transcript has no lines");
            }

            transcripts.set(record.id, new TranscriptLines(transcript));
        } catch (error) {
            skipped.push({ meeting: record.id, reason: error instanceof Error ? error.message : String(error) });
            continue;
        }

        items.push(...recheck(structuredClone(record)));
    }

    const byMeeting = Map.groupBy(items, ({ meeting }) => meeting);
    const found = {
        items,
        meetings: [...byMeeting].map(([meeting, own]) => ({ meeting, ...countOf(own) })),
        total: { ...countOf(items), meetings: byMeeting.size, skipped: skipped.length },
        skipped,
        planToken: sha256Json([KIND, items]),
    };
    const stale = () => new Error("Stale answer recheck preview. Preview again.");

    if (options.planToken && options.planToken !== found.planToken) {
        throw stale();
    }

    if (!options.apply || items.length === 0) {
        return { status: options.apply ? "applied" : "preview", ...found };
    }

    const written = await writeNoted({
        store,
        meetings: [...byMeeting.keys()],
        command: "items recheck",
        change: "take back what old answers named outside the clip of their question",
        backupName: "items-recheck",
        reason: "an older answer named these lines, and the clip of its question does not play them",
        actor: options.actor,
        check: (records) => {
            for (const [meeting, record] of records) {
                if (!same(recheck(structuredClone(record)), byMeeting.get(meeting))) {
                    throw stale();
                }
            }
        },
        mutate: (record): AnswerRecheckAction => {
            const own = Map.groupBy(recheck(record), ({ change }) => change);
            const ids = (change: RecheckedItem["change"]) => [
                ...new Set((own.get(change) ?? []).map(({ item }) => item)),
            ];
            return { kind: KIND, opened: ids("opened"), lowered: ids("lowered"), asked: ids("asked") };
        },
    });
    return { status: "applied", ...found, ...written };
}

/** Gives back every item that one recheck changed. A meeting decided again since keeps its items and says why. */
export async function undoAnswerRecheck(options: { store: MeetingStore; token: string; actor?: DecisionActor }) {
    const { store, token } = options;
    const journal = new DecisionJournal({ store });
    const meetings = meetingsNoting({ store, journal, token, kind: KIND });

    if (meetings.length === 0) {
        throw new Error(`No recheck of answers has the token ${token}. \`items recheck --apply\` prints it.`);
    }

    return {
        token,
        ...(await undoNoted({ journal, meetings, token, kind: KIND, actor: options.actor ?? callerActor() })),
    };
}
