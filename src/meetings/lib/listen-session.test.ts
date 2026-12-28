import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import type { Correction } from "@genesiscz/utils/meetings/corrections";
import { meetingPeopleNames } from "@genesiscz/utils/meetings/people-directory";
import { type MeetingItem, type MeetingRecord, MeetingStore, nextId } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { Storage } from "@genesiscz/utils/storage/storage";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { ANSWER_LOG_FILE, readAnswerEvents } from "./answer-log";
import type { cutClip } from "./audio";
import { decideItems } from "./decide";
import type { AnswerAction, AnswerCheck } from "./decision-actions";
import { DecisionJournal } from "./decision-journal";
import { duplicateMeeting } from "./duplicate";
import { type BlindReviewObservation, prepareMeetingReview, reconcileBlindReview } from "./engine/review/blind";
import { previouslyAskedReviewTargets, selectReviewQuestions } from "./engine/review/material-questions";
import { findingItems, findingsFileSchema } from "./findings";
import { itemLines } from "./listen-answers";
import { questionClip, SPEAKER_PAD_SEC, writeQuestionClips } from "./listen-clips";
import { listenQuestionFindings, roundQuestionIds, selectedQuestionIds } from "./listen-input";
import { runRound } from "./listen-round";
import {
    type AskedQuestion,
    type ListenAdapter,
    type ListenOutcome,
    ListenSession,
    type SessionNote,
} from "./listen-session";
import { GivenAnswerAdapter } from "./listen-session-answer";
import { answerVocabulary, siblingChoices } from "./question-answers";
import {
    askedSpotSec,
    heardClip,
    type NewQuestion,
    openQuestions,
    type QuestionItem,
    questionKey,
    questionView,
    questionWarnings,
    reviewTargetBounds,
    wordQuestions,
} from "./questions";
import { sineToneSound } from "./tone-sound";

const now = "2026-11-02T15:00:00.000Z";
let stores = 0;

type Scripted = ListenOutcome | ((asked: AskedQuestion) => Promise<ListenOutcome>);

/** Answers from a script, one entry per asked question; an empty script stops. */
class ScriptedAdapter implements ListenAdapter {
    readonly asked: AskedQuestion[] = [];
    readonly notes: SessionNote[] = [];

    readonly checks: AnswerCheck[] = [];

    constructor(
        private readonly script: Scripted[],
        private readonly leave = true,
        /** The choice that the person picks when a saved answer is asked back; the first one by default. */
        private readonly pick = 0
    ) {}

    async settle(check: AnswerCheck): Promise<AnswerAction | undefined> {
        this.checks.push(check);
        return check.choices[this.pick]?.action;
    }

    async ask(asked: AskedQuestion): Promise<ListenOutcome> {
        this.asked.push(asked);
        const next = this.script.shift();

        if (next === undefined) {
            return "stop";
        }

        return typeof next === "function" ? await next(asked) : next;
    }

    async confirmLeave(): Promise<boolean> {
        return this.leave;
    }

    note(note: SessionNote): void {
        this.notes.push(note);
    }
}

function question(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        kind: "question",
        status: "suggested",
        about: "speaker",
        fromSec: 10,
        toSec: 20,
        question: `Who speaks (${id})?`,
        choices: ["Alice Example", "Bob Example"],
        decides: [],
        rules: [],
        suggestedAt: now,
        ...extra,
    };
}

function term(id: string, atSec: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { id, kind: "term", status: "suggested", atSec, heard: "Ada", rules: [], suggestedAt: now, ...extra };
}

const transcript: TranscriptEntry[] = [
    { speaker: "A", startSec: 10, text: "první" },
    { speaker: "B", startSec: 12, text: "druhá" },
    { speaker: "A", startSec: 20, text: "po" },
];

async function fixture(items: Record<string, unknown>[]) {
    stores += 1;
    const store = new MeetingStore(new Storage(`meetings-session-${stores}`));
    const meeting = await store.create(
        { title: "Planning", start: "2026-11-02T14:00:00.000Z", createdBy: "new", items: items as MeetingItem[] },
        { command: "test", change: "fixture" }
    );
    const logPath = join(store.folder(meeting.id), ANSWER_LOG_FILE);
    const ledger: Correction[] = [];
    const session = (
        adapter: ListenAdapter,
        extra: {
            only?: string;
            selected?: string[];
            budget?: number;
            join?: boolean;
            askKnown?: boolean;
            record?: MeetingRecord;
            transcript?: (record: MeetingRecord) => Promise<TranscriptEntry[]>;
            ledger?: (corrections: Correction[]) => void;
        } = {}
    ) =>
        new ListenSession({
            store,
            meeting: extra.record ?? meeting,
            logPath: join(store.folder(extra.record?.id ?? meeting.id), ANSWER_LOG_FILE),
            adapter,
            ...(extra.only ? { only: extra.only } : {}),
            ...(extra.selected ? { selected: extra.selected } : {}),
            budget: extra.budget ?? 10,
            minPriority: 0,
            longestClipSec: 30,
            ...(extra.join ? { joinRunningRound: true } : {}),
            askKnown: extra.askKnown,
            split: { transcript: extra.transcript ?? (async () => transcript) },
            ledger: extra.ledger ?? ((corrections) => ledger.push(...corrections)),
        });
    const read = (): MeetingRecord => store.read(meeting.id)!;
    const item = (id: string) => read().items.find((entry) => entry.id === id);
    const events = () => readAnswerEvents(logPath).map((event) => event.event);
    return { store, meeting, logPath, ledger, session, read, item, events };
}

describe("optional review policy", () => {
    const speaker = (id: string, fromSec: number, name: string, extra?: Record<string, unknown>) => ({
        id,
        kind: "speaker-range",
        status: "suggested",
        label: "Host channel",
        speaker: name,
        fromSec,
        toSec: fromSec,
        suggestedAt: now,
        rules: [],
        evidence: { endSec: fromSec + 4 },
        ...extra,
    });
    const candidate = (id: string, at: number, extra?: Partial<NewQuestion>): NewQuestion => ({
        kind: "question",
        status: "suggested",
        about: "speaker",
        fromSec: at,
        toSec: at + 4,
        question: "Who is speaking?",
        choices: ["Alice Example", "Bob Example"],
        decides: [id],
        clip: { fromSec: at, toSec: at + 4 },
        rules: [],
        confidence: 0.4,
        signature: "same-choice-list",
        evidence: { labels: ["Host channel"], words: 14, impact: 2 },
        ...extra,
    });

    test("only the exact speaker's commitment bypasses the review budget, including on a time tie", async () => {
        const statements = [
            "The calendar shows tomorrow, right?",
            "I will send the report.",
            "Takže já to pošlu ještě dnes.",
            "We agreed to roll back.",
            "The discussion about the deadline continued.",
            "We decided to test it again.",
            "The same topic comes up in another conversation.",
        ];
        const { meeting } = await fixture(
            statements.map((_, i) =>
                speaker(`i${i + 1}`, i * 5, "Alice Example", {
                    evidence: { transcriptLine: i, endSec: i * 5 + 4, ...(i === 6 ? { labelConflict: true } : {}) },
                })
            )
        );
        const entries = statements.map((text, i) => ({
            speaker: "Host channel",
            text,
            startSec: i * 5,
            endSec: i * 5 + 4,
        }));
        entries.push({ speaker: "Other", text: "I will send it.", startSec: 1, endSec: 2 });
        entries.push({ speaker: "Host channel", text: "I will deliver the order.", startSec: 20, endSec: 21 });
        const context = { listenBelow: 0.6, transcript: entries, points: [], materialReview: true };
        const requests = statements.map((_, i) => candidate(`i${i + 1}`, i * 5, { evidence: { reviewOnly: true } }));
        const result = selectReviewQuestions(requests, meeting.items, { budget: 0, context });
        expect(result.questions.map((q) => q.decides[0]).sort()).toEqual(["i2", "i3", "i4", "i6", "i7"]);
        expect(result.deferred.flatMap((d) => d.targetIds).sort()).toEqual(["i1", "i5"]);
        expect(selectReviewQuestions(requests, meeting.items, { budget: 7, context }).questions).toHaveLength(7);
    });

    test("an assigned summary action cannot turn every partial word match into another commitment", async () => {
        const statements = [
            "The release calendar lists the sample.",
            "The release calendar lists the sample export.",
            "I will check the release calendar.",
            "Another release calendar lists the sample export.",
            "The warehouse inventory snapshot.",
        ];
        const transcript = statements.map((text, i) => ({
            speaker: "Host channel",
            text,
            startSec: i * 5,
            endSec: i * 5 + 4,
        }));
        const { meeting } = await fixture(
            statements.map((_, i) =>
                speaker(`i${i + 1}`, i * 5, "Alice Example", {
                    evidence: { transcriptLine: i, endSec: i * 5 + 4 },
                })
            )
        );
        const points = ["release calendar sample export", "warehouse inventory snapshot"].map((text) => ({
            kind: "action" as const,
            person: "Alice Example",
            text,
            keyWords: text.split(" "),
        }));
        const context = { listenBelow: 0.6, transcript, points, materialReview: true };
        const requests = statements.map((_, i) => candidate(`i${i + 1}`, i * 5));
        const result = selectReviewQuestions(requests, meeting.items, { context, budget: 0 });
        expect(result.questions.flatMap((q) => q.decides).sort()).toEqual(["i2", "i3", "i4", "i5"]);
        expect(result.deferred.flatMap((d) => d.targetIds)).toEqual(["i1"]);
    });

    test("an ordinary single clip remains optionally correctable while a conflict and a promise stay in the queue", async () => {
        const transcript = [
            "The catalog includes a second page.",
            "The index shows the last page.",
            "I will send the link.",
        ].map((text, index) => ({ speaker: "Host channel", text, startSec: index * 5, endSec: index * 5 + 4 }));
        const { meeting } = await fixture(
            transcript.map(({ startSec, endSec }, i) =>
                speaker(`i${i + 1}`, startSec, "Alice Example", {
                    evidence: {
                        transcriptLine: i,
                        endSec,
                        reviewOnly: true,
                        ...(i === 1 ? { channelConflict: true } : {}),
                    },
                })
            )
        );
        const heard = new Map(
            transcript.map((line, index) => [
                index,
                {
                    index,
                    fromSec: line.startSec,
                    toSec: line.endSec,
                    kind: "single" as const,
                    side: "call" as const,
                    verified: true,
                    samples: 32000,
                    seconds: 40,
                    share: 0.8,
                    digest: "f".repeat(64),
                    group: "c".repeat(64),
                },
            ])
        );
        const requests = transcript.map(({ startSec }, i) => candidate(`i${i + 1}`, startSec));
        const context = {
            listenBelow: 0.6,
            transcript,
            points: [],
            materialReview: true,
            recording: { record: meeting, heard },
        };
        const before = structuredClone(meeting.items);
        const selected = selectReviewQuestions(requests, meeting.items, { context, budget: 12 });
        expect(selected.questions.flatMap((q) => q.decides).sort()).toEqual(["i2", "i3"]);
        expect(selected.deferred).toEqual([{ reason: "low-consequence", targetIds: ["i1"] }]);
        expect(meeting.items).toEqual(before);
        heard.delete(0);
        expect(selectReviewQuestions(requests, meeting.items, { context }).questions).toHaveLength(3);
    });

    test("the review ceiling cannot force a spare, unlinked long passage into the listening queue", async () => {
        const { reviewPolicies } = await import("./engine/review/registry");
        const { modes } = await import("./engine/modes");
        const transcript = [
            "The first appendix is ready.",
            "The colors on this slide are dark.",
            "I will check it.",
        ].map((text, index) => ({
            text,
            startSec: index * 5,
            endSec: index * 5 + 4,
            speaker: "Host channel",
        }));
        const { meeting } = await fixture([
            speaker("i1", 0, "Alice Example", { toSec: 5, evidence: { reviewOnly: true, endSec: 9 } }),
            speaker("i2", 10, "Alice Example", { evidence: { reviewOnly: true, endSec: 14 } }),
        ]);
        const heard = new Map(
            transcript.map((line, index) => [
                index,
                {
                    index,
                    fromSec: line.startSec,
                    toSec: line.endSec,
                    kind: "single" as const,
                    side: "call" as const,
                    verified: true,
                    samples: 48000,
                    seconds: 20,
                    share: 0.6,
                    digest: "c".repeat(64),
                    group: "e".repeat(64),
                },
            ])
        );
        const context = {
            listenBelow: 0.6,
            transcript,
            points: [],
            materialReview: true,
            recording: { record: meeting, heard },
        };
        const run = (mode: typeof modes.automatic.parts.review) => {
            const asks: number[] = [];
            const report = reviewPolicies.create(mode).schedule({
                taken: meeting.items,
                context,
                voiceQuestions: [candidate("i1", 0, { toSec: 9 }), candidate("i2", 10)],
                candidates: [],
                budget: 10,
                words: () => [],
                ask: (q) => {
                    asks.push(q.fromSec);
                    return true;
                },
            });
            return { asks, report };
        };
        const before = structuredClone(meeting.items);
        expect(run("consequential").asks).toHaveLength(2);
        const result = run(modes.automatic.parts.review);
        expect(result.asks).toEqual([10]);
        expect(result.report?.deferred).toEqual([{ reason: "low-consequence", targetIds: ["i1"] }]);
        expect(meeting.items).toEqual(before);
    });

    test("three voices at 300 different times have three representatives and only the answered clip can be confirmed", async () => {
        const { MeetingEngine } = await import("./engine/MeetingEngine");
        const { applySuggestionChanges } = await import("./suggest");
        const { correctTranscript } = await import("./transcript-corrections");
        const { reviewEvidenceOf } = await import("./questions");
        const names = ["Alice Example", "Bob Example", "Jules Example"];
        const text = "This section discusses the next page of the design.";
        const rows = Array.from({ length: 300 }, (_, index) => ({
            index,
            startSec: index * 5,
            endSec: index * 5 + 4,
            text,
            label: "Host channel",
            speaking: {},
            energyMic: 0.99,
            energyMicRaw: 0.99,
            micShare: 1,
            echoOfCall: 0,
        }));
        const fx = await fixture(
            rows.map((row) =>
                speaker(`i${row.index + 1}`, row.startSec, names[row.index % 3]!, {
                    confidence: 0.4,
                    rules: [MeetingRule.Channel],
                    candidates: names,
                    evidence: { endSec: row.endSec, transcriptLine: row.index, reviewOnly: true, listen: true },
                })
            )
        );
        const entries = rows.map(({ startSec, endSec, text }) => ({ speaker: "Host channel", startSec, endSec, text }));
        await fx.store.update(fx.meeting.id, { command: "test", change: "room members" }, (record) => {
            record.seats = { room: [...names], remote: [] };
            record.participants = names.map((name) => ({ name, from: ["user"] }));
        });
        const source = fx.read();
        const hearing = rows.map((r) => ({
            index: r.index,
            fromSec: r.startSec,
            toSec: r.endSec,
            side: "mic" as const,
            kind: "single" as const,
            verified: true,
            group: String(r.index % 3).repeat(64),
            samples: 48000,
            share: 1 / 3,
            seconds: 300,
            digest: String(r.index).padStart(64, "0"),
        }));
        const plan = (
            record: MeetingRecord,
            observed: import("./engine/input/RecordingObservations").Hearing[] = hearing
        ) =>
            MeetingEngine.named("automatic").plan({
                record,
                meeting: {
                    sourceMeetingId: "local",
                    title: "Routine",
                    start: now,
                    participants: record.participants,
                    transcript: entries,
                    speakers: [],
                    folders: [],
                },
                now,
                measuredLines: rows,
                hearings: observed,
                rules: ["speakers"],
                questionBudget: 350,
                dictionary: { abbrExpansion: "every", entries: [] },
                sourceWords: [],
            });
        await fx.store.update(fx.meeting.id, { command: "test", change: "review" }, (record) =>
            applySuggestionChanges(record, plan(source))
        );
        const saved = fx.read();
        const questions = openQuestions(saved);
        expect(questions).toHaveLength(3);
        const first = questions[0]!;
        const group = reviewEvidenceOf(first)?.voice;
        expect(group?.related).toHaveLength(99);
        expect(first.decides).toHaveLength(1);
        expect(reviewEvidenceOf(first)?.counterexample?.fromSec).not.toBe(first.fromSec);
        expect(prepareMeetingReview({ record: saved, sourceRevision: "one", entries }).packet.targets).toHaveLength(3);
        expect(plan(saved).fresh.filter((i) => i.kind === "question")).toHaveLength(0);
        const degraded = hearing.map((h, i) => (i === 299 ? { ...h, kind: "overlap" as const, group: undefined } : h));
        expect(plan(source, degraded).fresh.filter((i) => i.kind === "question")).toHaveLength(4);
        const journal = new DecisionJournal({ store: fx.store, ledger: () => {} });
        const read = (record: MeetingRecord, withSuggested = true) =>
            correctTranscript({
                record,
                transcript: entries,
                config: meetingsConfigSchema.parse({}),
                format: "json",
                withSuggested,
            }).entries;
        const before = read(saved);
        const answer = first.choices[1]!;
        const peer = group!.related[0]!;
        const changed = await journal.apply({
            meeting: saved.id,
            actor: { kind: "listen" },
            action: { kind: "answer", question: first.id, answer },
        });
        const decided = fx.read();
        expect(decided.items.filter((i) => i.kind === "speaker-range" && i.status === "confirmed")).toHaveLength(1);
        expect(read(decided)[peer.index]).toMatchObject({ band: "guess" });
        expect(read(decided)[peer.index]?.speaker).toContain(answer);
        expect(read(decided, false)[peer.index]?.speaker).not.toContain(answer);
        const stale = structuredClone(decided);
        stale.seats = { room: [names[0]!], remote: [] };
        expect(read(stale)[peer.index]).toEqual(before[peer.index]);
        await journal.revert({ meeting: saved.id, actor: { kind: "listen" }, token: changed.entry!.token });
        expect(read(fx.read())).toEqual(before);
        await journal.apply({
            meeting: saved.id,
            actor: { kind: "window" },
            action: { kind: "answer", question: first.id, answer, lookAlikes: "leave" },
        });
        expect(read(fx.read())[peer.index]).toEqual(before[peer.index]);
    });

    async function checkBroadRule(side: "mic" | "call") {
        const { MeetingEngine } = await import("./engine/MeetingEngine");
        const { applySuggestionChanges } = await import("./suggest");
        const { correctTranscript } = await import("./transcript-corrections");
        const { reviewEvidenceOf } = await import("./questions");
        const names = ["Birch Example", "Elm Example"];
        const rows = Array.from({ length: 60 }, (_, index) => ({
            index,
            startSec: index * 6,
            endSec: index * 6 + 4,
            text: "The next item concerns the page layout.",
            label: "Host channel",
            speaking: {},
            energyMic: side === "mic" ? 0.99 : 0.01,
            micShare: side === "mic" ? 1 : 0,
            energyMicRaw: side === "mic" ? 0.99 : 0.01,
            echoOfCall: 0,
        }));
        const end = rows.at(-1)!;
        const fx = await fixture([
            speaker("i1", 0, "", {
                speaker: undefined,
                toSec: end.startSec,
                confidence: 0.4,
                rules: [MeetingRule.Channel],
                candidates: names,
                evidence: { endSec: end.endSec, reviewOnly: true },
            }),
        ]);
        await fx.store.update(fx.meeting.id, { command: "test", change: "seating" }, (record) => {
            record.seats =
                side === "mic" ? { room: names, remote: [] } : { room: [], remote: names.map((name) => ({ name })) };
            record.participants = names.map((name) => ({ name, from: ["user"] }));
        });
        const source = fx.read();
        const transcript = rows.map(({ startSec, endSec, text, label }) => ({
            speaker: label,
            startSec,
            endSec,
            text,
        }));
        const hearing = rows.map((r) => ({
            index: r.index,
            fromSec: r.startSec,
            toSec: r.endSec,
            side,
            kind: r.index === 58 ? ("overlap" as const) : ("single" as const),
            verified: true,
            group: String(r.index % 2).repeat(64),
            samples: 48000,
            share: 0.5,
            seconds: 90,
            digest: String(r.index).padStart(64, "0"),
        }));
        const plan = (record: MeetingRecord, observed = hearing, budget = 12) =>
            MeetingEngine.named("automatic").plan({
                meeting: {
                    sourceMeetingId: "test",
                    title: "Test",
                    start: now,
                    speakers: [],
                    folders: [],
                    transcript,
                    participants: record.participants,
                },
                record,
                now,
                measuredLines: rows,
                hearings: observed,
                rules: ["speakers"],
                questionBudget: budget,
                dictionary: { abbrExpansion: "every", entries: [] },
                sourceWords: [],
            });
        expect(plan(source, hearing, 1).fresh.filter((i) => i.kind === "question")).toHaveLength(1);
        await fx.store.update(fx.meeting.id, { command: "test", change: "review" }, (record) =>
            applySuggestionChanges(record, plan(source))
        );
        const saved = fx.read();
        const questions = openQuestions(saved);
        expect(questions).toHaveLength(2);
        expect(plan(saved).fresh.filter((i) => i.kind === "question")).toHaveLength(0);
        const first = questions.find((q) => q.fromSec % 12 === 0)!;
        const peers = reviewEvidenceOf(first)?.voice?.related;
        expect(reviewEvidenceOf(first)?.voice?.side).toBe(side);
        expect(peers).toHaveLength(28);
        const crossed = plan(
            source,
            hearing.map((row) => ({ ...row, side: side === "mic" ? "call" : "mic" }))
        );
        expect(crossed.fresh.some((item) => item.kind === "question" && reviewEvidenceOf(item)?.voice)).toBeFalse();
        expect(peers?.every((p) => p.index % 2 === 0 && p.index !== 58)).toBeTrue();
        expect(first.decides).not.toContain("i1");
        const read = (record: MeetingRecord) =>
            correctTranscript({
                record,
                transcript,
                config: meetingsConfigSchema.parse({}),
                format: "json",
                withSuggested: true,
            }).entries;
        const before = read(saved);
        const journal = new DecisionJournal({ store: fx.store, ledger: () => {} });
        const result = await journal.apply({
            meeting: source.id,
            actor: { kind: "listen" },
            action: { kind: "answer", question: first.id, answer: names[0]! },
        });
        const after = fx.read();
        expect(after.items.filter((item) => item.kind === "speaker-range" && item.status === "confirmed")).toHaveLength(
            1
        );
        const applied = read(after);
        for (const peer of peers!) {
            expect(applied[peer.index]).toMatchObject({ band: "guess" });
            expect(applied[peer.index]?.speaker).toContain(names[0]!);
        }
        expect(applied[58]).toEqual(before[58]);
        expect(applied.filter((_, i) => i % 2 === 1)).toEqual(before.filter((_, i) => i % 2 === 1));
        const rechecked = structuredClone(after);
        applySuggestionChanges(
            rechecked,
            plan(
                after,
                hearing.map((row) => ({ ...row, verified: false }))
            )
        );
        expect(read(rechecked)[peers![0]!.index]).toEqual(before[peers![0]!.index]);
        expect(openQuestions(rechecked).some((q) => reviewEvidenceOf(q)?.voice)).toBeFalse();
        const refreshed = structuredClone(after);
        applySuggestionChanges(refreshed, plan(after));
        expect(read(refreshed)).toEqual(applied);
        const original = after.items.find((item) => item.id === "i1")!;
        const edited = structuredClone(after);
        edited.items.find((item) => item.id === original.id)!.evidence!.recordingClip = "changed";
        expect(read(edited)[peers![0]!.index]).toEqual(before[peers![0]!.index]);
        await journal.revert({ meeting: source.id, actor: { kind: "listen" }, token: result.entry!.token });
        expect(read(fx.read())).toEqual(before);
    }

    test.each(["mic", "call"] as const)(
        "a broad %s rule can nominate two voices without assigning its other lines or new audio",
        checkBroadRule
    );

    test("focusing a continuing call on a commitment restores its own attendees, including after reload", async () => {
        const { LineSpeakers } = await import("./speaker-evidence");
        const { ConsequentialReview } = await import("./engine/review/ConsequentialReview");
        const { groupSpeakerQuestions, refreshSpeakerQuestions } = await import("./questions");
        const { ProposalReconciler } = await import("./engine/evidence/ProposalReconciler");
        const names = ["Alice Example", "Bob Example"];
        const { meeting } = await fixture([
            speaker("i1", 0, names[0]!, { toSec: 8, evidence: { reviewOnly: true, endSec: 12 } }),
        ]);
        meeting.participants = names.map((name) => ({ name, from: ["user"] }));
        const lines = ["I will check the balance.", "I will call the team."].map((text, index) => ({
            text,
            label: "Host channel",
            index,
            startSec: index * 8,
            endSec: index * 8 + 4,
            speaking: {},
            micShare: 0,
            energyMic: 0.01,
        }));
        const transcript = lines.map(({ text, label, startSec, endSec }) => ({
            speaker: label,
            startSec,
            endSec,
            text,
        }));
        const presence = names.map((name, i) => ({ name, fromSec: 0, toSec: i === 0 ? 12 : 5 }));
        const speakers = new LineSpeakers({
            record: meeting,
            lines,
            presence,
            meeting: {
                title: "Example",
                start: now,
                sourceMeetingId: "test",
                speakers: [],
                folders: [],
                participants: meeting.participants,
                transcript,
            },
        });
        const context = { transcript, materialReview: true, listenBelow: 0.6, points: [], speakers, presence };
        const proposals = new ProposalReconciler({ existing: meeting.items, now });
        const voiceQuestions = groupSpeakerQuestions(proposals.taken, new Set(), context);
        expect(voiceQuestions[0]?.choices).toEqual(names.slice(0, 1));
        new ConsequentialReview().schedule({
            context,
            voiceQuestions,
            candidates: [],
            taken: proposals.taken,
            budget: 0,
            words: () => [],
            ask: (q, focus) => proposals.ask(q, focus),
        });
        proposals.finish();
        const choices = (record: MeetingRecord) =>
            openQuestions(record)
                .sort((a, b) => a.fromSec - b.fromSec)
                .map((q) => q.choices);
        expect(choices(meeting)).toEqual([names, names.slice(0, 1)]);
        const reloaded = structuredClone(meeting);
        refreshSpeakerQuestions(reloaded.items, context);
        expect(choices(reloaded)).toEqual(choices(meeting));
    });

    test("a listening correction can challenge the selected side without changing its eligible names", async () => {
        const { LineSpeakers } = await import("./speaker-evidence");
        const { ConsequentialReview } = await import("./engine/review/ConsequentialReview");
        const { groupSpeakerQuestions, refreshSpeakerQuestions } = await import("./questions");
        const { ProposalReconciler } = await import("./engine/evidence/ProposalReconciler");
        const [local, remote, gone] = ["Avery Local", "Blake Remote", "Cory Gone"] as const;
        const { meeting } = await fixture([
            speaker("i1", 10, remote, { evidence: { reviewOnly: true, endSec: 14, transcriptLine: 0 } }),
        ]);
        meeting.participants = [local, remote, gone].map((name) => ({ name, from: ["user"], self: name === local }));
        meeting.seats = { room: [local], remote: [{ name: remote }, { name: gone, toSec: 5, fromSec: 0 }] };
        const line = {
            index: 0,
            startSec: 10,
            endSec: 14,
            label: "Host channel",
            speaking: {},
            text: "I will send the link.",
            micShare: 0,
            energyMic: 0.01,
            energyMicRaw: 0.02,
        };
        const transcript = [{ speaker: line.label, startSec: 10, endSec: 14, text: line.text }];
        const presence = [
            { name: gone, fromSec: 0, toSec: 5 },
            { name: remote, fromSec: 0, toSec: 28 },
        ];
        const speakers = new LineSpeakers({
            record: meeting,
            lines: [line],
            presence,
            selfName: local,
            meeting: {
                title: "Example",
                start: now,
                sourceMeetingId: "test",
                speakers: [],
                folders: [],
                participants: meeting.participants,
                transcript,
            },
        });
        const context = { transcript, materialReview: true, listenBelow: 0.6, points: [], speakers, presence };
        const proposals = new ProposalReconciler({ existing: meeting.items, now });
        const voiceQuestions = groupSpeakerQuestions(proposals.taken, new Set(), context);
        new ConsequentialReview().schedule({
            context,
            voiceQuestions,
            candidates: [],
            taken: proposals.taken,
            budget: 0,
            words: () => [],
            ask: (q, point) => proposals.ask(q, point),
        });
        proposals.finish();
        const q = openQuestions(meeting)[0]!;
        expect(q.choices).toEqual([remote, local]);
        expect(speakers.choices([0])).toEqual([remote]);
        expect(speakers.correctionChoices(0, [remote, "Dana Other"])).toEqual([remote, "Dana Other", local]);
        expect(q.evidence?.review).toMatchObject({ inputChoices: [remote] });
        const reloaded = structuredClone(meeting);
        refreshSpeakerQuestions(reloaded.items, context);
        expect(openQuestions(reloaded)[0]?.choices).toEqual([remote, local]);
    });

    test("a broad rule cannot turn one answer into a confirmation of unplayed speech", async () => {
        const { MeetingEngine } = await import("./engine/MeetingEngine");
        const { applySuggestionChanges } = await import("./suggest");
        const text = ["The first part.", "I will check the balance.", "What happened?", "Pošlu to dnes.", "Thanks."];
        const rows = text.map((word, index) => ({
            index,
            label: "Shared",
            text: word,
            startSec: index * 5,
            endSec: index * 5 + 4,
            micShare: 1,
            energyMic: 0.98,
            speaking: {},
        }));
        const entries = rows.map(({ startSec, endSec, text }) => ({ speaker: "Shared", startSec, endSec, text }));
        const fx = await fixture([
            speaker("i1", 0, "Alice Example", {
                label: "Shared",
                confidence: 0.55,
                toSec: 20,
                rules: [MeetingRule.Channel],
                evidence: { reviewOnly: true, endSec: 24, transcriptLine: 0 },
            }),
        ]);
        await fx.store.update(fx.meeting.id, { command: "test", change: "room members" }, (record) => {
            record.seats = { room: ["Alice Example", "Bob Example"], remote: [] };
            record.participants = record.seats.room.map((name) => ({ name: String(name), from: ["user"] }));
        });
        const plan = (record: MeetingRecord) =>
            MeetingEngine.named("automatic").plan({
                meeting: {
                    title: "One range",
                    start: now,
                    sourceMeetingId: "fixture",
                    transcript: entries,
                    participants: record.participants,
                    speakers: [],
                    folders: [],
                },
                record,
                measuredLines: rows,
                now,
                dictionary: { abbrExpansion: "every", entries: [] },
                sourceWords: [],
                rules: ["speakers", "evidence"],
                quality: { longStretchWords: 1 },
                questionBudget: 0,
            });
        await fx.store.update(fx.meeting.id, { command: "test", change: "review" }, (record) =>
            applySuggestionChanges(record, plan(record))
        );
        const after = fx.read();
        const asks = openQuestions(after).sort((a, b) => a.fromSec - b.fromSec);
        expect(asks.map((q) => q.clip)).toEqual([
            { fromSec: 5, toSec: 9 },
            { fromSec: 15, toSec: 19 },
        ]);
        expect(asks.flatMap((q) => q.decides)).not.toContain("i1");
        expect(
            prepareMeetingReview({ record: after, sourceRevision: "one", entries }).packet.targets.map((t) => t.fromSec)
        ).toEqual([5, 15]);
        expect(plan(after).fresh.filter((item) => item.kind === "question")).toHaveLength(0);
        const journal = new DecisionJournal({ store: fx.store, ledger: () => {} });
        const response = await journal.apply({
            meeting: after.id,
            actor: { kind: "window" },
            action: { kind: "answer", question: asks[0]!.id, answer: "Bob Example" },
        });
        expect(fx.item("i1")?.status).toBe("suggested");
        expect(fx.read().items.filter((item) => item.kind === "speaker-range" && item.status === "confirmed")).toEqual([
            expect.objectContaining({ fromSec: 5, toSec: 5, speaker: "Bob Example" }),
        ]);
        expect(openQuestions(fx.read())).toHaveLength(1);
        await journal.revert({ meeting: after.id, actor: { kind: "window" }, token: response.entry!.token });
        expect(fx.read().items).toEqual(after.items);
    });

    test("a second question plays a remaining target when a higher-priority question consumed its clip", async () => {
        const { meeting } = await fixture([speaker("i1", 10, "Alice Example"), speaker("i2", 30, "Bob Example")]);
        const selected = selectReviewQuestions(
            [
                candidate("i1", 10, { evidence: { consequential: true } }),
                candidate("i1", 10, { toSec: 34, decides: ["i1", "i2"] }),
            ],
            meeting.items
        );
        expect(selected.questions.map((q) => q.decides)).toEqual([["i1"], ["i2"]]);
        expect(selected.questions[1]?.clip).toEqual({ fromSec: 30, toSec: 34 });
        expect(selected.questions[1]?.evidence?.review).toMatchObject({ representative: { fromSec: 30, toSec: 34 } });
    });

    test("a narrowed line question names the time it now plays", async () => {
        const { meeting } = await fixture([speaker("i1", 10, "Alice Example"), speaker("i2", 30, "Bob Example")]);
        const selected = selectReviewQuestions(
            [
                candidate("i1", 10, { evidence: { consequential: true } }),
                candidate("i1", 10, {
                    toSec: 34,
                    decides: ["i1", "i2"],
                    question: 'Who says "move the plan" (0:10 to 0:34, your side)?',
                }),
            ],
            meeting.items
        );
        expect(selected.questions[1]?.question).toBe('Who says "move the plan" (00:30 to 00:34, your side)?');
    });

    test("a timed word keeps its own occurrence when the rules budget is already full", async () => {
        const { meeting } = await fixture([term("i1", 10, { heard: "termo" })]);
        const clip = { fromSec: 13, toSec: 14 };
        const word = candidate("i1", 10, { group: "words", about: "term", heard: "termo", clip });
        const result = selectReviewQuestions([word], meeting.items, { budget: 0 });
        expect(result.questions[0]?.clip).toEqual(clip);
        expect(result.deferredCounts.budget).toBe(0);
    });

    test("one shared budget keeps a disputed owner, deduplicates a passage, and retains contradictory work", async () => {
        const easy = Array.from({ length: 298 }, (_, index) => speaker(`i${index + 1}`, 10, "Alice Example"));
        const { meeting } = await fixture([
            ...easy,
            speaker("i299", 10, "Bob Example"),
            speaker("i300", 100, "Bob Example"),
            speaker("i301", 100, "Carol Example", { status: "confirmed", rules: [MeetingRule.User] }),
            term("i302", 101, { proposed: "QueueRetry", scope: "line" }),
        ]);
        const original = structuredClone(meeting.items);
        const selected = selectReviewQuestions(
            [
                ...easy.map(({ id }) => candidate(id, 10)),
                candidate("i299", 10, { clip: { fromSec: 11, toSec: 14 } }),
                candidate("i300", 100, {
                    question: "Who committed to the rollback?",
                    decides: ["i300", "i301"],
                    evidence: { consequential: true },
                }),
                candidate("i302", 101, {
                    about: "term",
                    heard: "queue retry",
                    choices: ["QueueRetry"],
                    evidence: { impact: 3 },
                }),
            ],
            meeting.items,
            { budget: 2 }
        );

        expect(selected.questions.map((item) => item.decides)).toEqual([["i300"], easy.map(({ id }) => id)]);
        expect(selected.questions.every((item) => item.signature === undefined)).toBe(true);
        expect(selected.questions[1]?.clip).toEqual({ fromSec: 10, toSec: 14 });
        expect(selected.deferred).toHaveLength(2);
        expect(
            selected.deferred
                .filter((item) => item.reason === "budget")
                .flatMap((item) => item.targetIds)
                .sort()
        ).toEqual(["i299", "i302"]);
        expect(selected.deferredCounts.budget).toBe(2);
        const [mustAsk, repeat] = selected.questions;
        expect(repeat?.evidence?.review).toMatchObject({
            counterexample: { fromSec: 11, toSec: 14, targetIds: ["i299"] },
        });
        const [question] = (await fixture([{ ...repeat, id: "i401", suggestedAt: now }])).meeting.items;
        const listen = meetingsConfigSchema.parse({}).global.playback.listen;
        expect(
            questionClip({
                record: meeting,
                question: asQuestion(question),
                transcript,
                listen,
                pads: { beforeSec: 1, afterSec: 1 },
                playback: "counterexample",
            })
        ).toEqual({ fromSec: 11, toSec: 14, padSec: 0 });
        expect(selectReviewQuestions([mustAsk!], meeting.items, { budget: 0 }).questions).toHaveLength(1);
        expect(meeting.items).toEqual(original);
    });

    test("every blind term target plays its own occurrence, even late in a grouped question", async () => {
        const { meeting } = await fixture([
            term("i1", 10, { heard: "sorb", proposed: "Sorbet" }),
            term("i2", 40, { heard: "sorb", proposed: "Sorbet", evidence: { transcriptLine: 2 } }),
            question("i3", {
                about: "term",
                group: "words",
                heard: "sorb",
                fromSec: 10,
                toSec: 14,
                clip: { fromSec: 10, toSec: 14 },
                decides: ["i1", "i2"],
            }),
        ]);
        const entries = [
            { speaker: "A", startSec: 10, endSec: 16, text: "sorb by Friday" },
            { speaker: "A", startSec: 40, endSec: 42, text: "sorb" },
            {
                speaker: "B",
                startSec: 40,
                endSec: 68,
                text: "The rest of the team already knows how to handle the request for sorb",
            },
        ];
        const { packet } = prepareMeetingReview({ record: meeting, sourceRevision: "one", entries });
        expect(packet.targets).toHaveLength(2);
        const later = packet.targets[1]!;
        expect(later.fromSec).toBeGreaterThan(55);
        expect(later.toSec).toBeGreaterThan(later.fromSec);
        expect(later.toSec).toBeLessThanOrEqual(68);
        expect(later.representative).toEqual({ fromSec: later.fromSec, toSec: later.toSec });
        expect(later.context).toMatchObject({ fromSec: 38, toSec: 68 });
        expect(Bun.inspect(packet)).not.toContain("sorb");
        expect(Bun.inspect(packet)).not.toContain("Sorbet");
    });

    test("sealed review reveals preferences only after independent, complete, current observations", async () => {
        const { meeting } = await fixture([
            speaker("i1", 10, "Alice Example"),
            speaker("i2", 12, "Bob Example", { status: "confirmed", rules: [MeetingRule.User] }),
            term("i3", 20, { proposed: "QueueRetry", scope: "line" }),
            question("i4", { question: "The model chose Alice Example", decides: ["i1", "i2"], priority: 3 }),
            question("i5", {
                about: "term",
                heard: "queue retry",
                decides: ["i3"],
                fromSec: 18,
                toSec: 27,
                clip: { fromSec: 19, toSec: 24 },
            }),
        ]);
        const { packet, sealed } = prepareMeetingReview({ record: meeting, sourceRevision: "revision-one" });
        const original = structuredClone(meeting.items);
        expect(packet.targets.map(({ targetId, fromSec, toSec }) => [targetId, fromSec, toSec])).toEqual([
            ["i1", 10, 14],
            ["i3", 20, 24],
        ]);
        expect(Bun.inspect(packet)).not.toContain("Alice Example");
        expect(Bun.inspect(packet)).not.toContain("QueueRetry");
        const observations = [
            { targetId: "i3", answer: { kind: "unclear" } },
            { targetId: "i1", answer: { kind: "speaker", value: "Bob Example" }, explanation: "Different voice." },
        ] satisfies [BlindReviewObservation, BlindReviewObservation];
        const submission = { packetId: packet.packetId, sourceRevision: packet.sourceRevision, observations };
        expect(reconcileBlindReview(sealed, { ...submission, sourceRevision: "revision-two" })).toEqual({
            status: "stale",
        });
        expect(
            reconcileBlindReview(sealed, { ...submission, observations: [observations[0], observations[0]] })
        ).toMatchObject({
            status: "invalid",
        });
        expect(reconcileBlindReview(sealed, submission)).toEqual({
            status: "reconciled",
            dependentTargetIds: ["i1"],
            observations: [
                {
                    ...observations[1],
                    machinePreference: "Alice Example",
                    disposition: "conflict",
                    questionIds: ["i4"],
                },
                { ...observations[0], machinePreference: "QueueRetry", disposition: "unresolved", questionIds: ["i5"] },
            ],
        });
        expect(meeting.items).toEqual(original);
    });

    test("a word clip belongs to the first term; every other target keeps its own occurrence", async () => {
        const words = Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ");
        const entries: TranscriptEntry[] = [
            { speaker: "A", startSec: 10, text: `Ada ${words} termo done` },
            { speaker: "B", startSec: 30, text: "next" },
        ];
        const clip = { fromSec: 10, toSec: 14 };
        const { meeting } = await fixture([
            term("i1", 10),
            term("i2", 10, { heard: "termo" }),
            question("i3", { about: "term", heard: "Ada", decides: ["i1", "i2"], toSec: 14, clip }),
        ]);
        const { packet } = prepareMeetingReview({ record: meeting, sourceRevision: "r1", entries });
        const late = packet.targets.find((target) => target.targetId === "i2");
        expect(late?.fromSec).toBeGreaterThan(20);
        expect(packet.targets.find((target) => target.targetId === "i1")).toMatchObject(clip);

        const second = { ...meeting.items[1]!, atSec: 11 } as MeetingItem;
        const word = asQuestion(meeting.items[2]);
        expect(reviewTargetBounds(second, word)).toEqual({ fromSec: 11, toSec: 11 });
    });

    test("an answered first term takes its word clip with it", async () => {
        const { meeting } = await fixture([
            term("i1", 10, { status: "confirmed", rules: [MeetingRule.User] }),
            term("i2", 30, { heard: "termo", evidence: { endSec: 33 } }),
        ]);
        const word = candidate("i1", 10, {
            about: "term",
            heard: "Ada",
            question: 'What is "Ada" at 0:10?',
            decides: ["i1", "i2"],
            toSec: 34,
            clip: { fromSec: 10, toSec: 14 },
        });
        const { questions } = selectReviewQuestions([word], meeting.items);
        expect(questions[0]?.decides).toEqual(["i2"]);
        expect(questions[0]?.clip?.fromSec).toBe(30);
        expect(questions[0]?.fromSec).toBe(30);
    });

    test("a skipped opt-in question reopens for a different hypothesis and keeps a distinct key", async () => {
        const { meeting } = await fixture([speaker("i1", 10, "Alice Example")]);
        const target = meeting.items[0];
        if (target?.kind !== "speaker-range") {
            throw new Error("Expected a speaker range");
        }

        const selected = selectReviewQuestions([candidate(target.id, 10)], [target]);
        const { meeting: history } = await fixture([
            target,
            { ...selected.questions[0], id: "i2", status: "rejected", suggestedAt: now },
        ]);
        const prior = asQuestion(history.items[1]);
        expect(previouslyAskedReviewTargets(history.items)).toEqual(new Set([target.id]));
        expect(previouslyAskedReviewTargets([{ ...target, confidence: 0.41 }, prior])).toEqual(new Set([target.id]));

        const changed = { ...target, speaker: "Bob Example" };
        expect(previouslyAskedReviewTargets([changed, prior]).has(target.id)).toBe(false);
        expect(previouslyAskedReviewTargets([changed, { ...prior, status: "suggested" }]).has(target.id)).toBe(true);

        const { voiceReviewScope } = await import("./engine/review/RecurringReview");
        const { reviewTargetVersion } = await import("./engine/review/RecurringReview");
        const peer = { ...target, id: "i9", fromSec: 40, toSec: 40 };
        const review = {
            rank: 1,
            consequential: true,
            inputChoices: ["Alice Example"],
            voice: {
                scope: voiceReviewScope(history),
                group: "c".repeat(64),
                side: "call" as const,
                related: [{ targetId: peer.id, index: 4, fromSec: 40, toSec: 45, version: reviewTargetVersion(peer) }],
            },
        };
        const asked = { ...prior, status: "confirmed" as const, evidence: { ...prior.evidence, review } };
        const covered = (answer: string) =>
            previouslyAskedReviewTargets([target, peer, { ...asked, answer }], history).has(peer.id);
        expect(covered("Alice Example")).toBe(true);
        // An answer from the other channel names nobody for the peer, so it can be asked.
        expect(covered("Bob Example")).toBe(false);
        const next = selectReviewQuestions([candidate(target.id, 10)], [changed]).questions[0]!;
        expect(questionKey(next)).not.toBe(questionKey(prior));
    });
});

describe("listen session", () => {
    const range = (id: string, label: string, fromSec: number) => ({
        id,
        kind: "speaker-range",
        status: "suggested",
        label,
        fromSec,
        toSec: fromSec,
        rules: [],
        suggestedAt: now,
    });

    test("known answers cover every decided line across regenerated item ids in a clean duplicate", async () => {
        const fx = await fixture([range("i1", "A", 10), range("i2", "B", 12)]);
        const journal = new DecisionJournal({ store: fx.store, now: () => new Date(now), ledger: () => {} });
        await journal.apply({
            meeting: fx.meeting.id,
            actor: { kind: "window" },
            action: { kind: "confirm", items: ["i1", "i2"], speaker: "Bob Example" },
        });
        const copy = await duplicateMeeting({ store: fx.store, ref: fx.meeting.id, withoutItems: true });
        await fx.store.update(copy.id, { command: "test", change: "new questions" }, (record) => {
            record.items.push(
                ...([
                    range("i8", "B", 12),
                    range("i9", "A", 10),
                    question("i10", { group: "long-stretch", decides: ["i8", "i9"], priority: 3 }),
                    // First: once another question's answer names its line, it would be left out (namedSinceAsked).
                    question("i11", {
                        group: "spot-check",
                        decides: ["i8"],
                        priority: 4,
                        evidence: { originalSpeaker: "Alice Example" },
                    }),
                    question("i12", {
                        group: "spot-check",
                        fromSec: 20,
                        toSec: 20,
                        priority: 1,
                        evidence: { originalSpeaker: "Alice Example" },
                    }),
                ] as MeetingItem[])
            );
        });
        const adapter = new ScriptedAdapter([{ answer: "Alice Example" }]);
        const round = fx.session(adapter, { record: fx.store.read(copy.id)! });
        await round.run();
        expect(adapter.asked.map((one) => one.question.id)).toEqual(["i12"]);
        const replay = new DecisionJournal({ store: fx.store }).read(copy.id).find((entry) => entry.question === "i10");
        expect(replay).toMatchObject({
            actor: { kind: "listen" },
            reason: `known answer from ${fx.meeting.id} 2026-11-02`,
        });
        expect(fx.store.read(copy.id)?.items.find((item) => item.id === "i10")).toMatchObject({
            status: "confirmed",
            answer: "Bob Example",
        });
        expect(adapter.notes).toContainEqual(
            expect.objectContaining({ kind: "decided", label: "Q1", knownDate: "2026-11-02" })
        );
        expect(round.spotCheckResult()).toMatchObject({
            answered: 2,
            changed: 1,
            known: { answered: 1, changed: 1 },
            asked: { answered: 1, changed: 0 },
        });
    });

    test("ordinary speaker questions reuse active human assignments and --ask-known asks again", async () => {
        for (const askKnown of [false, true]) {
            const fx = await fixture([range("i1", "A", 10), question("i2", { decides: ["i1"] })]);
            await new DecisionJournal({ store: fx.store }).apply({
                meeting: fx.meeting.id,
                actor: { kind: "cli" },
                action: { kind: "assign", person: "Bob Example", stretches: [{ label: "A", fromSec: 10, toSec: 12 }] },
            });
            const adapter = new ScriptedAdapter([{ answer: "Alice Example" }]);
            await fx.session(adapter, { askKnown }).run();
            expect(adapter.asked).toHaveLength(askKnown ? 1 : 0);
            expect(fx.item("i2")).toMatchObject({ answer: askKnown ? "Alice Example" : "Bob Example" });
        }
    });

    test("a direct speaker answer follows the same words in the copy, but a different line or a conflicting local answer asks", async () => {
        const fx = await fixture([question("i1", { fromSec: 10, toSec: 10 })]);
        const journal = new DecisionJournal({
            store: fx.store,
            now: () => new Date(now),
            ledger: () => {},
            split: { transcript: async () => transcript },
        });
        await journal.apply({
            meeting: fx.meeting.id,
            actor: { kind: "listen" },
            action: { kind: "answer", question: "i1", answer: "Alice Example" },
        });
        for (const mode of ["same", "different", "conflict"]) {
            const copy = await duplicateMeeting({ store: fx.store, ref: fx.meeting.id, withoutItems: true });
            await fx.store.update(copy.id, { command: "test", change: "same time" }, (record) => {
                record.items.push(question("i7", { fromSec: 10, toSec: 10 }) as MeetingItem);
            });
            if (mode === "conflict") {
                await journal.apply({
                    meeting: copy.id,
                    actor: { kind: "window" },
                    action: {
                        kind: "assign",
                        person: "Bob Example",
                        stretches: [{ label: "A", fromSec: 10, toSec: 10 }],
                    },
                });
            }
            const adapter = new ScriptedAdapter(["stop"]);
            await fx
                .session(adapter, {
                    record: fx.store.read(copy.id)!,
                    transcript: async (record) =>
                        record.id === copy.id && mode === "different"
                            ? [{ ...transcript[0]!, text: "Different words." }]
                            : transcript,
                })
                .run();
            expect(adapter.asked).toHaveLength(mode === "same" ? 0 : 1);
            expect(fx.store.read(copy.id)?.items[0]?.status).toBe(mode === "same" ? "confirmed" : "suggested");
        }
    });

    test("partial, conflicting, reverted and agent-only line decisions still ask", async () => {
        for (const mode of ["partial", "conflicting", "reverted", "agent-only", "complete"]) {
            const fx = await fixture([
                range("i1", "A", 10),
                range("i2", "B", 12),
                // Asked after the names below, so only the known answers can settle it (namedSinceAsked).
                question("i3", { decides: ["i1", "i2"], suggestedAt: "2099-01-01T00:00:00.000Z" }),
            ]);
            const journal = new DecisionJournal({ store: fx.store, ledger: () => {} });
            await journal.apply({
                meeting: fx.meeting.id,
                actor: { kind: "listen" },
                action: { kind: "confirm", items: ["i1"], speaker: "Alice Example" },
            });
            if (mode !== "partial") {
                const second = await journal.apply({
                    meeting: fx.meeting.id,
                    actor:
                        mode === "agent-only" ? { kind: "agent", harness: "codex", session: null } : { kind: "window" },
                    action: {
                        kind: "confirm",
                        items: ["i2"],
                        speaker: mode === "conflicting" ? "Bob Example" : "Alice Example",
                    },
                });
                if (mode === "reverted") {
                    await journal.revert({
                        meeting: fx.meeting.id,
                        token: second.entry!.token,
                        actor: { kind: "window" },
                    });
                }
            }
            const adapter = new ScriptedAdapter(["stop"]);
            await fx.session(adapter).run();
            expect(adapter.asked.map((one) => one.question.id)).toEqual(mode === "complete" ? [] : ["i3"]);
        }
    });
    // The decision journal writes the ledger as each answer lands (an Esc writes the retraction), not at the round's
    // end: a ledger failure fails that answer's write, which stays saved, and the round ends as aborted once.
    test("a ledger failure at an answer aborts the round once and keeps the saved answer", async () => {
        const fx = await fixture([
            term("i1", 50, { proposed: "ADA" }),
            question("i2", { about: "term", heard: "Ada", fromSec: 50, toSec: 54, decides: ["i1"] }),
        ]);
        let calls = 0;
        const session = fx.session(new ScriptedAdapter([{ answer: "ADO" }]), {
            ledger: () => {
                calls += 1;
                throw new Error("ledger full");
            },
        });
        await expect(session.run()).rejects.toThrow("ledger full");
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "ADO" });
        expect(readAnswerEvents(fx.logPath).at(-1)).toMatchObject({ event: "round-end", reason: "aborted" });
        session.end("done");
        session.end("done");
        expect(calls).toBe(1);
        expect(fx.events()).toEqual(["round-start", "answered", "round-end"]);
    });

    test("a comment that leaves its question open moves the round on to the next question", async () => {
        const fx = await fixture([question("i1"), question("i2", { fromSec: 30, toSec: 40 })]);
        const adapter = new ScriptedAdapter([{ answer: "", comment: "Check the slides" }, { answer: "Bob Example" }]);
        const lines = [...transcript, { speaker: "B", startSec: 30, text: "třetí" }];
        expect(await fx.session(adapter, { transcript: async () => lines }).run()).toBe("done");
        const asked = adapter.asked.map((one) => one.question.id);
        expect(asked).toHaveLength(2);
        expect(new Set(asked).size).toBe(2);
        expect(fx.item(asked[0]!)).toMatchObject({ status: "suggested", comment: "Check the slides" });
        expect(fx.item(asked[1]!)).toMatchObject({ status: "confirmed", answer: "Bob Example" });
        expect(adapter.notes.at(-1)).toMatchObject({ kind: "ended", decided: 1, skipped: 0, open: 1 });
        expect(readAnswerEvents(fx.logPath).at(-1)).toMatchObject({ event: "round-end", asked: 2, open: 1 });
    });

    test("a refused answer is said, stays open and is not asked again in the round", async () => {
        const fx = await fixture([question("i1", { fromSec: 90, toSec: 95, priority: 2 }), question("i2")]);
        const adapter = new ScriptedAdapter([{ answer: "Alice Example" }, { answer: "Bob Example" }]);
        expect(await fx.session(adapter).run()).toBe("done");
        expect(adapter.asked.map((one) => one.question.id)).toEqual(["i1", "i2"]);
        expect(adapter.notes).toContainEqual(
            expect.objectContaining({
                kind: "refused",
                label: "Q1",
                reason: expect.stringContaining("no transcript line"),
            })
        );
        expect(fx.item("i1")).toMatchObject({ status: "suggested" });
        expect(fx.item("i2")).toMatchObject({ status: "confirmed", answer: "Bob Example" });
    });

    test("ledger failure does not replace the adapter error", async () => {
        const fx = await fixture([question("i1")]);
        const adapter = new ScriptedAdapter([]);
        adapter.ask = async () => {
            throw new Error("adapter failed");
        };
        const session = fx.session(adapter, {
            ledger: () => {
                throw new Error("ledger full");
            },
        });
        await expect(session.run()).rejects.toThrow("adapter failed");
        expect(fx.events()).toEqual(["round-start", "round-end"]);
    });

    test("an adapter failure records an aborted round and preserves the error", async () => {
        const { session, logPath } = await fixture([question("i1")]);
        const error = new Error("clip unavailable");
        const adapter = new ScriptedAdapter([
            async () => {
                throw error;
            },
        ]);
        await expect(session(adapter).run()).rejects.toBe(error);
        expect(readAnswerEvents(logPath).at(-1)).toMatchObject({ event: "round-end", reason: "aborted" });
        expect(adapter.notes.at(-1)).toMatchObject({ kind: "ended", reason: "aborted" });
    });

    test("listen asks speakers before words and orders new and legacy word priorities by occurrence count", async () => {
        const unknown = (heard: string, occurrences: number) => ({
            heard,
            rules: [MeetingRule.UnknownWord],
            evidence: { occurrences },
        });
        const fx = await fixture([
            term("i1", 10, unknown("nerpix", 2)),
            term("i2", 20, unknown("vemlet", 5)),
            term("i3", 30, unknown("pilvek", 8)),
            term("i4", 40, unknown("dralvik", 31)),
            question("i5", { ...unknown("zolvik", 9), about: "term", group: "words", priority: 9 }),
            question("i6", { priority: 1, fromSec: 50, toSec: 55 }),
        ]);
        await fx.store.update(fx.meeting.id, { command: "test", change: "suggest word questions" }, (record) => {
            const suggested = wordQuestions(record.items, { transcript, points: [], listenBelow: 0.6 }, 2);
            for (const word of suggested) {
                record.items.push({ ...word, id: nextId("i", record.items), suggestedAt: now });
            }
        });

        const adapter = new ScriptedAdapter(["skip", "skip", "skip", "skip", "skip", "skip"]);
        expect(await fx.session(adapter).run()).toBe("done");
        const asked = adapter.asked.map(({ question }) => [
            question.heard ?? question.about,
            question.priority,
            question.evidence?.occurrences,
        ]);
        expect(asked).toEqual([
            ["speaker", 1, undefined],
            ["dralvik", 3, 31],
            ["zolvik", 9, 9],
            ["pilvek", 3, 8],
            ["vemlet", 2, 5],
            ["nerpix", 1, 2],
        ]);
    });

    test("an answer to a word question fills the forms that start with the same heard word", async () => {
        const word = (heard: string, occurrences: number) => ({
            about: "term",
            group: "words",
            heard,
            choices: [],
            priority: occurrences,
            evidence: { occurrences },
        });
        const fx = await fixture([
            term("i1", 50, { heard: "zorb", evidence: { occurrences: 5 } }),
            term("i2", 70, { heard: "zorb-fe", evidence: { occurrences: 3 } }),
            question("i3", { ...word("zorb", 5), fromSec: 50, toSec: 54, decides: ["i1"] }),
            question("i4", { ...word("zorb-fe", 3), fromSec: 70, toSec: 74, decides: ["i2"] }),
        ]);

        expect(await fx.session(new ScriptedAdapter([{ answer: "sorb" }])).run()).toBe("stopped");
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "sorb" });
        expect(fx.item("i4")).toMatchObject({
            status: "suggested",
            choices: ["sorb-fe"],
            evidence: { derivedFrom: "i3" },
        });

        const token = fx.item("i3")?.decision?.token;
        await new DecisionJournal({ store: fx.store }).revert({
            meeting: fx.meeting.id,
            token: token!,
            actor: { kind: "listen" },
        });
        expect(fx.item("i4")).toMatchObject({ status: "suggested", choices: [] });
        expect(fx.item("i4")?.evidence).not.toHaveProperty("derivedFrom");
    });

    test("a term's lines are the lines its anchors name, and nothing when one anchor no longer resolves", async () => {
        const lines = new TranscriptLines([
            { speaker: "A", startSec: 10, text: "zorb one" },
            { speaker: "B", startSec: 20, text: "zorb two" },
            { speaker: "A", startSec: 30, text: "zorb three" },
        ]);
        const fx = await fixture([
            term("i1", 10, { heard: "zorb", proposed: "sorb", reach: { lines: [{ atSec: 10 }, { atSec: 30 }] } }),
            term("i2", 10, { heard: "zorb", proposed: "sorb", reach: { lines: [{ atSec: 10 }, { atSec: 40 }] } }),
            term("i3", 10, { heard: "zorb", proposed: "sorb" }),
        ]);
        const indexes = (id: string) => itemLines(fx.item(id)!, lines).map((line) => line.index);

        expect(indexes("i1")).toEqual([0, 2]);
        expect(indexes("i2")).toEqual([]);
        expect(indexes("i3")).toEqual([0, 1, 2]);
    });

    test("a derived spelling keeps the rest of the heard word when lowercasing changes the stem's length", async () => {
        const word = (heard: string) => ({ about: "term", group: "words", heard, choices: [] });
        const fx = await fixture([question("i1", word("İz")), question("i2", word("İz-fe"))]);
        const record = fx.read();
        const answered = record.items.find(
            (item): item is QuestionItem => item.id === "i1" && item.kind === "question"
        );

        siblingChoices(record, answered!, "Sorb");
        expect(record.items.find((item) => item.id === "i2")).toMatchObject({ choices: ["Sorb-fe"] });
    });

    test("word questions ask once per heard form, and a form a question asks already is not asked again", async () => {
        const unknown = (heard: string, occurrences: number) => ({
            heard,
            rules: [MeetingRule.UnknownWord],
            evidence: { occurrences },
        });
        const items = [
            term("i1", 10, unknown("Zorb", 3)),
            term("i2", 20, unknown("zorb", 4)),
            term("i3", 30, unknown("vemlet", 2)),
            term("i4", 40, unknown("vemlet", 2)),
            question("i5", { about: "term", group: "words", heard: "vemlet", decides: ["i3"] }),
        ];
        const fx = await fixture(items);
        const suggested = wordQuestions(fx.read().items, { transcript, points: [], listenBelow: 0.6 }, 2);

        expect(
            suggested.map(({ heard, decides, evidence }) => ({ heard, decides, occurrences: evidence?.occurrences }))
        ).toEqual([{ heard: "Zorb", decides: ["i1", "i2"], occurrences: 4 }]);
    });

    test("a one-word name is asked back once in the round, and going back takes both answers off", async () => {
        const { session, item } = await fixture([question("i1"), question("i2", { fromSec: 30, toSec: 40 })]);
        const both = new ScriptedAdapter([
            { answer: "Zita" },
            async () => {
                expect(item("i1")).toMatchObject({ status: "confirmed", answer: "Zita" });
                return "back";
            },
            async () => {
                expect(item("i1")).toMatchObject({ status: "suggested" });
                expect(item("i1")).not.toHaveProperty("comment");
                return { answer: "Alice Example" };
            },
        ]);
        await session(both).run();
        expect(both.checks.map((check) => check.kind)).toEqual(["new-person"]);
        expect(both.notes.find((note) => note.kind === "decided")).toMatchObject({ outcome: { answer: "Zita" } });
        expect(item("i1")).toMatchObject({ status: "confirmed", answer: "Alice Example" });
    });

    test("a check that fails after the answer was saved still counts that answer", async () => {
        const { session } = await fixture([question("i1")]);
        const adapter = new ScriptedAdapter([{ answer: "Zita" }]);
        adapter.settle = () => Promise.reject(new Error("the check window closed"));
        const round = session(adapter);
        await expect(round.run()).rejects.toThrow("the check window closed");
        expect(round.applied().map((entry) => entry.question)).toEqual(["i1"]);
    });

    test("a round keeps its Ctrl-C listener while it runs, so a forwarded copy does not kill the cleanup", async () => {
        const exit = spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit);
        const before = process.listenerCount("SIGINT");
        let during = 0;
        try {
            await runRound({
                end: () => {},
                run: async () => {
                    process.emit("SIGINT");
                    during = process.listenerCount("SIGINT");
                    return "done";
                },
            } as unknown as ListenSession);
            expect(exit).toHaveBeenCalledWith(130);
            expect(during).toBe(before + 1);
        } finally {
            exit.mockRestore();
        }
    });

    test("an answer decides its items, and a word answer settles the other question on the same heard words", async () => {
        const { session, item, ledger, logPath } = await fixture([
            term("i1", 50, { proposed: "ADA" }),
            term("i2", 70, { proposed: "ADA" }),
            question("i3", { about: "term", heard: "Ada", fromSec: 50, toSec: 54, decides: ["i1"] }),
            question("i4", { about: "term", heard: "ada", fromSec: 70, toSec: 74, decides: ["i2"] }),
        ]);
        const adapter = new ScriptedAdapter([{ answer: "ADO" }]);

        expect(await session(adapter).run()).toBe("done");
        expect(adapter.asked.map((asked) => asked.label)).toEqual(["Q1"]);
        expect(item("i4")).toMatchObject({
            status: "confirmed",
            answer: "ADO",
            comment: "settled by the answer to i3",
        });
        expect(item("i2")).toMatchObject({ status: "confirmed", proposed: "ADO" });
        expect(ledger.map((entry) => [entry.item, entry.fixed])).toEqual([
            ["i1", "ADO"],
            ["i2", "ADO"],
        ]);
        expect(readAnswerEvents(logPath)).toEqual([
            expect.objectContaining({ event: "round-start", open: 2 }),
            expect.objectContaining({
                event: "answered",
                item: "i3",
                answer: "ADO",
                settled: ["i4"],
                decided: [
                    { item: "i1", status: "confirmed" },
                    { item: "i2", status: "confirmed" },
                    { item: "i4", status: "confirmed" },
                ],
            }),
            expect.objectContaining({ event: "round-end", reason: "done", asked: 1, open: 0 }),
        ]);
        expect(adapter.notes[0]).toEqual({
            kind: "decided",
            label: "Q1",
            outcome: { answer: "ADO" },
            settled: ["Q2"],
        });
    });

    test("line-scoped look-alikes keep their separate corrections and questions", async () => {
        const fx = await fixture([
            term("i1", 50, { proposed: "ADA", scope: "line" }),
            term("i2", 70, { proposed: "ADP", scope: "line" }),
            question("i3", { about: "term", heard: "Ada", fromSec: 50, toSec: 54, decides: ["i1"] }),
            question("i4", { about: "term", heard: "Ada", fromSec: 70, toSec: 74, decides: ["i2"] }),
        ]);
        const adapter = new ScriptedAdapter([
            { answer: "ADO" },
            async () => {
                expect(fx.item("i2")).toMatchObject({ status: "suggested", proposed: "ADP" });
                return { answer: "ADP" };
            },
        ]);
        expect(await fx.session(adapter).run()).toBe("done");
        expect(adapter.asked.map((asked) => asked.label)).toEqual(["Q1", "Q2"]);
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "ADO" });
        expect(fx.item("i2")).toMatchObject({ status: "confirmed", proposed: "ADP" });
    });

    test("Esc undoes only what the answer changed: an items add made during the round stays", async () => {
        const fx = await fixture([
            {
                id: "i1",
                kind: "speaker-range",
                status: "suggested",
                label: "S5",
                fromSec: 10,
                toSec: 12,
                rules: [],
                suggestedAt: now,
                speaker: "Bob Example",
            },
            question("i2", { decides: ["i1"], priority: 2 }),
            question("i3", { fromSec: 40, toSec: 50, priority: 1 }),
        ]);
        const addDuringRound = async (): Promise<ListenOutcome> => {
            await fx.store.update(fx.meeting.id, { command: "items add", change: "1 findings" }, (current) => {
                current.items.push(term("i4", 90, { proposed: "ADO" }) as MeetingItem);
            });
            return "back";
        };
        const adapter = new ScriptedAdapter([{ answer: "Alice Example" }, addDuringRound, "stop"]);

        expect(await fx.session(adapter).run()).toBe("stopped");
        expect(adapter.asked.map((asked) => asked.question.id)).toEqual(["i2", "i3", "i2"]);
        expect(fx.item("i4")).toMatchObject({ kind: "term", status: "suggested" });
        expect(fx.item("i1")).toMatchObject({ status: "suggested", speaker: "Bob Example" });
        expect(fx.item("i1")?.decidedAt).toBeUndefined();
        expect(fx.item("i2")).toMatchObject({ status: "suggested" });
        expect(fx.item("i2")).not.toHaveProperty("answer");
        expect(fx.events()).toEqual(["round-start", "answered", "reopened", "round-end"]);
        expect(fx.ledger).toEqual([]);
    });

    test("spot check reports only this round's confirmed answers after undo and skip", async () => {
        const sampled = (id: string, priority: number) =>
            question(id, {
                group: "spot-check",
                priority,
                evidence: { originalSpeaker: "Alice Example" },
            });
        const fx = await fixture([sampled("i1", 4), sampled("i2", 3), sampled("i3", 2), sampled("i4", 1)]);
        const session = fx.session(
            new ScriptedAdapter([
                { answer: "Alice Example" },
                { answer: "Alice Example" },
                "back",
                { answer: "Bob Example" },
                "skip",
                "stop",
            ]),
            { askKnown: true }
        );
        await session.run();
        expect(session.spotCheckResult()).toEqual({
            answered: 2,
            changed: 1,
            questionIds: ["i1", "i2"],
            asked: { answered: 2, changed: 1 },
            known: { answered: 0, changed: 0 },
        });
    });

    test("a refused Undo still counts the answer against the round budget", async () => {
        const fx = await fixture([
            term("i1", 50, { proposed: "ADA" }),
            question("i2", { about: "term", heard: "Ada", fromSec: 50, toSec: 54, decides: ["i1"], priority: 3 }),
            question("i3", { fromSec: 60, toSec: 70, priority: 2 }),
            question("i4", { fromSec: 80, toSec: 90, priority: 1 }),
        ]);
        const conflict = async (): Promise<ListenOutcome> => {
            await decideItems({
                store: fx.store,
                record: fx.read(),
                status: "rejected",
                ids: ["i1"],
                actor: { kind: "cli" },
            });
            return "back";
        };
        const adapter = new ScriptedAdapter([{ answer: "ADO" }, conflict, { answer: "Alice Example" }, "stop"]);
        const lines = [...transcript, { speaker: "A", startSec: 60, text: "třetí" }];
        expect(await fx.session(adapter, { budget: 2, transcript: async () => lines }).run()).toBe("budget");
        expect(adapter.asked.map((asked) => asked.question.id)).toEqual(["i2", "i3", "i3"]);
        expect(adapter.asked.at(-1)?.position).toBe(2);
        expect(fx.item("i4")?.status).toBe("suggested");
    });

    test("a refused split Undo keeps the remaining part's numbering", async () => {
        const fx = await fixture([question("i1")]);
        const conflict = async (): Promise<ListenOutcome> => {
            await new DecisionJournal({ store: fx.store, split: { transcript: async () => transcript } }).apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i2", answer: "Alice Example" },
                actor: { kind: "cli" },
            });
            return "back";
        };
        const adapter = new ScriptedAdapter(["split", conflict, "stop"]);
        expect(await fx.session(adapter).run()).toBe("stopped");
        expect(adapter.asked.map((asked) => asked.question.id)).toEqual(["i1", "i2", "i3"]);
        expect(adapter.asked.at(-1)?.part).toEqual({ n: 2, of: 2 });
        expect(fx.item("i2")).toMatchObject({ status: "confirmed", answer: "Alice Example" });
    });

    test("Esc after another process decided the answered item again keeps that decision and says so", async () => {
        const fx = await fixture([
            term("i1", 50, { proposed: "ADA" }),
            question("i2", { about: "term", heard: "Ada", fromSec: 50, toSec: 54, decides: ["i1"], priority: 2 }),
            question("i3", { fromSec: 60, toSec: 70, priority: 1 }),
        ]);
        const rejectElsewhere = async (): Promise<ListenOutcome> => {
            await decideItems({
                store: fx.store,
                record: fx.read(),
                status: "rejected",
                ids: ["i1"],
                actor: { kind: "cli" },
            });
            return "back";
        };
        const adapter = new ScriptedAdapter([{ answer: "ADO" }, rejectElsewhere, "stop"]);

        expect(await fx.session(adapter).run()).toBe("stopped");
        expect(adapter.asked.map((asked) => asked.question.id)).toEqual(["i2", "i3", "i3"]);
        expect(fx.item("i1")).toMatchObject({ status: "rejected" });
        expect(fx.item("i2")).toMatchObject({ status: "confirmed", answer: "ADO" });
        expect(adapter.notes).toContainEqual(expect.objectContaining({ kind: "not-undone", label: "Q1" }));
        expect(fx.events()).toEqual(["round-start", "answered", "round-end"]);
    });

    test("Esc on the first question asks to leave; staying asks it again", async () => {
        const fx = await fixture([question("i1")]);
        const adapter = new ScriptedAdapter(["back", "skip"], false);

        expect(await fx.session(adapter).run()).toBe("done");
        expect(adapter.asked.map((asked) => asked.question.id)).toEqual(["i1", "i1"]);
        expect(adapter.notes.at(-1)).toMatchObject({ kind: "ended", decided: 0, skipped: 1, open: 0 });
        expect(fx.item("i1")).toMatchObject({ status: "rejected" });
    });

    test("--item with Several voices asks the parts and nothing else, each as unit 1 of 1", async () => {
        const fx = await fixture([question("i1"), question("i2", { fromSec: 40, toSec: 50, priority: 5 })]);
        const adapter = new ScriptedAdapter(["split", { answer: "Alice Example" }, { answer: "Bob Example" }]);

        expect(await fx.session(adapter, { only: "i1" }).run()).toBe("done");
        expect(adapter.asked.map((asked) => [asked.label, asked.position, asked.total, asked.part])).toEqual([
            ["Q1", 1, 1, undefined],
            ["Q3", 1, 1, { n: 1, of: 2 }],
            ["Q4", 1, 1, { n: 2, of: 2 }],
        ]);
        expect(fx.item("i2")).toMatchObject({ status: "suggested" });
        expect(fx.events()).toEqual(["round-start", "split", "answered", "answered", "round-end"]);
    });

    test("a split uses no budget: its parts share their parent's unit, and the next question waits for the next round", async () => {
        const fx = await fixture([
            question("i1", { priority: 5 }),
            question("i2", { fromSec: 40, toSec: 50, priority: 1 }),
        ]);
        const adapter = new ScriptedAdapter(["split", { answer: "Alice Example" }, { answer: "Bob Example" }]);

        expect(await fx.session(adapter, { budget: 1 }).run()).toBe("budget");
        expect(adapter.asked.map((asked) => asked.question.id)).toEqual(["i1", "i3", "i4"]);
        expect(adapter.asked.every((asked) => asked.position === 1 && asked.total === 1)).toBe(true);
        expect(readAnswerEvents(fx.logPath).at(-1)).toMatchObject({ event: "round-end", reason: "budget", asked: 2 });
    });

    test("Esc after a split's part undoes the part, then the split", async () => {
        const fx = await fixture([question("i1")]);
        const adapter = new ScriptedAdapter(["split", { answer: "Alice Example" }, "back", "back", "stop"]);

        await fx.session(adapter).run();
        expect(adapter.asked.map((asked) => asked.question.id)).toEqual(["i1", "i2", "i3", "i2", "i1"]);
        expect(fx.read().items.map((entry) => [entry.id, entry.status])).toEqual([["i1", "suggested"]]);
    });

    test("a join confirmed through a question writes its ledger line", async () => {
        const fx = await fixture([
            {
                id: "i1",
                kind: "join",
                status: "suggested",
                atSec: 30,
                joined: "databáze",
                rules: [],
                suggestedAt: now,
                evidence: { left: "data", right: "báze" },
            },
            question("i2", { decides: ["i1"] }),
        ]);

        await fx.session(new ScriptedAdapter([{ answer: "Alice Example" }])).run();
        expect(fx.ledger).toEqual([
            expect.objectContaining({ kind: "join", heard: "data báze", fixed: "databáze", item: "i1" }),
        ]);
    });

    test("the --answer adapter answers its one question, with no audio, in a round of its own", async () => {
        const fx = await fixture([question("i1"), question("i2")]);
        const printed: string[] = [];
        const adapter = new GivenAnswerAdapter({ answer: "Bob Example", comment: "clear" }, (line) =>
            printed.push(line)
        );

        expect(await fx.session(adapter, { only: "i2", budget: 1, join: true }).run()).toBe("done");
        expect(fx.item("i2")).toMatchObject({ status: "confirmed", answer: "Bob Example", comment: "clear" });
        expect(fx.item("i1")).toMatchObject({ status: "suggested" });
        expect(printed).toEqual(["✓ Q2 → Bob Example\n"]);
        expect(fx.events()).toEqual(["round-start", "answered", "round-end"]);
    });
});

describe("question warnings at items add", () => {
    test("a twin of an open question, a question deciding nothing, and a missing priority", async () => {
        const fx = await fixture([
            question("i1", { question: "Who speaks here?", decides: ["i1"], priority: 1 }),
            question("i2", { question: "who speaks here? " }),
        ]);
        const record = fx.read();

        expect(questionWarnings(record, [record.items[1]!])).toEqual([
            expect.stringContaining("Q2 asks the same as Q1"),
            expect.stringContaining("Q2 decides no item"),
            expect.stringContaining("Q2 has no priority"),
        ]);
    });
});

function asQuestion(item: MeetingItem | undefined): QuestionItem {
    if (item?.kind !== "question") {
        throw new Error("not a question");
    }

    return item;
}

describe("a word question finds its own occurrence of the heard words", () => {
    const words: TranscriptEntry[] = [
        { speaker: "A", startSec: 50, text: "Dej to do Ada a pak taky do Ada, ne do zadání." },
        { speaker: "B", startSec: 60, text: "Jo." },
    ];

    test("two questions on one word in one line get their own spot and context; Ada is never inside zadání", async () => {
        const fx = await fixture([
            question("i1", { about: "term", heard: "Ada", fromSec: 50, toSec: 54 }),
            question("i2", { about: "term", heard: "Ada", fromSec: 50, toSec: 54 }),
        ]);
        const record = fx.read();
        const [first, second] = [
            questionView(record, asQuestion(record.items[0]), words, 240),
            questionView(record, asQuestion(record.items[1]), words, 240),
        ];

        expect(first.context?.lead).toBe("Dej to do ");
        expect(second.context?.lead).toBe("Dej to do Ada a pak taky do ");
        expect(second.context?.rest).toBe(", ne do zadání.");
    });

    test("the clip covers the late occurrence's spot, not the first 4 s of the line", async () => {
        const fx = await fixture([question("i1", { about: "term", heard: "zadání", fromSec: 50, toSec: 54 })]);
        const asked = asQuestion(fx.read().items[0]);
        const spot = askedSpotSec(asked, words);
        const clip = heardClip(asked, words)!;

        expect(spot).toBeGreaterThan(57);
        expect(clip.fromSec).toBeLessThan(spot);
        expect(clip.toSec).toBeGreaterThan(spot);
    });

    test("a question finding keeps its priority, on the scale suggest scores its own questions", () => {
        const parsed = findingsFileSchema.parse([
            { kind: "question", from: 10, to: 20, question: "Who?", priority: 6 },
        ]);
        expect(findingItems(parsed, [], now)[0]).toMatchObject({ kind: "question", priority: 6 });
    });
});

describe("the engine guesses during a round (ADR 0119)", () => {
    const guess = (id: string, atSec: number, speaker: string, extra: Record<string, unknown> = {}) => ({
        id,
        kind: "speaker-range",
        status: "suggested",
        label: atSec < 10 ? "Speaker 1" : "Speaker 2",
        speaker,
        fromSec: atSec,
        toSec: atSec,
        confidence: 0.4,
        rules: [MeetingRule.LeavePhrase],
        suggestedAt: now,
        ...extra,
    });

    /** The person is asked about a line, the engine ends a run, and then the person answers. */
    async function round(questionsInUse?: () => boolean) {
        const { ordinary, makeCall } = await import("./testing/scenarios");
        const { runSuggest } = await import("./suggest-run");
        const { store, record, meeting } = await makeCall({ scenario: ordinary });
        const asked = question("i2", {
            fromSec: 10,
            toSec: 20,
            decides: ["i1", "i4"],
            question: "Is Dana Oak speaking here?",
        });
        const decided = guess("i3", 0, "Cyril Example", {
            status: "confirmed",
            decidedAt: now,
            decision: { token: "kept", previous: { status: "suggested" }, actor: { kind: "listen" } },
        });
        // An earlier run gave one of the asked lines another guess, so the next run asks this question no more.
        const replaced = guess("i4", 10, "Robin Vale", { status: "rejected", evidence: { retired: "seat changed" } });
        await store.update(record.id, { command: "test", change: "an open question" }, (current) => {
            current.items = [guess("i1", 10, "Dana Oak"), asked, decided, replaced] as MeetingItem[];
        });
        const items = () => store.read(record.id)!.items;
        const before = items();
        let after: MeetingItem[] = [];
        let held: number | undefined;
        const adapter = new ScriptedAdapter([
            async () => {
                const run = await runSuggest({
                    store,
                    record: store.read(record.id)!,
                    rules: ["speakers", "evidence"],
                    ...(questionsInUse ? { questionsInUse } : {}),
                });
                held = run.held;
                after = items();
                return { answer: "Alice Example" };
            },
        ]);
        await new ListenSession({
            store,
            meeting: store.read(record.id)!,
            logPath: join(store.folder(record.id), ANSWER_LOG_FILE),
            adapter,
            budget: 10,
            minPriority: 0,
            longestClipSec: 30,
            split: { transcript: async () => meeting.transcript },
            ledger: () => {},
        }).run();
        const byId = (rows: MeetingItem[], id: string) => rows.find((item) => item.id === id);
        return { before, after, held, now: items(), byId, notes: adapter.notes, meeting };
    }

    test("without the hold a run withdraws the asked question, and the answer is lost", async () => {
        const { after, now: end, byId, notes } = await round();
        expect(byId(after, "i2")).toMatchObject({ status: "rejected", evidence: { retired: "speaker-eligibility" } });
        expect(byId(end, "i2")).toMatchObject({ status: "rejected" });
        expect(notes.map((note) => note.kind)).toEqual(["ended"]);
    });

    test("a held question keeps its text, its lines and its answer, and a decided line never changes", async () => {
        const { before, after, now: end, byId, notes, held } = await round(() => true);
        expect(held).toBe(1);
        expect(byId(after, "i2")).toEqual(byId(before, "i2"));
        expect(byId(after, "i1")).toMatchObject({ status: "suggested", fromSec: 10, toSec: 10 });
        expect(byId(after, "i3")).toEqual(byId(before, "i3"));
        expect(after.filter((item) => item.kind === "question" && item.fromSec === 10)).toHaveLength(1);
        expect(notes.map((note) => note.kind)).toEqual(["decided", "ended"]);
        expect(byId(end, "i1")).toMatchObject({ status: "confirmed", speaker: "Alice Example" });
        expect(byId(end, "i3")).toEqual(byId(before, "i3"));
    });
});

test("failed undo preserves the confirmed decision's ledger entry", async () => {
    const fx = await fixture([
        term("i1", 10, { proposed: "ADA" }),
        question("i2", { about: "term", heard: "Ada", decides: ["i1"], priority: 2 }),
        question("i3", { fromSec: 50, priority: 1 }),
    ]);
    const adapter = new ScriptedAdapter([
        { answer: "ADA" },
        async () => {
            fx.store.update = async () => {
                throw new Error("undo write failed");
            };
            return "back";
        },
    ]);
    await expect(fx.session(adapter).run()).rejects.toThrow("undo write failed");
    expect(fx.item("i1")?.status).toBe("confirmed");
    expect(fx.ledger).toContainEqual(expect.objectContaining({ item: "i1", fixed: "ADA" }));
});

test("a stale terminal decision preserves an answer submitted while it waited", async () => {
    for (const stale of ["skip", "split", { answer: "Alice Example" }] as const) {
        const f = await fixture([question("i1")]);
        const adapter = new ScriptedAdapter([
            async () => {
                await f.store.update(f.meeting.id, { command: "test", change: "concurrent answer" }, (current) => {
                    const item = current.items[0];
                    if (item.kind === "question") {
                        item.status = "confirmed";
                        item.answer = "Bob Example";
                    }
                });
                return stale;
            },
        ]);
        await f.session(adapter).run();
        expect(f.item("i1")).toMatchObject({ status: "confirmed", answer: "Bob Example" });
        expect(f.events()).not.toContain("answered");
        expect(f.events()).not.toContain("skipped");
        expect(f.events()).not.toContain("split");
        expect(f.read().items).toHaveLength(1);
    }
});

describe("listen --clip-out (MC22)", () => {
    const words: TranscriptEntry[] = [
        { speaker: "A", startSec: 50, text: "Dej to do Ada a pak taky do Ada, ne do zadání." },
        { speaker: "B", startSec: 60, text: "Jo." },
    ];

    test("each open question's clip is cut to <dir>/<Q>.wav as the terminal plays it, and the record stays as it was", async () => {
        const fx = await fixture([
            question("i1", { about: "term", heard: "zadání", fromSec: 50, toSec: 54 }),
            question("i2", { fromSec: 60, toSec: 61 }),
        ]);
        const record = fx.read();
        const listen = meetingsConfigSchema.parse({}).global.playback.listen;
        const cuts: Array<Parameters<typeof cutClip>[0]> = [];
        const written = await writeQuestionClips({
            record,
            questions: openQuestions(record),
            transcript: words,
            listen,
            pads: { beforeSec: 5, afterSec: 5 },
            audioAt: async () => ({ path: "/clips/call.ogg", offsetMs: 0 }),
            dir: "/clips/out",
            cut: async (options) => {
                cuts.push(options);
            },
        });

        expect(written.map((clip) => [clip.question, clip.clip])).toEqual([
            ["Q1", "/clips/out/Q1.wav"],
            ["Q2", "/clips/out/Q2.wav"],
        ]);
        expect(cuts).toEqual(
            written.map(({ question: _q, id: _id, clip, ...plan }) => ({
                audioPath: "/clips/call.ogg",
                outPath: clip,
                ...plan,
                toneSound: sineToneSound(listen.tone.sound),
            }))
        );
        const spot = askedSpotSec(asQuestion(record.items[0]), words);
        expect(written[0]).toMatchObject({ padSec: 5, toneAtSec: spot - listen.tone.leadSec });
        expect(written[0]!.fromSec).toBeLessThan(spot);
        expect(written[1]).toMatchObject({ fromSec: 60, toSec: 65, padSec: listen.tone.leadSec + SPEAKER_PAD_SEC });
        expect(fx.read()).toEqual(record);
    });
});

describe("the typed answer's names (answerVocabulary, R10)", () => {
    test("the record's people keep their places, the directory adds the other people it knows, then the dictionary", async () => {
        const store = new MeetingStore(new Storage(`meetings-vocabulary-${process.pid}`));
        const here = await store.create(
            {
                title: "Harbor sync",
                start: "2026-11-02T14:00:00.000Z",
                createdBy: "new",
                participants: [{ name: "Dana Example", self: true, from: [] }],
                calendar: { from: "apple-calendar", attendees: ["Alex Example"] },
            },
            { command: "test", change: "fixture" }
        );
        await store.create(
            {
                title: "Crane review",
                start: "2026-11-01T14:00:00.000Z",
                createdBy: "new",
                participants: [
                    { name: "Blake Example", from: [] },
                    { name: "Dana Exámple", from: [] },
                ],
            },
            { command: "test", change: "fixture" }
        );
        const config = meetingsConfigSchema.parse({});
        const known = await meetingPeopleNames({ store, config, meeting: here.id });

        expect(answerVocabulary(here, ["ADA"], known)).toEqual([
            "Dana Example",
            "Alex Example",
            "Blake Example",
            "ADA",
        ]);
        expect(answerVocabulary(here, ["ADA"])).toEqual(["Dana Example", "Alex Example", "ADA"]);
    });
});

test("ad-hoc questions persist, selected rounds answer and undo through the normal journal", async () => {
    const fx = await fixture([term("i1", 10), question("i2")]);
    const journal = new DecisionJournal({ store: fx.store, ledger: () => {} });
    const findings = listenQuestionFindings([
        { from: "0:10", to: "0:20", kind: "question", question: "Who offers the export?", choices: ["Alice", "Bob"] },
        { from: 20, to: 25, kind: "question", question: "Who agrees?", choices: ["Alice", "Bob"] },
    ]);
    const added = await journal.apply({
        meeting: fx.meeting.id,
        action: { kind: "add", findings },
        actor: { kind: "listen" },
    });
    expect(added.entry).toBeDefined();
    const stored = roundQuestionIds(fx.read(), findings);
    expect(stored).toEqual(added.entry!.changes.flatMap((change) => (change.before ? [] : [change.id])));
    expect(stored).not.toContain("i2");
    const again = await journal.apply({
        meeting: fx.meeting.id,
        action: { kind: "add", findings },
        actor: { kind: "listen" },
    });
    expect(again.entry).toBeUndefined();
    expect(roundQuestionIds(fx.read(), findings)).toEqual(stored);
    const selected = selectedQuestionIds(fx.read(), ["Q2", "Q3"]);
    expect(() => selectedQuestionIds(fx.read(), ["Q999"])).toThrow("not an open question");
    const adapter = new ScriptedAdapter([{ answer: "Alice" }, "back", { answer: "Bob" }, { answer: "Alice" }]);
    await fx.session(adapter, { selected }).run();
    expect(adapter.asked.map((asked) => asked.question.id)).toEqual([
        selected[0],
        selected[1],
        selected[0],
        selected[1],
    ]);
    const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
    expect(reopened.items.find((item) => item.id === "i1")?.status).toBe("suggested");
    expect(reopened.items.find((item) => item.id === "i2")?.status).toBe("suggested");
    // w_3cqkmbbf: each answer names the lines of its stretch, and Undo took the first answer's lines away.
    expect(reopened.items.find((item) => item.id === selected[0])).toMatchObject({ answer: "Bob" });
    expect(
        reopened.items.flatMap((item) => (item.kind === "speaker-range" ? [[item.fromSec, item.speaker]] : []))
    ).toEqual([
        [10, "Bob"],
        [12, "Bob"],
        [20, "Alice"],
    ]);
    expect(fx.events()).toContain("answered");
    expect(fx.events()).toContain("reopened");
    expect(() =>
        listenQuestionFindings([{ kind: "term", at: 0, heard: "Ada", confidence: 0.8, reason: "probe" }])
    ).toThrow("question findings");
});
