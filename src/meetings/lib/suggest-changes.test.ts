import { describe, expect, test } from "bun:test";
import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingStore, meetingItemSchema, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { Storage } from "@genesiscz/utils/storage/storage";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { MutedCallLines } from "./call-mutes";
import { selectReviewQuestions } from "./engine/review/material-questions";
import { addQualityQuestions } from "./listen-quality";
import { groupSpeakerQuestions, type QuestionItem, questionFor, refreshSpeakerQuestions } from "./questions";
import { LineSpeakers } from "./speaker-evidence";
import { applySuggestionChanges, planSuggestions, type SuggestInputs } from "./suggest";
import { compareObservations, exercise, expectedChange, legacyDriver } from "./testing/behavior-driver";
import { ordinary } from "./testing/scenarios";

test("a retired speaker range retires its question when no line choices can be rebuilt", () => {
    const meeting: SourceMeeting = {
        sourceMeetingId: "fixture",
        title: "Practice",
        start: "2026-11-01T09:00:00Z",
        participants: [],
        speakers: [],
        folders: [],
        transcript: [],
    };
    const record = meetingRecordSchema.parse({
        id: "fixture",
        title: meeting.title,
        start: meeting.start,
        createdAt: meeting.start,
        createdBy: "new",
        items: [
            {
                kind: "speaker-range",
                id: "i1",
                label: "Voice",
                status: "rejected",
                fromSec: 0,
                toSec: 8,
                evidence: { retired: "seat changed" },
                suggestedAt: meeting.start,
                rules: [],
            },
            {
                kind: "question",
                id: "i2",
                about: "speaker",
                status: "suggested",
                fromSec: 0,
                toSec: 8,
                choices: ["Finch Example"],
                decides: ["i1"],
                question: "Who spoke?",
                suggestedAt: meeting.start,
                rules: [],
            },
        ],
    });
    refreshSpeakerQuestions(record.items, {
        speakers: new LineSpeakers({ record, meeting, lines: [] }),
        listenBelow: 0.7,
        transcript: [],
        points: [],
    });
    expect(record.items[1]).toMatchObject({ status: "rejected", evidence: { retired: "speaker-eligibility" } });
});

test("a long imported stretch has one question with the full span", () => {
    const count = 150_000;
    const ranges: MeetingItem[] = Array.from({ length: count }, (_, index) => ({
        id: `i${index}`,
        kind: "speaker-range",
        status: "suggested",
        rules: [],
        label: "Voice",
        fromSec: count - index,
        toSec: count - index,
        suggestedAt: "2026-11-01T09:00:00Z",
        evidence: { strangerStretch: 1, endSec: count - index + 2 },
    }));
    const questions = groupSpeakerQuestions(ranges, new Set(), { listenBelow: 0.7, transcript: [], points: [] });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({ fromSec: 1, toSec: count + 2 });
    expect(questions[0]?.decides).toHaveLength(count);
});

function freeze(value: unknown) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(freeze);
    }
}

test("R3 planning on frozen input preserves old range edits, choices and departures across reopen", async () => {
    const now = "2026-11-01T09:00:00Z";
    const owner = "Elm Example";
    const guest = "Wren Example";
    const store = new MeetingStore(new Storage("r3-suggestion-plan"));
    const record = await store.create(
        {
            start: now,
            createdBy: "new",
            title: "Planning",
            participants: [owner, guest, "Lake Example"].map((name) => ({
                name,
                self: name === owner,
                from: ["platform-roster"],
                firstSeenSec: 0,
            })),
            seats: { room: [owner], remote: [{ name: guest }, { name: "Lake Example" }] },
            items: [
                {
                    id: "i1",
                    kind: "speaker-range",
                    label: "Local",
                    speaker: owner,
                    fromSec: 0,
                    toSec: 10,
                    status: "suggested",
                    suggestedAt: now,
                    rules: [],
                    confidence: 0.95,
                },
                {
                    id: "i2",
                    kind: "speaker-range",
                    label: "Remote",
                    fromSec: 20,
                    toSec: 20,
                    status: "suggested",
                    suggestedAt: now,
                    rules: [],
                    confidence: 0.3,
                    candidates: [guest, "Lake Example"],
                },
            ],
        },
        { command: "new", change: "fixture" }
    );
    const meeting: SourceMeeting = {
        title: "Planning",
        sourceMeetingId: "r3",
        start: now,
        participants: [],
        speakers: [],
        folders: [],
        transcript: [
            { speaker: "Local", startSec: 0, text: "Yes." },
            { speaker: "Local", startSec: 10, text: "Thank you." },
            {
                speaker: "Remote",
                startSec: 20,
                text: "We agreed to send the full list of changes before the team meets again on Friday morning.",
            },
            { speaker: "Remote", startSec: 2400, text: "I have to go now." },
            { speaker: "Other", startSec: 2500, text: "We can continue." },
        ],
    };
    const inputs: SuggestInputs = {
        record,
        meeting,
        now,
        rules: ["speakers"],
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        leaveSilenceMinutes: 15,
        evidence: {
            segments: [
                { startSec: 0, endSec: 20, channel: "mic" },
                { startSec: 20, endSec: 2600, channel: "system" },
            ],
            speaking: [{ tSec: 20, speaking: [], validUntilSec: 2400 }],
            files: [],
        },
        labels: [
            {
                index: 0,
                labeler: "voice",
                seat: "mic",
                reason: "not-the-seat-person",
                next: { person: owner, score: 0.1 },
            },
            { index: 3, labeler: "voice", seat: "call", reason: "named", person: guest, score: 0.83 },
        ],
    };
    const before = structuredClone(record);
    freeze(inputs);
    const changes = planSuggestions(inputs);
    expect(record).toEqual(before);
    const stale = structuredClone(record);
    stale.items[1]!.status = "confirmed";
    const decided = structuredClone(stale);
    expect(() => applySuggestionChanges(stale, changes)).toThrow();
    expect(stale).toEqual(decided);
    await store.update(record.id, { command: "suggest", change: "fixture" }, (current) =>
        applySuggestionChanges(current, changes)
    );
    const reopened = new MeetingStore(store.storage).read(record.id)!;
    const replay = planSuggestions({ ...inputs, record: reopened });
    expect(reopened.participants.find((p) => p.name === guest)?.stays?.[0]).toMatchObject({
        toSec: 2400,
        leaveSource: "goodbye",
    });
    expect(reopened.items[0]).toMatchObject({ status: "rejected", evidence: { retired: "not-the-seat-person" } });
    expect(reopened.items[1]?.evidence).toMatchObject({
        signature: expect.any(String),
        choices: expect.arrayContaining([guest]),
    });
    expect(reopened.items).toContainEqual(
        expect.objectContaining({ label: "Local", fromSec: 10, toSec: 10, speaker: owner })
    );
    expect(replay.fresh).toEqual([]);
});

describe("callers read line eligibility when it is given", () => {
    const at = "2026-11-01T09:00:00Z";
    const meeting: SourceMeeting = {
        sourceMeetingId: "eligibility",
        title: "Eligibility",
        start: at,
        participants: [],
        speakers: [],
        folders: [],
        transcript: [],
    };
    const words = "Tak to bychom měli, ten export dat do nového systému připravíme do konce příštího týdne.";
    // A strong call line that Bob's call stay covers: line eligibility offers him.
    const callLine = (muted?: string[]): LineEvidence => ({
        index: 0,
        startSec: 120,
        endSec: 126,
        label: "Speaker 5",
        text: words,
        micShare: 0.1,
        speaking: {},
        ...(muted ? { muted } : {}),
    });
    const record = (items: unknown[] = []) =>
        meetingRecordSchema.parse({
            id: "eligibility",
            title: meeting.title,
            start: at,
            createdAt: at,
            createdBy: "new",
            participants: [{ name: "Bob Example" }, { name: "Carol Example" }],
            items,
        });
    const speakers = (target = record()) =>
        new LineSpeakers({
            record: target,
            meeting,
            lines: [callLine()],
            presence: [{ name: "Bob Example", fromSec: 0, toSec: 200 }],
        });
    const range = {
        id: "i1",
        kind: "speaker-range",
        status: "suggested",
        label: "Speaker 5",
        fromSec: 120,
        toSec: 120,
        speaker: "Bob Example",
        candidates: ["Carol Example"],
        confidence: 0.45,
        rules: [],
        evidence: { listen: true, endSec: 126 },
        suggestedAt: at,
    };
    const transcript = [{ speaker: "Speaker 5", startSec: 120, text: words }];
    // The fallback inputs say Bob left before 120 s and was muted on the call through the line.
    const presence = [{ name: "Bob Example", fromSec: 150, toSec: 200 }];
    const callMutes = new MutedCallLines([callLine(["Bob Example"])]);

    test("a speaker question offers the eligible person the presence window and the mute index rule out", () => {
        const item = record([range]).items[0]!;
        const fallback = { listenBelow: 0.6, transcript, points: [], presence, callMutes };
        expect(questionFor(item, fallback)).toBeUndefined();
        expect(questionFor(item, { ...fallback, speakers: speakers() })).toMatchObject({
            about: "speaker",
            choices: ["Bob Example", "Carol Example"],
        });
    });

    test("a grouped review question offers the eligible person the presence window rules out", () => {
        const item = record([{ ...range, evidence: { reviewOnly: true, endSec: 126 } }]).items[0]!;
        const fallback = { listenBelow: 0.6, transcript, points: [], presence };
        expect(groupSpeakerQuestions([item], new Set(), fallback)[0]?.choices).toEqual(["Carol Example"]);
        expect(groupSpeakerQuestions([item], new Set(), { ...fallback, speakers: speakers() })[0]?.choices).toEqual([
            "Bob Example",
            "Carol Example",
        ]);
    });

    test("a line that does not sound like its seat's only person offers the others in the call, never that person alone", () => {
        const stranger = record([
            {
                ...range,
                // The voice vetoes the seat person and names nobody.
                speaker: undefined,
                candidates: ["Alice Example"],
                evidence: {
                    reason: "not-the-seat-person",
                    seatPerson: "Alice Example",
                    strangerStretch: 1,
                    endSec: 126,
                },
            },
        ]).items[0]!;
        const inCall = [
            { name: "Alice Example", fromSec: 0, toSec: 200 },
            { name: "Bob Example", fromSec: 0, toSec: 200 },
            { name: "Carol Example", fromSec: 0, toSec: 200 },
            { name: "Dan Example", fromSec: 0, toSec: 60 },
        ];
        const question = groupSpeakerQuestions([stranger], new Set(), {
            listenBelow: 0.6,
            transcript,
            points: [],
            presence: inCall,
        })[0];

        // Dan left at 60 s, before the line at 120 s.
        expect(question?.choices).toEqual(["Alice Example", "Bob Example", "Carol Example"]);
        expect(question?.evidence).toMatchObject({ reason: "not-the-seat-person", seatPerson: "Alice Example" });
    });

    test("a spot check keeps the eligible person the mute index rules out", () => {
        const prepare = (withSpeakers: boolean) => {
            // A spot check samples lines whose speaker confidence is between 0.5 and 0.7.
            const target = record([{ ...range, confidence: 0.6 }]);
            const ids = addQualityQuestions({
                record: target,
                entries: transcript,
                spotCheck: 1,
                callMutes,
                ...(withSpeakers ? { speakers: speakers(target) } : {}),
            });
            const question = target.items.find((item) => item.id === ids[0]);
            return question?.kind === "question" ? question.choices : undefined;
        };
        expect(prepare(false)).not.toContain("Bob Example");
        expect(prepare(true)).toContain("Bob Example");
    });
});

describe("public behavior before a speaker replacement", () => {
    test("preview is read-only, save survives reload, confirmation and undo keep their address", async () => {
        const a = await exercise(legacyDriver, ordinary);
        const b = await exercise(legacyDriver, ordinary);
        expect(a).toEqual(b);
        expect(a.before.lines.map((x) => x.name)).toEqual([null, null]);
        expect(a.preview.lines.map((x) => x.name)).toEqual(["Alex Elm", "Robin Vale"]);
        expect(a.saved.lines).toEqual(a.preview.lines);
        expect(a.reopened).toEqual(a.saved);
        expect(a.decided.lines.map((x) => x.disposition)).toEqual(["confirmed", "supported"]);
        expect(a.decided.receipts).toHaveLength(1);
        expect(a.undone.receipts).toHaveLength(2);
        expect(a.undone.lines).toEqual(a.saved.lines);
        expect(a.rebuilt.lines).toEqual(a.saved.lines);
        expect(a.rebuilt.samples).toEqual(a.before.samples);
    });

    test("a permitted parameter change is scoped to one target, checkpoint and prior value", async () => {
        const { reopened: baseline } = await exercise(legacyDriver, ordinary);
        const after = structuredClone(baseline);
        after.lines[0]!.score = 0.82;
        const allowance = expectedChange({
            phase: "reopened",
            subject: baseline.lines[0]!.key,
            field: "score",
            old: 0.95,
            desired: 0.82,
            requirement: "controlled coefficient",
            reason: "The fixture changes the first seat coefficient only",
            independentEvidence: ["fixture-spec:seat"],
        });
        const check = () => compareObservations({ phase: "reopened", before: baseline, after, allowed: [allowance] });
        expect(check()).toEqual([]);
        expect(compareObservations({ phase: "saved", before: baseline, after, allowed: [allowance] })).toContainEqual(
            expect.stringContaining("unused")
        );
        after.lines[1]!.score = 0.82;
        expect(check()).toEqual([expect.stringContaining("line 1 score")]);
        after.lines[0]!.score = 0.95;
        expect(check()).toContainEqual(expect.stringContaining("unused"));
        expect(() =>
            compareObservations({ phase: "reopened", before: baseline, after, allowed: [allowance, allowance] })
        ).toThrow(/duplicate/);
    });

    test("name, line, option order and receipt corruption each identify the affected field", async () => {
        const { decided } = await exercise(legacyDriver, ordinary);
        decided.lines[0]!.choices = ["Alex Elm", "Robin Vale"];
        for (const [field, corrupt] of [
            [
                "line 0 name",
                (o: typeof decided) => {
                    o.lines[0]!.name = o.lines[1]!.name;
                },
            ],
            ["line 1 missing", (o: typeof decided) => o.lines.pop()],
            ["line 0 choices", (o: typeof decided) => o.lines[0]!.choices.reverse()],
            ["receipts", (o: typeof decided) => o.receipts.push(o.receipts[0]!)],
        ] as const) {
            const after = structuredClone(decided);
            corrupt(after);
            expect(compareObservations({ phase: "decided", before: decided, after })).toContainEqual(
                expect.stringContaining(field)
            );
        }
    });
});

describe("one planning boundary for all modes", () => {
    test("energy is unavailable: the two opt-in modes share the same provisional result and preserve a direct answer", async () => {
        const { driverFor } = await import("./testing/behavior-driver");
        const control = await exercise(legacyDriver, ordinary);
        const automatic = await exercise(driverFor("automatic"), ordinary);
        expect(await exercise(driverFor("three-pass"), ordinary)).toEqual(automatic);
        expect(automatic.before).toEqual(control.before);
        expect(control.saved.lines.map((l) => l.disposition)).toEqual(["supported", "supported"]);
        expect(automatic.saved.lines.map((l) => l.disposition)).toEqual(["guess", "guess"]);
        expect(automatic.reopened.lines).toEqual(automatic.saved.lines);
        expect(automatic.saved.lines.map((l) => [l.key, l.from, l.to, l.text])).toEqual(
            control.saved.lines.map((l) => [l.key, l.from, l.to, l.text])
        );
        expect(automatic.decided.lines[0]).toMatchObject({
            name: "Alex Elm",
            disposition: "confirmed",
            authority: "direct",
        });
        expect(automatic.undone.lines).toEqual(automatic.saved.lines);
        expect(automatic.rebuilt.library).toBe(control.before.library);
    });
    test("the captured source is detached, a missing prior item or concurrent refusal invalidates a plan", async () => {
        const { captureInputs } = await import("./engine/input/snapshot");
        const { makeCall } = await import("./testing/scenarios");
        const { store, record, meeting } = await makeCall({ scenario: ordinary });
        const { runSuggest } = await import("./suggest-run");
        await runSuggest({ store, record, rules: ["speakers"] });
        const prior = store.read(record.id)!;
        prior.items[1]!.status = "rejected";
        const snap = captureInputs({
            record: prior,
            meeting,
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            rules: ["speakers"],
            now: record.start!,
        });
        const changes = planSuggestions(snap.inputs);
        expect(changes.fresh.some((item) => item.id === "i2")).toBe(false);
        const missing = structuredClone(prior);
        missing.items.pop();
        expect(() => applySuggestionChanges(missing, changes)).toThrow();
        prior.items[0]!.status = "confirmed";
        expect(() => applySuggestionChanges(prior, changes)).toThrow();
        expect(snap.inputs.record.items.map((i) => i.status)).toEqual(["suggested", "rejected"]);
        expect(Object.isFrozen(snap.inputs.record.items)).toBe(true);
        expect(snap.inputs.meeting).not.toBe(meeting);
    });
    test("a changed local clock invalidates a pending publication even when the record is unchanged", async () => {
        const { captureSuggestionRevision } = await import("./engine/input/snapshot");
        const { makeCall } = await import("./testing/scenarios");
        const { store, record } = await makeCall({ scenario: ordinary });
        const { saveSourceCopy } = await import("./source-copy");
        const { joinedCopyRef } = await import("./joined-source");
        const verify = captureSuggestionRevision({ store, record });
        verify();
        saveSourceCopy(store.folder(record.id), "clock", joinedCopyRef(record.join!.parts), {
            startedAt: "2026-02-02T10:00:02.000Z",
        });
        expect(verify).toThrow(/changed/);
        expect(store.read(record.id)).toEqual(record);
    });
});

test("trial selections are ephemeral, sealed to the source and reject missing acoustic prerequisites", async () => {
    const { previewComparison } = await import("./suggest-run");
    const { makeCall } = await import("./testing/scenarios");
    const { modes, substitute } = await import("./engine/modes");
    const { record, store } = await makeCall({ scenario: ordinary });
    const before = store.read(record.id);
    const comparison = substitute(modes.automatic, { operation: "diarize", adapter: "sherpa" });
    expect(comparison.parts.speech).toBe("sherpa");
    expect(modes.automatic.parts.speech).toBe("captured");
    expect(modes.legacy.parts.assign).toBe("legacy");
    const request = { record, store, rules: ["speakers" as const], recipe: comparison };
    await expect(previewComparison(request)).rejects.toThrow("unavailable");
    for (const recipe of [
        substitute(modes.automatic, { operation: "sample", adapter: "bounded-window" }),
        substitute(modes.automatic, { operation: "clock", adapter: "piece-drift" }),
        substitute(modes.automatic, { operation: "channel", adapter: "verified" }),
        substitute(modes.automatic, { operation: "learn", adapter: "verified" }),
        substitute(modes.automatic, { operation: "identity", adapter: "group-supported" }),
    ]) {
        await expect(previewComparison({ ...request, recipe })).rejects.toThrow("unavailable");
    }
    expect(store.read(record.id)).toEqual(before);
});

test("a new OCR revision invalidates a prepared document without invalidating a speaker-only save", async () => {
    const { ocrPath } = await import("./frame-index");
    const { captureSuggestionRevision } = await import("./engine/input/snapshot");
    const { makeCall } = await import("./testing/scenarios");
    const { record, store } = await makeCall({ scenario: ordinary });
    const speakers = captureSuggestionRevision({ store, record });
    const document = captureSuggestionRevision({ store, record, screen: true });
    await Bun.write(ocrPath(store.folder(record.id)), "{}\n");
    expect(speakers).not.toThrow();
    expect(document).toThrow(/changed/);
});

describe("material question selection", () => {
    const at = "2026-01-01T10:00:00.000Z";
    const range = (id: string, fromSec: number): MeetingItem =>
        meetingItemSchema.parse({
            id,
            kind: "speaker-range",
            status: "suggested",
            suggestedAt: at,
            rules: [],
            fromSec,
            toSec: fromSec + 8,
            label: "Speaker",
        });
    const ask = (decides: string[], fromSec: number, impact: number, confidence: number, group?: string) => {
        const {
            id: _id,
            suggestedAt: _at,
            ...question
        } = meetingItemSchema.parse({
            id: "i99",
            question: "Who spoke?",
            kind: "question",
            status: "suggested",
            suggestedAt: at,
            rules: [],
            about: "speaker",
            fromSec,
            toSec: fromSec + 8,
            choices: ["Ash Example", "Sky Example"],
            decides,
            confidence,
            evidence: { impact },
            ...(group ? { group } : {}),
        }) as QuestionItem;
        return question;
    };
    const items = [range("i1", 10), range("i2", 30), range("i3", 50)];

    test("a question that lost a target is ranked again before it can take the next slot", () => {
        const { questions } = selectReviewQuestions(
            [ask(["i1"], 10, 10, 0), ask(["i1", "i2"], 10, 4, 0.5), ask(["i3"], 50, 5, 0.5)],
            items,
            { budget: 2 }
        );

        expect(questions.map((question) => question.decides)).toEqual([["i1"], ["i3"]]);
    });

    test("a shared question plays a clip of a target that is still open", () => {
        const { questions } = selectReviewQuestions(
            [ask(["i1"], 10, 10, 0), { ...ask(["i1", "i2"], 10, 4, 0.5), clip: { fromSec: 10, toSec: 18 } }],
            items
        );

        expect(questions[1]).toMatchObject({ decides: ["i2"], clip: { fromSec: 30, toSec: 38 } });
    });

    test.each([
        ['Who speaks under "Speaker" from 00:10 to 00:38?', 'Who speaks under "Speaker" from 00:30 to 00:38?'],
        ['Who speaks under "A", "B" from 00:10 to 00:38 (2 ranges)?', 'Who speaks under "A", "B" from 00:30 to 00:38?'],
        ['Is "kju" at 00:10 really "queue"?', 'Is "kju" at 00:30 really "queue"?'],
        ['What is "kju" at 00:10?', 'What is "kju" at 00:30?'],
    ])("a narrowed question names the time of the target that is still open: %s", (question, expected) => {
        const { questions } = selectReviewQuestions(
            [ask(["i1"], 10, 10, 0), { ...ask(["i1", "i2"], 10, 4, 0.5), question }],
            items
        );

        expect(questions[1]?.question).toBe(expected);
    });

    test("a shared question that lost its last target ends its range at the targets still open", () => {
        const { questions } = selectReviewQuestions(
            [
                ask(["i3"], 50, 10, 0),
                {
                    ...ask(["i1", "i3"], 10, 4, 0.5),
                    toSec: 58,
                    question: 'Who speaks under "Speaker" from 00:10 to 00:58 (2 ranges)?',
                    clip: { fromSec: 10, toSec: 18 },
                },
            ],
            items
        );

        expect(questions[1]).toMatchObject({
            decides: ["i1"],
            toSec: 18,
            question: 'Who speaks under "Speaker" from 00:10 to 00:18?',
            clip: { fromSec: 10, toSec: 18 },
        });
    });

    test("a narrowed question left with only filler speech is deferred, not asked as consequential", () => {
        const transcript = [
            { speaker: "Speaker", startSec: 10, endSec: 18, text: "We agreed to ship the release on Friday." },
            { speaker: "Speaker", startSec: 30, endSec: 38, text: "Yeah, okay." },
        ];
        const { questions, deferred } = selectReviewQuestions(
            [ask(["i1"], 10, 10, 0), { ...ask(["i1", "i2"], 10, 4, 0.5), toSec: 38 }],
            items,
            { context: { transcript, points: [], listenBelow: 0.5 } }
        );

        expect(questions.map((question) => question.decides)).toEqual([["i1"]]);
        expect(deferred).toEqual([{ reason: "low-consequence", targetIds: ["i2"] }]);
    });

    test("a word question is asked when the voice budget is spent", () => {
        const { questions } = selectReviewQuestions([ask(["i1"], 10, 1, 0.5, "words")], items, { budget: 0 });

        expect(questions).toHaveLength(1);
    });
});
