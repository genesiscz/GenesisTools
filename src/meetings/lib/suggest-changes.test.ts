import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { MEETINGS_CONFIG_VERSION, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import type { Correction } from "@genesiscz/utils/meetings/corrections";
import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingStore, meetingItemSchema, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { Storage } from "@genesiscz/utils/storage/storage";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import type { WordCheck } from "@genesiscz/utils/transcribe/languages/word-check";
import { taughtSpellings } from "./dictionary-suggest";
import { labeledItems } from "./engine/evidence/label-proposals";
import { SOURCE_NAME_RETIREMENT, sourceDoubts } from "./engine/evidence/SourceNames";
import { LegacyAgreement } from "./engine/evidence/SpeakerAgreement";
import { channelCutLabels, type HeardPart, undoneCuts } from "./engine/identity/ChannelCuts";
import { selectReviewQuestions } from "./engine/review/material-questions";
import { holdOpenQuestions } from "./held-questions";
import { addQualityQuestions } from "./listen-quality";
import { GUESS_LOST_NOTE, LOST_GUESS_RETIREMENT, openGuess } from "./lost-guesses";
import type { NewItem } from "./new-item";
import { groupSpeakerQuestions, type QuestionItem, questionFor, refreshSpeakerQuestions } from "./questions";
import { heardPeople, LineSpeakers } from "./speaker-evidence";
import type { LineLabel } from "./speaker-labels/types";
import { applySuggestionChanges, planSuggestions, type SuggestInputs } from "./suggest";
import { refreshTermItems } from "./suggest-terms";
import { compareObservations, exercise, expectedChange, legacyDriver } from "./testing/behavior-driver";
import { ordinary } from "./testing/scenarios";
import { correctTranscript } from "./transcript-corrections";
import { VOICE_TURNS_RETIREMENT } from "./voice-turn-retirement";

test("a proposal of the source stays while the source's dictionary cannot be read", () => {
    const at = "2026-11-01T09:00:00Z";
    const word = (id: string, heard: string, proposed: string) =>
        meetingItemSchema.parse({
            kind: "term",
            id,
            status: "suggested",
            heard,
            proposed,
            rules: [MeetingRule.UnknownWord],
            evidence: { candidateSources: [{ term: proposed, source: "source" }] },
            suggestedAt: at,
        });
    const items = () => [word("i1", "zorb", "Zorba"), word("i2", "quix", "Quixx")];
    const proposed: NewItem[] = [
        {
            kind: "term",
            status: "suggested",
            heard: "zorb",
            confidence: 0.3,
            rules: [MeetingRule.UnknownWord],
            evidence: {},
        },
    ];

    const unread = items();
    refreshTermItems({ items: unread, proposed, sourceWords: false, now: at });
    expect(unread.map((item) => (item.kind === "term" ? [item.status, item.proposed] : []))).toEqual([
        ["suggested", "Zorba"],
        ["suggested", "Quixx"],
    ]);

    const read = items();
    refreshTermItems({ items: read, proposed, sourceWords: true, now: at });
    expect(read.map((item) => (item.kind === "term" ? [item.status, item.proposed] : []))).toEqual([
        ["suggested", undefined],
        ["rejected", "Quixx"],
    ]);
});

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

test("a held question keeps the stretch it plays, and nothing the run made in its place appears beside it", () => {
    const base = { status: "suggested", rules: [], suggestedAt: "2026-11-01T09:00:00Z" };
    const range = (id: string, fromSec: number, toSec: number, more: object = {}) =>
        meetingItemSchema.parse({ ...base, id, kind: "speaker-range", label: "Room", fromSec, toSec, ...more });
    const question = (id: string, fromSec: number, toSec: number, decides: string[], more: object = {}) =>
        meetingItemSchema.parse({
            ...base,
            id,
            kind: "question",
            about: "speaker",
            question: `Who speaks (${id})?`,
            choices: ["Alice Example"],
            fromSec,
            toSec,
            decides,
            ...more,
        });
    const change = (before: MeetingItem, more: object) => ({
        id: before.id,
        before,
        after: meetingItemSchema.parse({ ...before, ...more }),
    });
    const retired = { status: "rejected", evidence: { retired: "speaker-eligibility" } };
    const cut = range("i1", 0, 20);
    const guessed = range("i2", 30, 30, { speaker: "Bob Example", confidence: 0.45 });
    const loose = range("i3", 40, 40);
    const asked = question("i4", 0, 20, ["i1"]);
    const reworded = question("i5", 30, 34, ["i2"]);
    const answered = question("i6", 40, 44, ["i3"], { status: "confirmed", answer: "Alice Example" });
    const named = change(guessed, { speaker: "Alice Example", confidence: 0.8 });
    const gone = change(loose, retired);
    const elsewhere = [range("i9", 60, 60), question("i10", 60, 64, ["i9"])];
    const { changes, held } = holdOpenQuestions(
        { items: [cut, guessed, loose, asked, reworded, answered] },
        {
            meeting: "fixture",
            expected: "",
            stays: [],
            updated: [change(cut, retired), named, gone, change(asked, retired), change(reworded, { choices: [] })],
            fresh: [range("i7", 0, 8), question("i8", 0, 8, ["i7"]), ...elsewhere],
        }
    );
    expect(held).toBe(2);
    expect(changes.updated).toEqual([named, gone]);
    expect(changes.fresh).toEqual(elsewhere);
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
            {
                index: 3,
                labeler: "voice",
                seat: "call",
                reason: "named",
                person: guest,
                score: 0.83,
                band: "sure",
                voiceGroup: "g2",
            },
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
    // The band and the voice group of a group's name reach the item, so a reviewer sees how sure the group was.
    expect(reopened.items.find((item) => item.evidence?.transcriptLine === 3)?.evidence).toMatchObject({
        band: "sure",
        voiceGroup: "g2",
    });
    expect(replay.fresh).toEqual([]);
});

test("a voice group's guess never takes a line whose source label already names a person", () => {
    const now = "2026-11-01T09:00:00Z";
    const record = meetingRecordSchema.parse({
        id: "group-guess",
        title: "Planning",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [{ name: "Alice Example" }, { name: "Bob Example" }],
        items: [],
    });
    const meeting: SourceMeeting = {
        title: "Planning",
        sourceMeetingId: "group-guess",
        start: now,
        participants: [],
        speakers: [],
        folders: [],
        transcript: [
            { speaker: "Alice Example", startSec: 0, text: "We ship the release on Friday morning." },
            { speaker: "Speaker 2", startSec: 10, text: "Then I test the release on Thursday." },
        ],
    };
    const guess = (index: number) => ({
        index,
        labeler: "voice" as const,
        seat: "call" as const,
        reason: "named" as const,
        person: "Bob Example",
        score: 0.7,
        reviewOnly: true,
        band: "check" as const,
        voiceGroup: "g1",
    });
    const changes = planSuggestions({
        record,
        meeting,
        now,
        rules: ["speakers"],
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        labels: [guess(0), guess(1)],
    });
    const ranges = changes.fresh.filter((item) => item.kind === "speaker-range");
    expect(ranges.map((item) => [item.evidence?.transcriptLine, item.speaker, item.evidence?.voiceGroup])).toEqual([
        [1, "Bob Example", "g1"],
    ]);
    // A source name that another range already doubts is no name: the guess may take the line.
    const doubted = meetingRecordSchema.parse({
        ...record,
        items: [
            {
                id: "i1",
                kind: "speaker-range",
                status: "suggested",
                label: "Alice Example",
                fromSec: 0,
                toSec: 5,
                confidence: 0.4,
                candidates: ["Bob Example"],
                rules: [],
                suggestedAt: now,
            },
        ],
    });
    const contested = planSuggestions({
        record: doubted,
        meeting,
        now,
        rules: ["speakers"],
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        labels: [guess(0), guess(1)],
    });
    expect(
        contested.fresh.flatMap((item) =>
            item.kind === "speaker-range" && item.evidence?.voiceGroup ? [item.evidence.transcriptLine] : []
        )
    ).toEqual([0, 1]);
});

test("a range split by line proposals leaves no piece on a line a person already named", () => {
    const now = "2026-11-01T09:00:00Z";
    const record = meetingRecordSchema.parse({
        id: "split",
        title: "Planning",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [{ name: "Alice Example" }, { name: "Bob Example" }],
        speakers: {
            assignments: [{ id: "a1", label: "Speaker 1", fromSec: 10, toSec: 10, person: "Bob Example", at: now }],
        },
    });
    const meeting: SourceMeeting = {
        title: "Planning",
        sourceMeetingId: "split",
        start: now,
        participants: [],
        speakers: [],
        folders: [],
        transcript: [
            { speaker: "Speaker 1", startSec: 0, text: "We ship the release on Friday morning." },
            { speaker: "Speaker 1", startSec: 10, text: "Then I test the release on Thursday." },
            { speaker: "Speaker 1", startSec: 20, text: "And we tell the team on Wednesday." },
        ],
    };
    const people = ["Alice Example", "Bob Example"];
    const items = labeledItems({
        agreement: new LegacyAgreement(),
        record,
        meeting,
        found: [
            {
                kind: "speaker-range",
                status: "suggested",
                label: "Speaker 1",
                fromSec: 0,
                toSec: 20,
                confidence: 0.4,
                candidates: people,
                rules: ["E1", "R18"],
                evidence: { listen: true },
            },
        ],
        labels: [
            {
                index: 0,
                labeler: "voice",
                seat: "mic",
                reason: "named",
                person: "Bob Example",
                score: 0.9,
                reviewOnly: true,
                band: "sure",
                voiceGroup: "g1",
                voiceConfidence: 0.97,
                groupBasis: "answered",
            },
        ],
    });
    // Line 0 takes the guess, line 2 keeps the doubt, and line 1, which a person named, gets nothing to ask about.
    expect(
        items.flatMap((item) =>
            item.kind === "speaker-range" ? [[item.evidence?.transcriptLine, item.speaker ?? item.candidates]] : []
        )
    ).toEqual([
        [2, people],
        [0, "Bob Example"],
    ]);
    // The range has the line's percentage, and keeps the voice's own for a report about the voice.
    expect(items.find((item) => item.evidence?.transcriptLine === 0)).toMatchObject({
        confidence: 0.9,
        evidence: { voiceConfidence: 0.97 },
    });
});

test("a line cut at its voice turns is proposed only where an open question asks who speaks it", () => {
    const now = "2026-11-01T09:00:00Z";
    const [alice, bob] = ["Alice Example", "Bob Example"];
    const asked = (id: number, at: number, speaker: string) => [
        {
            id: `i${id}`,
            kind: "speaker-range",
            status: "suggested",
            label: "Speaker 1",
            fromSec: at,
            toSec: at,
            speaker,
            confidence: 0.5,
            rules: ["agent"],
            evidence: { transcriptLine: at / 10 },
            suggestedAt: now,
        },
        {
            id: `i${id + 1}`,
            kind: "question",
            status: "suggested",
            about: "speaker",
            fromSec: at,
            toSec: at,
            question: "Who speaks, and where do they change?",
            choices: [alice, bob],
            decides: [`i${id}`],
            rules: ["user"],
            suggestedAt: now,
        },
    ];
    const record = meetingRecordSchema.parse({
        id: "turns",
        title: "Planning",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [{ name: alice }, { name: bob }],
        items: [...asked(1, 0, alice), ...asked(3, 20, `${alice} + ${bob}`)],
    });
    const text = "We ship on Friday. Fine, I test it then.";
    const meeting: SourceMeeting = {
        title: "Planning",
        sourceMeetingId: "turns",
        start: now,
        participants: [],
        speakers: [],
        folders: [],
        transcript: [0, 10, 20].map((startSec) => ({ speaker: "Speaker 1", startSec, text })),
    };
    const cut = (index: number) => ({
        index,
        labeler: "voice" as const,
        seat: "mic" as const,
        reason: "named" as const,
        person: `${alice} + ${bob}`,
        score: 0.6,
        reviewOnly: true,
        band: "check" as const,
        turns: {
            segments: [
                { fromWord: 0, person: alice, score: 0.6 },
                { fromWord: 4, person: bob, score: 0.6 },
            ],
            placement: "share" as const,
        },
    });
    const cutLines = (from: MeetingRecord) =>
        labeledItems({
            agreement: new LegacyAgreement(),
            record: from,
            meeting,
            found: [],
            labels: [cut(0), cut(1), cut(2)],
        }).flatMap((item) =>
            item.kind === "speaker-range" && item.evidence?.voiceTurns
                ? [[item.evidence.transcriptLine, item.voices, item.segments?.map((one) => one.fromWord)]]
                : []
        );
    // Line 1 has no question: the grouping's second voice alone is no guess. Line 2's agent heard both, joined.
    expect(cutLines(record)).toEqual([
        [0, [alice, bob], [0, 4]],
        [2, [alice, bob], [0, 4]],
    ]);

    // The next run, after the cut retired line 0's question and range, cuts the line again: the retirement holds.
    const retired = structuredClone(record);
    for (const item of retired.items.slice(0, 2)) {
        item.status = "rejected";
        item.evidence = { ...item.evidence, retired: VOICE_TURNS_RETIREMENT };
    }
    expect(cutLines(retired)).toEqual(cutLines(record));
});

test("a line that a room speaker and a call speaker share is cut in two guesses, in place of its one name", () => {
    const now = "2026-11-01T09:00:00Z";
    const [alice, bob, carol] = ["Alice Example", "Bob Example", "Carol Example"];
    const at = [0, 10, 20, 30, 40];
    const range = (id: string, line: number, more: object) => ({
        id,
        kind: "speaker-range",
        label: "Speaker 1",
        fromSec: at[line],
        toSec: at[line],
        suggestedAt: now,
        ...more,
    });
    const record = meetingRecordSchema.parse({
        id: "channels",
        title: "Planning",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [{ name: alice, self: true }, { name: bob }, { name: carol }],
        seats: { room: [alice], remote: [{ name: bob }, { name: carol }] },
        items: [
            range("i1", 1, { status: "confirmed", speaker: bob, rules: ["user"], evidence: { transcriptLine: 1 } }),
            range("i2", 2, {
                status: "rejected",
                speaker: `${bob} + ${alice}`,
                rules: ["R17"],
                decidedAt: now,
                evidence: { transcriptLine: 2, voiceTurns: { placement: "channels", scores: [0.9, 0.95] } },
            }),
        ],
    });
    const text = "We ship on Friday. Fine, I test it then.";
    const meeting: SourceMeeting = {
        title: "Planning",
        sourceMeetingId: "channels",
        start: now,
        participants: [],
        speakers: [],
        folders: [],
        transcript: at.map((startSec) => ({ speaker: "Speaker 1", startSec, text })),
    };
    const parts = (index: number, group: string, share = 1): HeardPart[] => [
        { side: "call", fromSec: at[index]!, toSec: at[index]! + 4, fromWord: 0, main: { group, share, seconds: 3 } },
        { side: "mic", fromSec: at[index]! + 4, toSec: at[index]! + 8, fromWord: 4 },
    ];
    // The seat names each of these lines after the owner alone, with an applied name.
    const labels = at.map((_, index) => ({
        index,
        labeler: "seat" as const,
        seat: "mic" as const,
        reason: "seat-of-one" as const,
        person: alice,
        score: 0.95,
    }));
    const cut = channelCutLabels({
        labels,
        cuts: new Map(
            [0, 1, 2, 3, 4].map((index) => [index, parts(index, index === 3 ? "s9" : "s1", index === 4 ? 0.5 : 1)])
        ),
        seats: record.seats,
        nameOf: (group) => (group === "s1" ? { person: bob, confidence: 0.9, band: "check" } : undefined),
        undone: undoneCuts(record.items),
        textOf: (index) => meeting.transcript[index]!.text,
    });
    // Line 2's cut was taken back by a person. Nobody names the voice of line 3, and line 4 has no clear voice.
    expect(cut.refused).toEqual({ undone: [2], "unnamed-group": [3, 4] });
    expect(cut.labels.filter((label) => !label.turns)).toEqual([labels[2]!, labels[3]!, labels[4]!]);

    const items = labeledItems({ agreement: new LegacyAgreement(), record, meeting, found: [], labels: cut.labels });
    expect(items.filter((item) => item.evidence?.transcriptLine === 1)).toEqual([]);
    expect(items.find((item) => item.evidence?.transcriptLine === 0)).toMatchObject({
        speaker: `${bob} + ${alice}`,
        segments: [
            { fromWord: 0, speaker: bob },
            { fromWord: 4, speaker: alice },
        ],
        // The voice of the first part speaks it alone for 3 seconds. The second part has the only person of its seat.
        confidence: expect.closeTo(0.891, 3),
        evidence: {
            reviewOnly: true,
            voiceTurns: { placement: "channels", scores: [expect.closeTo(0.891, 3), 0.95] },
        },
    });

    // A recorder that names the speakers itself gives such a line one name too. The cut stands when it hears that person.
    const named = (speaker: string) => {
        const [entry] = meeting.transcript;
        const own = { ...meeting, transcript: [{ ...entry!, speaker }, ...meeting.transcript.slice(1)] };
        const draft = structuredClone(record);
        const given = cut.labels.slice(0, 1);
        const found = labeledItems({
            agreement: new LegacyAgreement(),
            record: draft,
            meeting: own,
            found: [],
            labels: given,
        });
        draft.items.push(
            ...found.map((item, index) => meetingItemSchema.parse({ ...item, id: `i${9 + index}`, suggestedAt: now }))
        );
        const shown = correctTranscript({
            record: draft,
            transcript: own.transcript,
            config: meetingsConfigSchema.parse({ version: MEETINGS_CONFIG_VERSION }),
            format: "txt",
            withSuggested: true,
        });
        return shown.entries.slice(0, 2).map((line) => line.speaker);
    };
    expect(named(alice)).toEqual(["[Bob Example: 89 %]", "[Alice Example: 95 %]"]);
    expect(named(carol)[0]).toBe(carol);

    // A cut takes the place of a name an earlier run saved. A run without the cut brings that name back, and the
    // next cut comes back too, each under its own id.
    const run = (current: MeetingRecord, given: LineLabel[]) => {
        const next = structuredClone(current);
        applySuggestionChanges(
            next,
            planSuggestions({
                record: next,
                meeting,
                labels: given,
                dictionary: { abbrExpansion: "every", entries: [] },
                sourceWords: [],
                rules: ["speakers"],
                now,
            })
        );
        return next;
    };
    const onLine = (current: MeetingRecord, line: number) =>
        current.items.flatMap((item) =>
            item.kind === "speaker-range" && item.evidence?.transcriptLine === line && item.status === "suggested"
                ? [`${item.id} ${item.speaker}`]
                : []
        );
    const whole = run(record, labels);
    const [single] = onLine(whole, 0);
    expect(single).toEndWith(` ${alice}`);
    const cutRun = run(whole, cut.labels);
    const [both] = onLine(cutRun, 0);
    expect(onLine(cutRun, 0)).toEqual([expect.stringMatching(/ Bob Example \+ Alice Example$/)]);
    const again = run(cutRun, labels);
    expect(onLine(again, 0)).toEqual([single!]);
    expect(onLine(run(again, cut.labels), 0)).toEqual([both!]);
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
    const callLine = (): LineEvidence => ({
        index: 0,
        startSec: 120,
        endSec: 126,
        label: "Speaker 5",
        text: words,
        micShare: 0.1,
        speaking: {},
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
    // The presence window says that Bob came after 120 s.
    const presence = [{ name: "Bob Example", fromSec: 150, toSec: 200 }];

    test("a speaker question offers the eligible person the presence window rules out", () => {
        const item = record([range]).items[0]!;
        const fallback = { listenBelow: 0.6, transcript, points: [], presence };
        expect(questionFor(item, fallback)).toBeUndefined();
        expect(questionFor(item, { ...fallback, speakers: speakers() })).toMatchObject({
            about: "speaker",
            choices: ["Bob Example", "Carol Example"],
        });
    });

    test("a line several people speak offers each of its voices, never their joined name", () => {
        const joined = "Bob Example + Carol Example";
        const plain = speakers();
        const both = new LineSpeakers({
            record: record([{ ...range, speaker: joined, voices: ["Bob Example", "Carol Example"] }]),
            meeting,
            lines: [callLine()],
            presence: [{ name: "Bob Example", fromSec: 0, toSec: 200 }],
            heard: heardPeople([{ person: joined, index: 0 }]),
        });
        expect(both.choices([0])).toEqual(plain.choices([0]));
        expect(both.eligibility.get(0)).toEqual(plain.eligibility.get(0));
    });

    test("a line cut at its voice turns stands beside a stated name it hears, a one-word name too", () => {
        const asked = (speaker = "Bob Example") =>
            meetingRecordSchema.parse({
                ...record([
                    {
                        ...range,
                        speaker,
                        rules: ["agent"],
                        confidence: 0.5,
                        evidence: { transcriptLine: 0, endSec: 126 },
                    },
                    {
                        id: "i2",
                        kind: "question",
                        status: "suggested",
                        about: "speaker",
                        fromSec: 120,
                        toSec: 120,
                        question: "Who speaks, and where do they change?",
                        choices: ["Bob Example", "Carol Example"],
                        decides: ["i1"],
                        rules: ["user"],
                        suggestedAt: at,
                    },
                ]),
                participants: [
                    { name: "Bob Example" },
                    { name: speaker === "Bob Example" ? "Carol Example" : speaker },
                ],
            });
        const cut = (voices: string[]) => ({
            index: 0,
            labeler: "voice" as const,
            seat: "call" as const,
            reason: "named" as const,
            person: voices.join(" + "),
            score: 0.6,
            reviewOnly: true,
            band: "check" as const,
            turns: {
                segments: voices.map((person, at) => ({ fromWord: at * 8, person, score: 0.6 })),
                placement: "share" as const,
            },
        });
        const cutVoices = (voices: string[], speaker?: string) =>
            planSuggestions({
                record: asked(speaker),
                meeting: { ...meeting, transcript },
                now: at,
                rules: ["speakers"],
                dictionary: { abbrExpansion: "every", entries: [] },
                sourceWords: [],
                measuredLines: [callLine()],
                presence: [{ name: "Bob Example", fromSec: 0, toSec: 200 }],
                labels: [cut(voices)],
            }).fresh.flatMap((item) =>
                item.kind === "speaker-range" && item.evidence?.voiceTurns ? [item.voices] : []
            );

        expect(speakers(asked()).eligibility.get(0)?.choices).toEqual(["Bob Example", "Carol Example"]);
        expect(cutVoices(["Bob Example", "Carol Example"])).toEqual([["Bob Example", "Carol Example"]]);
        // The agent named the second voice by a one-word name.
        expect(cutVoices(["Bob Example", "Carol"], "Carol")).toEqual([["Bob Example", "Carol"]]);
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

    test("the guesses of one voice group are one question for all their lines, wherever they sit", () => {
        const guess = (id: string, fromSec: number, voiceGroup: string, speaker = "Carol Example") => ({
            ...range,
            id,
            fromSec,
            toSec: fromSec,
            speaker,
            evidence: {
                reviewOnly: true,
                listen: true,
                endSec: fromSec + 6,
                reason: "named",
                voiceGroup,
                band: "check",
            },
        });
        const items = record([
            guess("i1", 10, "g1"),
            guess("i2", 20, "g2", "Bob Example"),
            guess("i3", 40, "g1"),
        ]).items;
        const questions = groupSpeakerQuestions(items, new Set(), { listenBelow: 0.6, transcript, points: [] });
        // The guess is the first choice, so it is the suggested answer.
        expect(questions.map((q) => [q.decides, q.choices[0], q.evidence?.voiceGroup])).toEqual([
            [["i1", "i3"], "Carol Example", "g1"],
            [["i2"], "Bob Example", "g2"],
        ]);
        expect(questions[0]!.question).toBe("One voice speaks these 2 lines. Is it Carol Example, or someone else?");
        expect([questions[0]!.fromSec, questions[0]!.toSec]).toEqual([10, 46]);
        // A line already asked about leaves the group's question.
        expect(
            groupSpeakerQuestions(items, new Set(["i3"]), { listenBelow: 0.6, transcript, points: [] })[0]?.decides
        ).toEqual(["i1"]);
        // A group the owner's own answers name for sure asks nothing; while it is unsure it is asked like any group.
        const answered = (band: string) =>
            items.map((item) =>
                item.evidence?.voiceGroup === "g1"
                    ? { ...item, evidence: { ...item.evidence, groupBasis: "answered", band } }
                    : item
            );
        const decides = (band: string) =>
            groupSpeakerQuestions(answered(band), new Set(), { listenBelow: 0.6, transcript, points: [] }).map(
                (q) => q.decides
            );
        expect(decides("sure")).toEqual([["i2"]]);
        expect(decides("check")).toEqual([["i1", "i3"], ["i2"]]);
        // Samples of the same side that name the group for sure ask nothing either.
        const known = items.map((item) =>
            item.evidence?.voiceGroup === "g1" ? { ...item, evidence: { ...item.evidence, band: "sure" } } : item
        );
        expect(
            groupSpeakerQuestions(known, new Set(), { listenBelow: 0.6, transcript, points: [] }).map((q) => q.decides)
        ).toEqual([["i2"]]);
        // The guess of a line's main voice is shown and asks nothing: not by itself, and not in the group's question.
        const shared = (id: string, voiceGroup: string) => ({
            ...items[0]!,
            id,
            evidence: { ...items[0]!.evidence, voiceGroup, mainVoice: 0.8 },
        });
        expect(
            groupSpeakerQuestions([...items, shared("i4", "g1"), shared("i5", "g3")], new Set(), {
                listenBelow: 0.6,
                transcript,
                points: [],
            }).map((q) => q.decides)
        ).toEqual([["i1", "i3"], ["i2"]]);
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

    test("a spot check offers whom the line's eligibility offers", () => {
        const prepare = (allowed: string[]) => {
            // A spot check samples lines whose speaker confidence is between 0.5 and 0.7.
            const target = record([{ ...range, confidence: 0.6 }]);
            const eligible = speakers(target);
            spyOn(eligible, "choices").mockReturnValue(allowed);
            const ids = addQualityQuestions({ record: target, entries: transcript, spotCheck: 1, speakers: eligible });
            const question = target.items.find((item) => item.id === ids[0]);
            return question?.kind === "question" ? question.choices : undefined;
        };
        expect(prepare(["Carol Example"])).toEqual(["Carol Example"]);
        expect(prepare(["Bob Example", "Carol Example"])).toContain("Bob Example");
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
    test("a mode saved while a run works is the mode of its next attempt", async () => {
        const { makeCall } = await import("./testing/scenarios");
        const { runSuggest } = await import("./suggest-run");
        const { store, record } = await makeCall({ scenario: ordinary });
        let writes = 0;
        const { mode } = await runSuggest({
            store,
            record,
            rules: ["speakers"],
            command: "finish",
            onStep: (step) => {
                if (step === "write" && ++writes === 1) {
                    const saved = SafeJSON.parse(readFileSync(store.path(record.id), "utf8"), { strict: true });
                    const changed = { ...(saved as Record<string, unknown>), mode: "legacy" };
                    writeFileSync(store.path(record.id), SafeJSON.stringify(changed, { strict: true }));
                }
            },
        });
        expect(writes).toBe(2);
        expect(mode).toMatchObject({ mode: "legacy", from: "meeting", command: "finish" });
    });

    test("the captured source is detached, a missing prior item or concurrent refusal invalidates a plan", async () => {
        const { captureInputs } = await import("./engine/input/snapshot");
        const { makeCall } = await import("./testing/scenarios");
        const { store, record, meeting } = await makeCall({ scenario: ordinary });
        const { runSuggest } = await import("./suggest-run");
        await runSuggest({ store, record, rules: ["speakers"], mode: "legacy" });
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
    const comparison = substitute(modes.automatic, { operation: "diarize", adapter: "global" });
    expect(comparison.parts.speech).toBe("global");
    expect(modes.automatic.parts.speech).toBe("global");
    expect(modes.automatic.parts.learn).toBe("verified");
    expect(modes["three-pass"].parts.learn).toBe("verified");
    expect(modes.legacy.parts.learn).toBe("current");
    expect(modes.guarded.parts.speech).toBe("captured");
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

test("automatic judges the whole saved range and rechecks independent support on each side of a conflict", async () => {
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { MeetingRule } = await import("@genesiscz/utils/meetings/rules");
    const now = "2026-03-01T10:00:00Z";
    const person = "Alex Example",
        rival = "Bob Example";
    const record = meetingRecordSchema.parse({
        id: "test",
        title: "Example",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [person, rival].map((name) => ({ name, from: ["platform-roster"] })),
        seats: { room: [], remote: [{ name: person }, { name: rival }] },
        items: [
            {
                id: "i1",
                kind: "speaker-range",
                label: "Remote",
                speaker: person,
                status: "suggested",
                suggestedAt: now,
                fromSec: 0,
                toSec: 8,
                rules: [MeetingRule.Attendance, MeetingRule.Muted],
                confidence: 0.95,
                evidence: { transcriptLine: 0, reviewOnly: true, reason: "roster-elimination" },
            },
        ],
    });
    const measuredLines: LineEvidence[] = [0, 4, 8].map((startSec, index) => ({
        index,
        startSec,
        endSec: startSec + 4,
        text: "A sentence.",
        label: "Remote",
        speaking: { [person]: 2 },
        liveName: index === 1 ? rival : person,
        muted: [rival],
        energyMic: 0.02,
        micShare: 0,
        echoOfCall: 0,
    }));
    const meeting = {
        sourceMeetingId: "fixture",
        title: "Planning",
        participants: record.participants,
        transcript: measuredLines.map((row) => ({
            speaker: row.label,
            startSec: row.startSec,
            endSec: row.endSec,
            text: row.text,
        })),
        speakers: [],
        folders: [],
        start: now,
    };
    const inputs: SuggestInputs = {
        record,
        meeting,
        measuredLines,
        rules: ["speakers"],
        now,
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
    };
    const run = (mode: "automatic" | "guarded" | "three-pass", data = inputs) => {
        const proposed = structuredClone(data.record);
        applySuggestionChanges(proposed, MeetingEngine.named(mode).plan(data));
        return proposed;
    };
    const bands = (saved: typeof record) =>
        saved.items
            .filter((r) => r.kind === "speaker-range" && r.status === "suggested")
            .map((row) => [row.evidence?.transcriptLine, row.evidence?.reviewOnly === true]);
    expect(bands(run("guarded"))).toEqual([[0, true]]);
    const proposed = run("automatic");
    expect(bands(proposed)).toEqual([
        [0, false],
        [1, true],
        [2, false],
    ]);
    expect(bands(run("three-pass"))).toEqual(bands(proposed));
    expect(bands(run("automatic", { ...inputs, record: proposed }))).toEqual(bands(proposed));
    const tied = {
        ...inputs,
        meeting: {
            ...meeting,
            transcript: meeting.transcript.map((row, index) => (index === 1 ? { ...row, startSec: 0 } : row)),
        },
        measuredLines: measuredLines.map((row) => (row.index === 1 ? { ...row, startSec: 0 } : row)),
    };
    expect(bands(run("automatic", tied))).toEqual(bands(proposed));
    const failed = measuredLines.map((row) => ({ ...row, energyMic: undefined }));
    // Without energy the earlier range over all three lines stays held, beside the held point range of line 0.
    const held = run("automatic", { ...inputs, measuredLines: failed });
    expect(bands(held)).toEqual([
        [0, true],
        [0, true],
    ]);
    expect(held.items.find((row) => row.status === "suggested")).toMatchObject({ fromSec: 0, toSec: 8 });
    const stale = run("automatic", { ...inputs, record: proposed, measuredLines: failed });
    expect(bands(stale)).toEqual([
        [0, true],
        [1, true],
        [2, true],
    ]);
    expect(stale.items.some((row) => row.evidence?.indicatorSupport)).toBe(false);
    const answered = structuredClone(record);
    answered.items[0]!.status = "confirmed";
    expect(run("automatic", { ...inputs, record: answered }).items[0]).toEqual(answered.items[0]);
});

test("automatic requests measured recording turns even without a voice library, and discloses an unavailable route", async () => {
    const { makeCall } = await import("./testing/scenarios");
    const { previewSuggestions } = await import("./suggest-run");
    const { record, store } = await makeCall({ scenario: ordinary });
    const options = { store, record, rules: ["speakers" as const, "evidence" as const], wordCheck: "off" as const };
    const legacy = await previewSuggestions({ ...options, mode: "legacy" });
    const automatic = await previewSuggestions({ ...options, mode: "automatic" });
    expect(legacy.warnings.some((w) => w.startsWith("The voices in the recording were not compared"))).toBe(false);
    expect(automatic.warnings.some((w) => w.startsWith("The voices in the recording were not compared"))).toBe(true);
    expect(store.read(record.id)).toEqual(record);
});

test("resolveMode: the call's flag, then the meeting's mode, then its project's, then the command's default", async () => {
    const { MODE_DEFAULTS, resolveMode } = await import("./engine/modes/resolve");
    const config = {
        projects: { work: { mode: "three-pass" as const, labels: [] }, shop: { labels: [] } },
    };
    const run = (command: "suggest" | "finish", record: { project?: string; mode?: "guarded" }, flag?: "automatic") =>
        resolveMode({ command, record, config, ...(flag ? { flag } : {}) });

    expect(run("suggest", { project: "work", mode: "guarded" }, "automatic")).toEqual({
        command: "suggest",
        mode: "automatic",
        from: "flag",
        project: "work",
        overrides: { mode: "guarded", from: "meeting" },
    });
    expect(run("finish", { project: "work", mode: "guarded" })).toEqual({
        command: "finish",
        mode: "guarded",
        from: "meeting",
        project: "work",
    });
    expect(run("finish", { project: "work" })).toEqual({
        command: "finish",
        mode: "three-pass",
        from: "project",
        project: "work",
    });
    expect(run("suggest", { project: "work" })).toMatchObject({ mode: "three-pass", from: "project" });
    // Nothing saved anywhere: both commands run the engine that finishes a recording.
    expect(MODE_DEFAULTS).toEqual({ suggest: "automatic", finish: "automatic" });
    for (const record of [{}, { project: "shop" }, { project: "gone" }]) {
        expect(run("suggest", record)).toMatchObject({ mode: "automatic", from: "default" });
        expect(run("finish", record)).toMatchObject({ mode: "automatic", from: "default" });
    }
});

test("a project's saved mode reaches suggest without a flag, and the meeting's own mode wins over it", async () => {
    const { makeCall } = await import("./testing/scenarios");
    const { previewSuggestions } = await import("./suggest-run");
    const { meetingMode, projectMode } = await import("./engine/modes/resolve");
    const { MeetingsConfigStore } = await import("@genesiscz/utils/meetings/config");
    const { record: made, store } = await makeCall({ scenario: ordinary });
    const config = new MeetingsConfigStore();
    await config.addProject("mode-work");
    await expect(projectMode({ config, project: "mode-nosuch", mode: "automatic" })).rejects.toThrow(
        "No project mode-nosuch."
    );
    const { MEETINGS_MODES } = await import("@genesiscz/utils/meetings/config");
    const saved = await projectMode({ config, project: "mode-work", mode: "automatic" });
    expect(saved).toMatchObject({
        project: "mode-work",
        mode: "automatic",
        commands: { suggest: "automatic", finish: "automatic" },
        defaults: { suggest: "automatic", finish: "automatic" },
    });
    // Every saved name is a choice with words, in the saved order, so a picker needs no list of its own.
    expect(saved.choices.map((choice) => choice.id)).toEqual([...MEETINGS_MODES]);
    expect(saved.choices.every((choice) => choice.title.length > 0 && choice.description.length > 0)).toBe(true);
    const record = await store.update(made.id, { command: "set", change: "project mode-work" }, (current) => {
        current.project = "mode-work";
    });
    const recording = (preview: { warnings: string[] }) =>
        preview.warnings.some((warning) => warning.startsWith("The voices in the recording were not compared"));
    const options = { store, rules: ["speakers" as const, "evidence" as const], wordCheck: "off" as const };

    expect(recording(await previewSuggestions({ ...options, record }))).toBe(true);
    const legacy = await meetingMode({ store, config, record, mode: "legacy" });
    expect(legacy.commands.suggest).toMatchObject({ mode: "legacy", from: "meeting" });
    expect(legacy.saved).toEqual({ meeting: "legacy", project: "automatic" });
    expect(legacy.choices).toEqual(saved.choices);
    expect(recording(await previewSuggestions({ ...options, record: store.read(record.id)! }))).toBe(false);
    const cleared = await meetingMode({ store, config, record: store.read(record.id)!, clear: true });
    expect(cleared.commands.finish).toMatchObject({ mode: "automatic", from: "project", project: "mode-work" });
    expect(store.read(record.id)?.mode).toBeUndefined();
    await expect(meetingMode({ store, config, record, mode: "legacy", clear: true })).rejects.toThrow("not both");
});

test("automatic re-plans its own unresolved suggestions after a seat answer and Undo without accumulating copies", async () => {
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { makeCall } = await import("./testing/scenarios");
    const { meeting, record: saved } = await makeCall({ scenario: ordinary });
    const now = saved.start;
    const person = saved.participants[0]!.name;
    const rows = Array.from({ length: 14 }, (_, index) => ({
        index,
        label: "Voice",
        startSec: index * 6,
        endSec: index * 6 + 4,
        text: "The service has a daily limit.",
        micShare: 1,
        energyMicRaw: 0.99,
        energyMic: 0.99,
        echoOfCall: 0,
        speaking: {},
    }));
    const transcript = rows.map(({ startSec, endSec, text, label }) => ({ speaker: label, startSec, endSec, text }));
    const engine = MeetingEngine.named("automatic");
    const run = (source: MeetingRecord, seated: boolean) => {
        const record = structuredClone(source);
        record.seats = seated ? { room: [person], remote: [] } : undefined;
        const changes = engine.plan({
            record,
            meeting: { ...meeting, participants: record.participants, transcript },
            measuredLines: rows,
            evidence: {
                speaking: [],
                segments: rows.map((r) => ({ channel: "mic" as const, startSec: r.startSec, endSec: r.endSec })),
                files: [],
                selfName: person,
            },
            labels: seated
                ? rows.map((r) => ({
                      index: r.index,
                      labeler: "seat" as const,
                      reason: "seat-of-one" as const,
                      seat: "mic" as const,
                      score: 0.95,
                      person,
                  }))
                : [],
            rules: ["speakers", "evidence"],
            now,
            sourceWords: [],
            questionBudget: 5,
            dictionary: { abbrExpansion: "every", entries: [] },
        });
        applySuggestionChanges(record, changes);
        return record;
    };
    const pending = (record: MeetingRecord) => record.items.filter((item) => item.status === "suggested");
    const counts = (record: MeetingRecord) =>
        pending(record).map((item) => [
            item.kind,
            "fromSec" in item && item.fromSec,
            item.kind === "speaker-range" && item.speaker,
        ]);
    const no = run(saved, false);
    const yes = run(no, true);
    expect(counts(yes)).toEqual(counts(run(saved, true)));
    expect(counts(no)).not.toEqual(counts(yes));
    const undone = run(yes, false);
    expect(counts(undone)).toEqual(counts(no));
    expect(new Set(undone.items.map((row) => row.id)).size).toBe(undone.items.length);
    const twice = run(run(undone, true), false);
    expect(twice.items).toHaveLength(undone.items.length);
    expect(counts(twice)).toEqual(counts(no));
    const corrected = structuredClone(no);
    const row = corrected.items.find((item) => item.kind === "speaker-range")!;
    row.status = "confirmed";
    row.decision = { token: "kept", previous: { status: "suggested" }, actor: { kind: "listen" } };
    expect(run(corrected, true).items.find((item) => item.id === row.id)).toEqual(row);
});

test("automatic recognizes current call activity without a recorder account and marks a carried name as a guess", async () => {
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { meetingsConfigSchema } = await import("@genesiscz/utils/meetings/config");
    const { correctTranscript } = await import("./transcript-corrections");
    const now = "2026-03-01T10:00:00Z";
    const person = "Birch Example",
        rival = "Willow Example";
    const record = meetingRecordSchema.parse({
        id: "test",
        title: "Example",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [person, rival].map((name) => ({ name, from: ["platform-roster"] })),
    });
    const measuredLines: LineEvidence[] = [0, 5, 10, 15, 20].map((startSec, index) => ({
        index,
        startSec,
        endSec: startSec + 4,
        text: "The catalog is on this page.",
        label: person,
        speaking: { [person]: 2 },
        speakingUnknown: index === 1,
        liveName: index === 2 ? rival : person,
        energyMic: 0.02,
        micShare: 0,
        energyMicRaw: 0.02,
        ...(index === 4 ? { muted: [person] } : {}),
    }));
    const transcript = measuredLines.map((row) => ({
        speaker: row.label,
        startSec: row.startSec,
        endSec: row.endSec,
        text: row.text,
    }));
    const inputs: SuggestInputs = {
        record,
        meeting: {
            sourceMeetingId: "fixture",
            title: "Call",
            participants: record.participants,
            transcript,
            speakers: [],
            folders: [],
            start: now,
        },
        measuredLines,
        rules: ["evidence"],
        now,
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        evidence: { segments: [], speaking: [], files: [] },
        hearings: measuredLines.map((row) => ({
            index: row.index,
            fromSec: row.startSec,
            toSec: row.endSec,
            group: "a".repeat(64),
            samples: 48000,
            seconds: 60,
            share: 1,
            digest: String(row.index).repeat(64),
            kind: row.index === 3 ? "overlap" : "single",
            verified: true,
            side: "call",
        })),
    };
    const plan = (mode: "legacy" | "guarded" | "automatic" | "three-pass", data = inputs) => {
        const proposed = structuredClone(data.record);
        applySuggestionChanges(proposed, MeetingEngine.named(mode).plan(data));
        return proposed;
    };
    const read = (record: typeof inputs.record) =>
        correctTranscript({
            record,
            transcript,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            withSuggested: true,
        }).entries;
    expect(plan("legacy").items).toEqual(plan("guarded").items);
    const proposed = plan("automatic");
    const rows = read(proposed);
    expect(rows[0]).toMatchObject({ speaker: person, band: "applied" });
    expect(rows.slice(1).every((row) => row.band === "guess" || row.band === "open")).toBe(true);
    expect(read(plan("three-pass"))).toEqual(rows);
    const stale = plan("automatic", {
        ...inputs,
        record: proposed,
        measuredLines: measuredLines.map((row) => ({ ...row, speakingUnknown: true })),
    });
    expect(read(stale).every((row) => row.band !== "applied")).toBe(true);
    const unverified = plan("automatic", {
        ...inputs,
        hearings: inputs.hearings!.map((row) => ({ ...row, verified: false })),
    });
    expect(read(unverified)[0]?.band).not.toBe("applied");
    for (const mode of ["automatic", "three-pass"] as const) {
        const conflict = plan(mode, {
            ...inputs,
            measuredLines: measuredLines.map((row) => ({ ...row, energyMicRaw: 0.63 })),
            hearings: inputs.hearings!.map((row) => ({ ...row, opposite: "speech", kind: "single" })),
        });
        expect(read(conflict)[0]?.band).not.toBe("applied");
        expect(read(plan(mode, { ...inputs, record: conflict }))[0]?.band).toBe("applied");
    }

    const withdrawn = plan("automatic", { ...inputs, record: proposed, hearings: [] });
    expect(read(withdrawn)[0]?.band).not.toBe("applied");
    const restored = plan("automatic", { ...inputs, record: withdrawn });
    expect(read(restored)[0]).toMatchObject({ speaker: person, band: "applied" });

    // Each range keeps the voice that speaks most of its line, and whom the ear-named lines give that voice.
    const { earNamedVoices } = await import("./engine/learning/heard-voice");
    const main = (share: number) => ({ group: "a".repeat(64), share, seconds: 4 * share });
    const heard = inputs.hearings!.map((row) => ({ ...row, main: main(row.index === 2 ? 0.5 : 1) }));
    const assignment = (id: string, fromSec: number, named: string) => ({
        id,
        label: person,
        fromSec,
        toSec: fromSec,
        person: named,
        at: now,
    });
    const byEar = (assignments: ReturnType<typeof assignment>[], hearings = heard) => [
        ...earNamedVoices({ assignments, hearings, transcript, merges: [] }).values(),
    ];
    expect(byEar([assignment("s1", 0, rival)])).toEqual([rival]);
    expect(byEar([assignment("s1", 0, rival), assignment("s2", 5, person)])).toEqual([]);
    // The line at 10 s has no main voice, so its name is no vote.
    expect(byEar([assignment("s1", 0, rival), assignment("s2", 10, person)])).toEqual([rival]);
    // A named line that sounds nothing like its voice says who speaks on the line, not whose voice it is.
    const sounding = (nearness: number) => heard.map((row) => ({ ...row, main: { ...row.main, nearness } }));
    expect(byEar([assignment("s1", 0, rival)], sounding(0.45))).toEqual([rival]);
    expect(byEar([assignment("s1", 0, rival)], sounding(0.3))).toEqual([]);
    const withVoice = plan("automatic", { ...inputs, hearings: heard.map((row) => ({ ...row, earNamed: rival })) });
    const voices = withVoice.items.map((item) => [item.evidence?.transcriptLine, item.evidence?.heardVoice]);
    expect(voices).toContainEqual([0, { group: "a".repeat(16), earNamed: rival }]);
    expect(voices.find(([line]) => line === 2)?.[1]).toBeUndefined();
    // A later pass that hears no main voice on the line takes the old one away: an answer would teach its sample.
    const rechecked = plan("automatic", { ...inputs, record: withVoice });
    expect(rechecked.items.map((item) => item.evidence?.heardVoice).filter(Boolean)).toEqual([]);
});

test("a recurring call voice needs independent current anchors and a fresh compatible line", async () => {
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { modes, substitute } = await import("./engine/modes");
    const { meetingsConfigSchema } = await import("@genesiscz/utils/meetings/config");
    const { correctTranscript } = await import("./transcript-corrections");
    const now = "2026-03-01T10:00:00Z";
    const person = "Birch Example",
        rival = "Willow Example";
    const record = meetingRecordSchema.parse({
        id: "test",
        title: "Example",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [person, rival].map((name) => ({ name, from: ["platform-roster"] })),
    });
    const measuredLines = Array.from(
        { length: 12 },
        (_, index): LineEvidence => ({
            index,
            startSec: index * 10,
            endSec: index * 10 + 5,
            label: person,
            text: "The next page is ready.",
            micShare: 0.01,
            energyMic: 0.01,
            energyMicRaw: 0.01,
            liveName: person,
            speaking: index < 8 ? { [person]: 2 } : {},
            speakingUnknown: index >= 8,
        })
    );
    const transcript = measuredLines.map((l) => ({
        speaker: l.label,
        text: l.text,
        startSec: l.startSec,
        endSec: l.endSec,
    }));
    const inputs: SuggestInputs = {
        record,
        now,
        measuredLines,
        rules: ["evidence"],
        sourceWords: [],
        meeting: {
            sourceMeetingId: "test",
            title: "Example",
            start: now,
            speakers: [],
            participants: record.participants,
            folders: [],
            transcript,
        },
        dictionary: { abbrExpansion: "every", entries: [] },
        evidence: { segments: [], files: [], speaking: [] },
        hearings: measuredLines.map((line) => ({
            index: line.index,
            fromSec: line.startSec,
            toSec: line.endSec,
            group: "a".repeat(64),
            samples: 48000,
            seconds: 50,
            share: 0.6,
            digest: "e".repeat(64),
            kind: "single",
            side: "call",
            verified: true,
            opposite: "clear",
        })),
    };
    const plan = (data: SuggestInputs, mode = modes.automatic) => {
        const proposed = structuredClone(data.record);
        applySuggestionChanges(proposed, new MeetingEngine(mode).plan(data));
        const rows = correctTranscript({
            record: proposed,
            transcript,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            withSuggested: true,
        }).entries;
        return { proposed, rows };
    };
    expect(
        plan(inputs, substitute(modes.automatic, { operation: "assign", adapter: "corroborated" })).rows[8]?.band
    ).not.toBe("applied");
    const saved = plan(inputs);
    expect(saved.rows[8]).toMatchObject({ band: "applied", speaker: person });
    expect(plan(inputs, modes["three-pass"]).rows).toEqual(saved.rows);
    expect(plan({ ...inputs, record: saved.proposed }).rows).toEqual(saved.rows);
    // The same provider name and anonymous cluster may span the arrival of another remote speaker.
    // Earlier observations on a one-person call cannot identify the later guest.
    const arrival = { ...record, seats: { room: [], remote: [{ name: person }, { name: rival, fromSec: 80 }] } };
    expect(plan({ ...inputs, record: arrival }).rows[8]?.band).not.toBe("applied");
    expect(plan({ ...inputs, record: arrival }).rows[0]).toMatchObject({ band: "applied", speaker: person });
    const guest = "Cedar Example";
    const rotation = {
        ...record,
        participants: [...record.participants, { name: guest, from: ["platform-roster" as const] }],
        seats: { room: [], remote: [{ name: person }, { name: rival, toSec: 80 }, { name: guest, fromSec: 80 }] },
    };
    expect(plan({ ...inputs, record: rotation }).rows[8]?.band).not.toBe("applied");
    const rivalLine = { liveName: rival, label: rival, speaking: { [rival]: 1 }, speakingUnknown: false };
    const disputed = measuredLines.map((line) => (line.index === 11 ? { ...line, ...rivalLine } : line));
    expect(plan({ ...inputs, measuredLines: disputed }).rows[8]?.band).not.toBe("applied");
    expect(plan({ ...inputs, record: saved.proposed, measuredLines: disputed }).rows[8]?.band).not.toBe("applied");
    expect(
        plan({ ...inputs, measuredLines: measuredLines.map((l) => ({ ...l, speakingUnknown: true })) }).rows[8]?.band
    ).not.toBe("applied");
    for (const patch of [
        { liveName: rival },
        { muted: [person] },
        { tie: true },
        { micShare: 0.9 },
        { speaking: { [rival]: 1 } },
    ]) {
        const rows = measuredLines.map((l) => (l.index === 8 ? { ...l, ...patch } : l));
        expect(plan({ ...inputs, measuredLines: rows }).rows[8]?.band).not.toBe("applied");
    }
    for (const patch of [
        { kind: "overlap" },
        { kind: "multiple" },
        { opposite: "speech" },
        { opposite: undefined },
        { verified: false },
        { samples: 1000 },
        { fromSec: 81 },
        { group: "other" },
    ] as const) {
        const hearings = inputs.hearings!.map((h) => (h.index === 8 ? { ...h, ...patch } : h));
        expect(plan({ ...inputs, hearings }).rows[8]?.band).not.toBe("applied");
    }
    // Rows the judge holds for a channel conflict anchor no recurring voice.
    const heldLines = measuredLines.map((l) => (l.index < 8 ? { ...l, energyMicRaw: 0.9 } : l));
    const heldHearings = inputs.hearings!.map((h) => (h.index < 8 ? { ...h, opposite: "speech" as const } : h));
    expect(plan({ ...inputs, measuredLines: heldLines, hearings: heldHearings }).rows[8]?.band).not.toBe("applied");
    const hinted = structuredClone(saved.proposed);
    for (const item of hinted.items) {
        if (item.kind === "speaker-range" && item.status === "suggested") {
            item.evidence = { ...item.evidence, repeatedLabel: { rows: [] } };
        }
    }
    const replanned = plan({ ...inputs, record: hinted, rules: ["speakers"] }).proposed.items;
    expect(replanned.some((item) => item.kind === "speaker-range" && item.evidence?.repeatedLabel)).toBe(false);
});

test("contrasting room voices can restore an optional source guess, never a speaker decision", async () => {
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { modes, substitute } = await import("./engine/modes");
    const { meetingsConfigSchema } = await import("@genesiscz/utils/meetings/config");
    const { correctTranscript } = await import("./transcript-corrections");
    const now = "2026-03-01T10:00:00Z";
    const names = ["Avery Local", "Birch Example"];
    const record = meetingRecordSchema.parse({
        id: "room",
        title: "Room",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: names.map((name) => ({ name, self: name === names[0], from: ["wisprflow"] })),
        // Somebody is remote: with nobody remote the room rule itself keeps the source label as a guess.
        seats: { room: names, remote: [{ name: "Cedar Example" }] },
    });
    const measuredLines = Array.from(
        { length: 24 },
        (_, index): LineEvidence => ({
            index,
            startSec: index * 6,
            endSec: index * 6 + 4,
            label: names[index % 2]!,
            text: "The next page has the list.",
            micShare: 1,
            energyMic: 1,
            energyMicRaw: 1,
            echoOfCall: 0,
            speaking: {},
            speakingUnknown: true,
        })
    );
    const transcript = measuredLines.map(({ label, startSec, endSec, text }) => ({
        speaker: label,
        startSec,
        endSec,
        text,
    }));
    const data: SuggestInputs = {
        record,
        now,
        measuredLines,
        rules: ["evidence"],
        sourceWords: [],
        meeting: {
            sourceMeetingId: "fixture",
            title: record.title,
            start: now,
            transcript,
            participants: record.participants,
            speakers: [],
            folders: [],
        },
        evidence: { speaking: [], segments: [], files: [] },
        dictionary: { abbrExpansion: "every", entries: [] },
        hearings: measuredLines.map((l) => ({
            index: l.index,
            fromSec: l.startSec,
            toSec: l.endSec,
            side: "mic",
            verified: true,
            opposite: "clear",
            kind: "single",
            group: (l.index % 2 ? "a" : "b").repeat(64),
            samples: 48000,
            seconds: 40,
            share: 0.5,
            digest: String(l.index).padStart(64, "0"),
        })),
    };
    const plan = (input: SuggestInputs, mode = modes.automatic) => {
        const proposed = structuredClone(input.record);
        applySuggestionChanges(proposed, new MeetingEngine(mode).plan(input));
        return meetingRecordSchema.parse(SafeJSON.parse(SafeJSON.stringify(proposed)));
    };
    const read = (
        saved: MeetingRecord,
        { withSuggested = true, source = transcript }: { withSuggested?: boolean; source?: typeof transcript } = {}
    ) =>
        correctTranscript({
            transcript: source,
            record: saved,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            withSuggested,
            applyAbove: 0,
        });
    const baseline = plan(data, substitute(modes.automatic, { operation: "review", adapter: "focused" }));
    const after = plan(data);
    expect(after.items.map((x) => [x.kind, x.id, x.confidence, x.kind === "speaker-range" && x.speaker])).toEqual(
        baseline.items.map((x) => [x.kind, x.id, x.confidence, x.kind === "speaker-range" && x.speaker])
    );
    const out = read(after);
    const changed = out.entries.findIndex((r) => r.speakerReviewOnly && r.guess);
    expect(changed).toBeGreaterThanOrEqual(0);
    const name = names[changed % 2]!;
    expect(out.entries[changed]).toMatchObject({
        band: "guess",
        speaker: `[${name}: 65 %]`,
        suggestedSpeaker: name,
        confidence: 0.65,
    });
    expect(out.speakers).toEqual(read(baseline).speakers);
    expect(read(after, { withSuggested: false })).toEqual(read(baseline, { withSuggested: false }));
    expect(read(plan(data, modes["three-pass"]))).toEqual(out);
    expect(read(plan({ ...data, record: after }))).toEqual(out);
    const noGuess = (r: MeetingRecord) => expect(read(r).entries[changed]?.suggestedSpeaker).toBeUndefined();
    noGuess({ ...after, seats: undefined });
    const question = out.entries.find((row) => row.questioned);
    expect(question?.guess).not.toBe(true);
    const promise = "I will send the link.";
    const revised = transcript.map((r, i) => (i === changed ? { ...r, text: promise } : r));
    const consequential = plan({
        ...data,
        meeting: { ...data.meeting, transcript: revised },
        measuredLines: measuredLines.map((l, i) => (i === changed ? { ...l, text: promise } : l)),
    });
    expect(read(consequential, { source: revised }).entries[changed]?.guess).not.toBe(true);
    noGuess(plan({ ...data, record: after, hearings: [] }));
    noGuess(plan({ ...data, record: after }, substitute(modes.automatic, { operation: "review", adapter: "focused" })));
    expect(
        read(after, {
            source: transcript.map((r, i) => (i === changed ? { ...r, text: "Edited." } : r)),
        }).entries[changed]?.guess
    ).not.toBe(true);
    for (const patch of [
        { verified: false },
        { group: "new" },
        { kind: "overlap" },
        { opposite: "speech" },
        { samples: 8000 },
        { fromSec: -1 },
    ] as const) {
        noGuess(plan({ ...data, hearings: data.hearings!.map((h) => (h.index === changed ? { ...h, ...patch } : h)) }));
    }
    noGuess(plan({ ...data, hearings: data.hearings!.map((h) => ({ ...h, group: "all" })) }));
    noGuess(plan({ ...data, hearings: data.hearings!.slice(0, 16) }));
});

test("a declared pair can challenge a coarse channel tag without learning or applying the guess", async () => {
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { modes, substitute } = await import("./engine/modes");
    const { meetingsConfigSchema } = await import("@genesiscz/utils/meetings/config");
    const { correctTranscript } = await import("./transcript-corrections");
    const now = "2026-03-01T10:00:00Z";
    const local = "Avery Local",
        remote = "Blake Remote";
    const record = meetingRecordSchema.parse({
        id: "pair",
        title: "Pair",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [local, remote].map((name) => ({ name, self: name === local, from: ["platform-roster"] })),
        seats: { room: [local], remote: [{ name: remote }] },
    });
    const measuredLines = Array.from({ length: 20 }, (_, index): LineEvidence => {
        const mic = index % 2 === 0;
        const level = mic ? 0.98 : 0.02;
        return {
            index,
            startSec: index * 5,
            endSec: index * 5 + 4,
            text: "The catalog has a few more names.",
            label: mic ? local : remote,
            micShare: index === 18 ? 0 : level,
            energyMic: level,
            energyMicRaw: level,
            echoOfCall: 0,
            speaking: index < 16 ? { [mic ? local : remote]: 4 } : {},
            liveName: !mic && index < 16 ? remote : undefined,
            speakingUnknown: index >= 16,
        };
    });
    const transcript = measuredLines.map((l) => ({
        speaker: l.label,
        startSec: l.startSec,
        endSec: l.endSec,
        text: l.text,
    }));
    const readings = measuredLines.map((l): import("./engine/input/RecordingObservations").Hearing => ({
        index: l.index,
        fromSec: l.startSec,
        toSec: l.endSec,
        kind: "single",
        side: l.index % 2 === 0 ? "mic" : "call",
        group: (l.index % 2 === 0 ? "a" : "b").repeat(64),
        verified: true,
        opposite: "clear",
        samples: 48000,
        seconds: 50,
        share: 0.92,
        digest: "c".repeat(64),
    }));
    const data: SuggestInputs = {
        record,
        now,
        meeting: {
            sourceMeetingId: "fixture",
            title: "Call",
            start: now,
            transcript,
            participants: record.participants,
            speakers: [],
            folders: [],
        },
        rules: ["evidence"],
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        evidence: { speaking: [], segments: [], files: [] },
        measuredLines,
        hearings: readings.filter((x) => x.index !== 18),
        channelAlternatives: new Map([[18, readings[18]!]]),
    };
    const run = (inputs: SuggestInputs, mode = modes.automatic) => {
        const proposed = structuredClone(inputs.record);
        applySuggestionChanges(proposed, new MeetingEngine(mode).plan(inputs));
        const rows = correctTranscript({
            record: proposed,
            transcript,
            config: meetingsConfigSchema.parse({}),
            withSuggested: true,
            format: "json",
            applyAbove: 0,
        }).entries;
        return { proposed, rows };
    };
    const saved = run(data);
    expect(saved.rows[18]).toMatchObject({ band: "guess", suggestedSpeaker: local, speakerReviewOnly: true });
    expect(saved.rows[19]).toMatchObject({ band: "applied", speaker: remote });
    // The local account may keep a second active icon beside the remote person's.
    // Require a physically silent microphone and positive agreement on the other channel.
    const dual = measuredLines.map((l) =>
        l.index === 19 ? { ...l, liveName: remote, speakingUnknown: false, speaking: { [remote]: 4, [local]: 1 } } : l
    );
    expect(run({ ...data, measuredLines: dual }).rows[19]).toMatchObject({ band: "applied", speaker: remote });
    // The segment can be tagged as the recorder even while the recorder's microphone is silent.
    const tagged = { ...data, measuredLines: dual.map((l) => (l.index === 19 ? { ...l, liveName: local } : l)) };
    expect(
        run(tagged, substitute(modes.automatic, { operation: "assign", adapter: "declared" })).rows[19]?.band
    ).not.toBe("applied");
    const seen = run(tagged);
    expect(seen.rows[19]).toMatchObject({ band: "applied", speaker: remote });
    for (const patch of [
        { liveName: "Extra Guest" },
        { speakingUnknown: true },
        { speaking: { [local]: 1 } },
        { muted: [remote] },
        { energyMicRaw: 0.19 },
        { energyMic: 0.19 },
        { tie: true },
    ]) {
        const changed = tagged.measuredLines.map((l) => (l.index === 19 ? { ...l, ...patch } : l));
        expect(run({ ...tagged, record: seen.proposed, measuredLines: changed }).rows[19]?.band).not.toBe("applied");
    }
    const interrupted = data.hearings!.map((h) => (h.index === 19 ? { ...h, opposite: "speech" as const } : h));
    expect(run({ ...tagged, hearings: interrupted }).rows[19]?.band).not.toBe("applied");
    expect(run({ ...data, measuredLines: dual, hearings: interrupted }).rows[19]?.band).not.toBe("applied");
    const outsider = dual.map((l) => (l.index === 19 ? { ...l, speaking: { [remote]: 4, "Other Guest": 1 } } : l));
    expect(run({ ...data, measuredLines: outsider }).rows[19]?.band).not.toBe("applied");
    expect(run(data, modes["three-pass"]).rows).toEqual(saved.rows);
    expect(run({ ...data, record: saved.proposed }).rows).toEqual(saved.rows);
    expect(
        run(data, substitute(modes.automatic, { operation: "assign", adapter: "recurring" })).rows[18]?.suggestedSpeaker
    ).not.toBe(local);
    expect(
        run({ ...data, channelAlternatives: undefined, record: saved.proposed }).rows[18]?.suggestedSpeaker
    ).not.toBe(local);
    for (const patch of [
        { verified: false },
        { kind: "overlap" },
        { opposite: "speech" },
        { fromSec: 91 },
        { side: "call" },
        { group: "c".repeat(64) },
    ] as const) {
        expect(
            run({ ...data, channelAlternatives: new Map([[18, { ...readings[18]!, ...patch }]]) }).rows[18]
                ?.suggestedSpeaker
        ).not.toBe(local);
    }
    const short = { ...data, hearings: data.hearings!.slice(2) };
    expect(run(short).rows[18]?.suggestedSpeaker).not.toBe(local);
    expect(run(short).rows[19]?.band).not.toBe("applied");
    for (const patch of [{ muted: [remote] }, { liveName: local }, { speaking: { [local]: 1 } }, { tie: true }]) {
        const changed = measuredLines.map((row) => (row.index === 19 ? { ...row, ...patch } : row));
        expect(run({ ...data, measuredLines: changed }).rows[19]?.band).not.toBe("applied");
    }
});

test("a missing recorder account requires opposing observed voices and current activity on each mic line", async () => {
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { correctTranscript } = await import("./transcript-corrections");
    const { meetingsConfigSchema } = await import("@genesiscz/utils/meetings/config");
    const now = "2026-03-01T10:00:00Z";
    const local = "Larch Example",
        other = "Pine Example";
    const record = meetingRecordSchema.parse({
        id: "pair",
        title: "Conversation",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [local, other].map((name) => ({ name, from: ["platform-roster"] })),
    });
    const measuredLines: LineEvidence[] = Array.from({ length: 24 }, (_, index) => {
        const mic = index % 2 === 0;
        const level = mic ? 0.99 : 0.01;
        return {
            index,
            startSec: index * 5,
            endSec: index * 5 + 4,
            text: "Here is the packet.",
            label: "Voice",
            micShare: level,
            energyMic: level,
            energyMicRaw: level,
            echoOfCall: 0,
            speaking: { [mic ? local : other]: 3 },
            speakingUnknown: index === 22,
        };
    });
    const transcript = measuredLines.map(({ label, startSec, endSec, text }) => ({
        speaker: label,
        startSec,
        endSec,
        text,
    }));
    const data: SuggestInputs = {
        record,
        now,
        measuredLines,
        sourceWords: [],
        dictionary: { abbrExpansion: "every", entries: [] },
        meeting: {
            sourceMeetingId: "pair",
            title: "Pair",
            start: now,
            participants: record.participants,
            transcript,
            speakers: [],
            folders: [],
        },
        evidence: { segments: [], speaking: [], files: [] },
        rules: ["evidence"],
        hearings: measuredLines.map(({ index, startSec, endSec }) => ({
            index,
            fromSec: startSec,
            toSec: endSec,
            group: index % 2 ? "remote" : "local",
            side: index % 2 ? "call" : "mic",
            verified: true,
            samples: 48000,
            seconds: 60,
            share: 0.91,
            digest: "a".repeat(64),
            kind: "single",
            opposite: "clear",
        })),
    };
    const plan = (patch: Partial<SuggestInputs> = {}, mode: "automatic" | "legacy" = "automatic") => {
        const request = { ...data, ...patch };
        const after = structuredClone(request.record);
        applySuggestionChanges(after, MeetingEngine.named(mode).plan(request));
        const rows = correctTranscript({
            record: after,
            transcript,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            withSuggested: true,
        }).entries;
        return { after, rows, local: rows.filter((r) => r.speaker === local && r.band === "applied").length };
    };
    const first = plan();
    expect(first.local).toBe(11);
    expect(first.rows[22]?.band).not.toBe("applied");
    expect(first.after.seats).toBeUndefined();
    expect(first.after.participants.some((person) => person.self)).toBeFalse();
    expect(plan({}, "legacy").local).toBe(0);
    expect(plan({ hearings: data.hearings!.map((h) => ({ ...h, opposite: undefined })) }).local).toBe(0);
    expect(
        plan({ hearings: data.hearings!.map((h) => (h.index === 0 ? { ...h, opposite: "speech" } : h)) }).local
    ).toBe(10);
    expect(plan({ hearings: data.hearings!.filter((h) => h.side === "mic") }).local).toBe(0);
    expect(
        plan({
            record: { ...record, participants: [...record.participants, { name: "Guest Example", from: ["user"] }] },
        }).local
    ).toBe(0);
    expect(plan({ measuredLines: measuredLines.map((line) => ({ ...line, speaking: { [local]: 1 } })) }).local).toBe(0);
    expect(
        plan({ record: first.after, measuredLines: measuredLines.map((line) => ({ ...line, speakingUnknown: true })) })
            .local
    ).toBe(0);

    // Two consecutive lines of one finding make one range. A line address would hide the second from the guard.
    const doubled = measuredLines.map((line) => {
        const mic = Math.floor(line.index / 2) % 2 === 0;
        const level = mic ? 0.99 : 0.01;
        return {
            ...line,
            micShare: level,
            energyMic: level,
            energyMicRaw: level,
            speaking: { [mic ? local : other]: 3 },
        };
    });
    const paired = plan({
        measuredLines: doubled,
        hearings: data.hearings!.map((h) => {
            const mic = Math.floor(h.index / 2) % 2 === 0;
            return { ...h, group: mic ? "local" : "remote", side: mic ? "mic" : "call" };
        }),
    });
    const merged = paired.after.items.filter(
        (item) => item.kind === "speaker-range" && !!item.evidence?.callActivity && Number(item.evidence.lines) > 1
    );
    expect(merged.length).toBeGreaterThan(0);
    expect(merged.map((item) => item.evidence?.transcriptLine)).toEqual(merged.map(() => undefined));
});

test("a passage with speech on the other channel is not a current call attribution", async () => {
    const { CallActivity } = await import("./engine/evidence/CallActivity");
    const line = { index: 0, startSec: 0, endSec: 2, label: "Sam Example", speaking: { "Sam Example": 2 } };
    const speakers = {
        assessment: { ignored: new Set<number>() },
        eligibility: new Map([
            [0, { choices: ["Sam Example"], channel: { side: "call", source: "both", strong: true } }],
        ]),
        isRoomDevice: () => false,
    };
    const record = { participants: [{ name: "Sam Example" }] };
    const hearing = {
        index: 0,
        verified: true,
        fromSec: 0,
        toSec: 2,
        side: "call",
        kind: "single",
        samples: 32000,
        group: "remote",
    };
    const activity = (opposite: "clear" | "speech") =>
        new CallActivity({
            record: record as unknown as MeetingRecord,
            speakers: speakers as unknown as LineSpeakers,
            hearings: [{ ...hearing, opposite }] as unknown as NonNullable<SuggestInputs["hearings"]>,
        }).evaluate(line as unknown as LineEvidence)?.activity;

    expect(activity("clear")).toBe("current");
    expect(activity("speech")).not.toBe("current");
});

test("a retained automatic range keeps its seat stamp after it is reactivated", async () => {
    const { OccupancyDraft } = await import("./engine/evidence/OccupancyDraft");
    const item = meetingItemSchema.parse({
        id: "i1",
        kind: "speaker-range",
        status: "rejected",
        suggestedAt: "2026-03-01T10:00:00Z",
        rules: [],
        fromSec: 0,
        toSec: 2,
        label: "Voice",
        evidence: { automaticSeats: "earlier", retired: "speaker-eligibility" },
    });
    const record = { items: [item], seats: { room: [], remote: [] } } as unknown as MeetingRecord;
    const draft = new OccupancyDraft(record);
    item.status = "suggested";
    item.evidence = {};
    draft.finish();

    expect(typeof item.evidence.automaticSeats).toBe("string");
    expect(item.evidence.automaticSeats).not.toBe("earlier");
});

test("automatic counts a physical reading once and requires a measured voice rival", async () => {
    const { assignments } = await import("./engine/evidence/registry");
    const { MeetingRule } = await import("@genesiscz/utils/meetings/rules");
    const levels = {
        kind: "speaker-range",
        label: "Channel",
        status: "suggested",
        fromSec: 0,
        toSec: 0,
        speaker: "River Example",
        rules: [MeetingRule.Channel],
        confidence: 0.6,
    } as const;
    const one = { ...levels, rules: [MeetingRule.Channel] };
    const energy = { ...one, rules: [MeetingRule.Energy], confidence: 0.55 };
    const platform = { ...energy, rules: [MeetingRule.SpeakingIndicator] };
    const voice = { ...energy, rules: [MeetingRule.VoiceEmbedding], evidence: { score: 0.55, next: { score: 0.49 } } };
    const legacy = assignments.create("legacy").agreement;
    const automatic = assignments.create("corroborated").agreement;
    expect(legacy.combine(one, energy).confidence).toBe(0.82);
    const scoredSeat = { ...one, evidence: { score: 0.55 } };
    expect(automatic.combine(scoredSeat, voice).evidence).toMatchObject({ score: 0.55 });
    expect(automatic.combine(scoredSeat, voice).evidence?.next).toBeUndefined();
    expect(automatic.combine(one, voice).evidence).toMatchObject({ score: 0.55, next: { score: 0.49 } });
    expect(automatic.combine(one, energy).confidence).toBe(0.6);
    expect(automatic.combine({ ...one, confidence: 0.98 }, energy).confidence).toBe(0.95);
    expect(
        automatic.combine(one, { ...energy, rules: [MeetingRule.Attendance], evidence: { labeler: "seat" } }).confidence
    ).toBe(0.6);
    expect(automatic.combine(one, platform).confidence).toBe(0.82);
    expect(automatic.combine(one, platform, { mode: "off" }).confidence).toBe(0.6);
    expect(automatic.combine(one, voice).confidence).toBe(0.6);
    expect(automatic.combine(one, { ...voice, evidence: { score: 0.55 } }).confidence).toBe(0.6);
    expect(automatic.combine(one, { ...voice, evidence: { score: 0.55, next: { score: 0.31 } } }).confidence).toBe(
        0.82
    );
    const review = { ...one, evidence: { reviewOnly: true } };
    const unsupported = { ...voice, evidence: { reason: "named", score: 0.92 } };
    expect(automatic.combine(review, unsupported).evidence?.reviewOnly).toBe(true);
    expect(
        automatic.combine(review, {
            ...voice,
            confidence: 0.92,
            evidence: { reason: "named", score: 0.92, next: { score: 0.45 } },
        }).evidence?.reviewOnly
    ).toBe(false);
    const combined = automatic.combine(one, platform);
    expect(automatic.combine(combined, energy).confidence).toBe(0.82);
    const seat = { ...energy, evidence: { labeler: "seat", reason: "seat-of-one", score: 0.55 } };
    expect(automatic.combine(seat, one).confidence).toBe(0.55);
    expect(automatic.combine(one, seat).confidence).toBe(0.55);

    const alone = { ...energy, confidence: 0.95, evidence: { labeler: "seat", reason: "seat-of-one" } };
    const secondVoice = { ...energy, confidence: 0.7, rules: [MeetingRule.Channel, MeetingRule.LocalVoice] };
    expect(new LegacyAgreement().combine(alone, secondVoice).confidence).toBe(0.7);
    expect(new LegacyAgreement().combine(secondVoice, alone).confidence).toBe(0.7);
    // The default mode scores two ranges in a branch of its own.
    expect(automatic.combine(alone, secondVoice).confidence).toBe(0.7);
    expect(automatic.combine(secondVoice, alone).confidence).toBe(0.7);
});

test("the selected term adapter needs a declared and observed acronym, and a rival spelling suppresses the proposal", async () => {
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { modes, substitute } = await import("./engine/modes");
    const { correctTranscript } = await import("./transcript-corrections");
    const { meetingsConfigSchema } = await import("@genesiscz/utils/meetings/config");
    const start = "2026-02-02T10:00:00.000Z";
    const original = meetingRecordSchema.parse({
        id: "fixture",
        title: "Test",
        start,
        createdAt: start,
        createdBy: "new",
    });
    const text = "Do komentu. Feature next je test. Pak merge questy a VQD. VQD.";
    const make = (rest: string, glossary: string[]): SuggestInputs => ({
        record: structuredClone(original),
        now: start,
        meeting: {
            sourceMeetingId: "test",
            title: "Test",
            start,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [text, rest].map((line, i) => ({
                text: line,
                speaker: "Channel",
                startSec: 2 * i,
                endSec: 2 * i + 2,
            })),
        },
        rules: ["terms"],
        sourceWords: [],
        dictionary: { abbrExpansion: "every", entries: glossary.map((value) => ({ type: "term", value })) },
    });
    const known = ["comments", "Next.js", "merge request", "VQT"];
    const input = make("VQT.", known);
    const terms = (engine: InstanceType<typeof MeetingEngine>, source = input) =>
        engine.plan(source).fresh.filter((item) => item.kind === "term");
    const noGlossary = make("No independent mention.", []);
    const globalWords = { ...noGlossary, sourceWords: known.map((value) => ({ value })) };
    const legacy = MeetingEngine.named("legacy");
    expect(terms(legacy, globalWords).some((item) => item.heard === "komentu")).toBeFalse();
    expect(terms(legacy, globalWords)).toContainEqual(
        expect.objectContaining({ heard: "merge questy", proposed: "merge requesty" })
    );
    const repeated = { ...make("We also use comments.", []), sourceWords: globalWords.sourceWords };
    expect(terms(legacy, repeated).some((item) => item.heard === "komentu")).toBeTrue();
    const control = terms(MeetingEngine.named("legacy"));
    expect(control.some((item) => item.heard === "komentu")).toBe(true);
    const alternate = new MeetingEngine(substitute(modes.automatic, { operation: "terms", adapter: "legacy" }));
    expect(terms(alternate)).toEqual(control);
    for (const mode of ["automatic", "three-pass"] as const) {
        const engine = MeetingEngine.named(mode);
        const facts = terms(engine);
        expect(facts.some((item) => item.heard === "komentu" || item.heard === "next je")).toBe(false);
        expect(facts).toContainEqual(expect.objectContaining({ heard: "merge questy", proposed: "merge requesty" }));
        expect(facts).toContainEqual(expect.objectContaining({ heard: "VQD", proposed: "VQT", confidence: 0.8 }));
        const absent = make("VXX.", known);
        const competing = make("VQT. VQK.", [...known, "VQK"]);
        const kept = make("VQT.", known);
        kept.dictionary.entries.push({ type: "keep", value: "VQD" });
        // With some acronym declared, VQT is still only heard in the meeting: frequency alone corrects nothing.
        const observed = make("VQT. VQT. VQT.", ["XRZ"]);
        for (const blocked of [absent, competing, kept, make("VQT. VQT. VQT.", []), observed]) {
            expect(terms(engine, blocked).some((item) => item.heard === "VQD" && item.proposed)).toBe(false);
        }
        const record = structuredClone(original);
        applySuggestionChanges(record, engine.plan(input));
        const reloaded = meetingRecordSchema.parse(record);
        expect(terms(engine, { ...input, record: reloaded })).toHaveLength(0);
        const render = () =>
            correctTranscript({
                record: reloaded,
                transcript: input.meeting.transcript,
                config: meetingsConfigSchema.parse({}),
                format: "json",
                withSuggested: true,
                applyAbove: 0,
            }).entries[0]!.text;
        expect(render()).toContain("VQD");
        expect(render()).toContain("merge questy");
        const hit = reloaded.items.find((item) => item.kind === "term" && item.heard === "VQD")!;
        hit.status = "confirmed";
        expect(render()).toContain("VQT");
    }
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

test("separate short passages make a persistent voice even beside one long passage", async () => {
    const { persistent } = await import("./engine/evidence/RecordingSupport");
    const spans = [[0, 60], ...Array.from({ length: 7 }, (_, i) => [i + 1, i + 2]), [61, 62]];
    const rows = spans.map(([fromSec, toSec]) => ({ fromSec, toSec })) as unknown as Parameters<typeof persistent>[0];

    expect(persistent(rows)).toBe(true);
    expect(persistent(rows.slice(0, -1))).toBe(false);
});

test("two lines that start in one second keep separate review keys", async () => {
    const { questionKey } = await import("./questions");
    const key = (transcriptLine: number) =>
        questionKey({
            about: "speaker",
            fromSec: 10,
            toSec: 11,
            decides: ["i1"],
            evidence: { transcriptLine, review: { consequential: true, rank: 1, versions: { i1: "v" } } },
        });

    expect(key(0)).not.toBe(key(1));
});

test("a room-only selection refuses every other seat option", async () => {
    const { refuseMixedRoomOnly } = await import("./seat-suggest");

    expect(() => refuseMixedRoomOnly({ replace: true })).toThrow("by itself");
    expect(() => refuseMixedRoomOnly({ remote: ["Ann Example"] })).toThrow("by itself");
    expect(() => refuseMixedRoomOnly({})).not.toThrow();
});

test("a pending voice renamed in place is indexed under its new name", async () => {
    const { ProposalReconciler } = await import("./engine/evidence/ProposalReconciler");
    const { GuardedAttribution } = await import("./engine/evidence/AttributionPolicy");
    const stored = meetingItemSchema.parse({
        id: "i1",
        kind: "speaker-range",
        status: "suggested",
        suggestedAt: "2026-03-01T10:00:00Z",
        rules: [MeetingRule.VoiceEmbedding],
        fromSec: 0,
        toSec: 0,
        label: "Voice",
        speaker: "Ann Example",
        confidence: 0.95,
        evidence: { labeler: "voice", reason: "named" },
    });
    const { id: _id, suggestedAt: _at, ...finding } = structuredClone(stored);
    const ann = finding as Extract<NewItem, { kind: "speaker-range" }>;
    const bea = { ...structuredClone(ann), speaker: "Bea Example" };
    const reconciler = new ProposalReconciler({ existing: [stored], now: "2026-03-02T10:00:00Z" });
    const policy = new GuardedAttribution();
    policy.judge = (item) => item;
    const context = {
        speakers: { linesFor: () => [], isRoomDevice: () => false, ownerCeiling: () => undefined },
    } as unknown as Parameters<typeof reconciler.reconcile>[2];
    reconciler.reconcile([structuredClone(bea)], policy, context, { recheck: false, applyAbove: 0.9 });

    expect(reconciler.taken).toHaveLength(1);
    expect(reconciler.has(bea)).toBe(true);
    expect(reconciler.has(ann)).toBe(false);
});

test("a newer finding for the same line takes its own voices and cuts along, and leaves none of the old ones", async () => {
    const { ProposalReconciler } = await import("./engine/evidence/ProposalReconciler");
    const { GuardedAttribution } = await import("./engine/evidence/AttributionPolicy");
    const cut = (fromWord: number) => ({
        voices: ["Ann Example", "Bea Example"],
        segments: [
            { fromWord: 0, speaker: "Ann Example" },
            { fromWord, speaker: "Bea Example" },
        ],
    });
    const stored = meetingItemSchema.parse({
        id: "i1",
        kind: "speaker-range",
        status: "suggested",
        suggestedAt: "2026-03-01T10:00:00Z",
        rules: [MeetingRule.VoiceEmbedding],
        fromSec: 0,
        toSec: 0,
        label: "Voice",
        speaker: "Ann Example",
        confidence: 0.6,
        evidence: { labeler: "voice", reason: "named", reviewOnly: true },
        ...cut(3),
    });
    const {
        id: _id,
        suggestedAt: _at,
        voices: _voices,
        segments: _segments,
        ...whole
    } = structuredClone(stored) as Extract<MeetingItem, { kind: "speaker-range" }>;
    const policy = new GuardedAttribution();
    policy.judge = (item) => item;
    const after = (finding: Extract<NewItem, { kind: "speaker-range" }>) => {
        const reconciler = new ProposalReconciler({
            existing: [structuredClone(stored)],
            now: "2026-03-02T10:00:00Z",
        });
        const context = {
            speakers: { linesFor: () => [], isRoomDevice: () => false, ownerCeiling: () => undefined },
        } as unknown as Parameters<typeof reconciler.reconcile>[2];
        reconciler.reconcile([finding], policy, context, { recheck: false, applyAbove: 0.9 });
        expect(reconciler.taken).toHaveLength(1);
        return reconciler.taken[0];
    };

    expect(after({ ...structuredClone(whole), ...cut(5) })).toMatchObject({ id: "i1", ...cut(5) });
    const named = after(structuredClone(whole));
    expect(named).toMatchObject({ id: "i1", speaker: "Ann Example" });
    expect(named).not.toHaveProperty("voices");
    expect(named).not.toHaveProperty("segments");
});

test("a confirmed point range covers only its own line of two that start together", async () => {
    const { labeledItems } = await import("./engine/evidence/label-proposals");
    const { LegacyAgreement } = await import("./engine/evidence/SpeakerAgreement");
    const confirmed = meetingItemSchema.parse({
        id: "i1",
        kind: "speaker-range",
        status: "confirmed",
        suggestedAt: "2026-03-01T10:00:00Z",
        rules: [MeetingRule.User],
        fromSec: 10,
        toSec: 10,
        label: "Voice",
        speaker: "Ann Example",
        evidence: { transcriptLine: 0 },
    });
    const transcript = [10, 10].map((startSec) => ({ speaker: "Voice", startSec, endSec: 12, text: "Yes." }));
    const items = labeledItems({
        agreement: new LegacyAgreement(),
        labels: [
            { labeler: "voice", index: 1, person: "Bea Example", seat: "mic", reason: "named", score: 0.9 },
        ] as Parameters<typeof labeledItems>[0]["labels"],
        found: [],
        record: { items: [confirmed], speakers: {}, participants: [] } as unknown as MeetingRecord,
        meeting: { transcript, participants: [] } as unknown as SourceMeeting,
    });

    expect(items).toContainEqual(expect.objectContaining({ speaker: "Bea Example", fromSec: 10 }));
});

describe("several voices at a microphone that no seat describes", () => {
    const now = "2026-05-04T09:00:00Z";
    const [owner, guest] = ["Dana Example", "Eli Example"];
    const spoken = ["mine", "theirs", undefined] as const;

    /** Sixty microphone lines, in turn: the owner's voice, another person's voice, no clear voice. `~theirs`: mostly that voice. */
    function scene(patch: Partial<SuggestInputs> & { voices?: readonly (string | undefined)[] } = {}) {
        const { voices = spoken, ...inputs } = patch;
        const voiceAt = (index: number) => voices[index % voices.length];
        const measuredLines: LineEvidence[] = Array.from({ length: 60 }, (_, index) => ({
            index,
            startSec: index * 5,
            endSec: index * 5 + 4,
            text: "The next step is the review.",
            label: index % 2 ? "Speaker 1" : owner,
            micShare: 1,
            winner: "self",
            energyMic: 0.99,
            energyMicRaw: 0.99,
            echoOfCall: 0,
            speaking: {},
        }));
        const record = meetingRecordSchema.parse({
            id: "desk",
            title: "At the desk",
            start: now,
            createdAt: now,
            createdBy: "new",
            participants: [{ name: owner, self: true }, { name: guest }],
        });
        const data: SuggestInputs = {
            record,
            now,
            measuredLines,
            sourceWords: [],
            dictionary: { abbrExpansion: "every", entries: [] },
            meeting: {
                sourceMeetingId: "desk",
                title: "At the desk",
                start: now,
                participants: [],
                transcript: measuredLines.map(({ label, startSec, endSec, text }) => ({
                    speaker: label,
                    startSec,
                    endSec,
                    text,
                })),
                speakers: [],
                folders: [],
            },
            evidence: { selfName: owner, segments: [], speaking: [], files: [] },
            rules: ["speakers", "evidence"],
            // The question about the voice stands outside the budget of the ordinary ones.
            questionBudget: 0,
            hearings: measuredLines.map(({ index, startSec, endSec }) => ({
                index,
                fromSec: startSec,
                toSec: endSec,
                side: "mic",
                verified: false,
                ...(voiceAt(index)?.startsWith("~")
                    ? { kind: "multiple", main: { group: voiceAt(index)!.slice(1), share: 0.8, seconds: 3 } }
                    : voiceAt(index)
                      ? { kind: "single", group: voiceAt(index) }
                      : { kind: "uncertain" }),
                samples: 48000,
                seconds: 80,
                share: 0.5,
                digest: "a".repeat(64),
            })),
            microphoneGroups: [
                { group: "mine", seconds: 80, owner: 0.84 },
                { group: "theirs", seconds: 80, owner: 0.2 },
            ],
            ...inputs,
        };
        return { data, voiceAt };
    }

    async function run(data: SuggestInputs) {
        const { MeetingEngine } = await import("./engine/MeetingEngine");
        const { correctTranscript } = await import("./transcript-corrections");
        const { meetingsConfigSchema } = await import("@genesiscz/utils/meetings/config");
        const record = structuredClone(data.record);
        applySuggestionChanges(record, MeetingEngine.named("automatic").plan(data));
        const { entries } = correctTranscript({
            record,
            transcript: data.meeting.transcript,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            withSuggested: true,
        });
        const open = record.items.flatMap((item) =>
            item.kind === "question" && item.status === "suggested" ? [item] : []
        );
        return { record, entries, open };
    }

    /** Answer as a person does: the decision stands on every line that the question plays. */
    async function answered(
        { record, entries }: Pick<Awaited<ReturnType<typeof run>>, "record" | "entries">,
        id: string,
        answer: string,
        longestClipSec = 30
    ) {
        const { answerQuestion } = await import("./question-answers");
        const { MeetingRule } = await import("@genesiscz/utils/meetings/rules");
        const after = structuredClone(record);
        const transcript = entries.map((_, index) => ({
            speaker: index % 2 ? "Speaker 1" : owner,
            startSec: index * 5,
            endSec: index * 5 + 4,
            text: "The next step is the review.",
        }));
        answerQuestion(after, id, { answer, now, transcript, longestClipSec });
        for (const item of after.items) {
            if (item.status === "confirmed") {
                item.rules = [...item.rules, MeetingRule.User];
            }
        }

        return after;
    }

    test("only the voice nearest to the owner's samples keeps the owner, and one question asks about the other", async () => {
        const { data, voiceAt } = scene();
        const { record, entries, open } = await run(data);
        for (const [index, line] of entries.entries()) {
            const voice = voiceAt(index);
            if (voice === "mine") {
                expect(line.suggestedSpeaker ?? line.speaker).toBe(owner);
                expect(line.confidence ?? 1).toBeGreaterThan(0.9);
            } else if (voice === "theirs") {
                expect(line).toMatchObject({
                    speaker: expect.stringContaining("another person at the microphone"),
                    band: "open",
                });
                expect(line.suggestedSpeaker).toBeUndefined();
            } else {
                expect(line).toMatchObject({ band: "guess", confidence: 0.5, suggestedSpeaker: owner });
            }
        }

        expect(open).toHaveLength(1);
        expect(open[0]).toMatchObject({ about: "speaker", choices: [guest, owner] });
        const lines = open[0]!.decides.map((id) => record.items.find((item) => item.id === id));
        expect(lines.map((item) => item?.kind === "speaker-range" && item.fromSec / 5)).toEqual(
            expect.arrayContaining([1, 4, 7, 58])
        );
        expect(lines).toHaveLength(20);

        const again = await run({ ...data, record });
        expect(again.record.items).toEqual(record.items);
    });

    test("a microphone line that nobody measured is as unclear as a line without a voice", async () => {
        const { data } = scene();
        const { entries } = await run({ ...data, hearings: data.hearings!.filter((row) => row.index !== 9) });
        expect(entries[9]).toMatchObject({ confidence: 0.5, suggestedSpeaker: owner });
        expect(entries[12]!.confidence ?? 1).toBeGreaterThan(0.9);
    });

    test("where only the sound chose the microphone, another voice takes the owner's name away and nothing more", async () => {
        const { data } = scene();
        const hearings = data.hearings!.filter((row) => row.index !== 9);
        const heard = (group: string, kind: "multiple" | "echo" = "multiple") => ({
            ...data,
            hearings,
            energyHearings: [
                {
                    ...data.hearings![9]!,
                    kind,
                    group: undefined,
                    main: { group, share: 0.8, seconds: 3 },
                    channel: "energy" as const,
                },
            ],
        });
        const unmeasured = await run({ ...data, hearings });
        // The owner's own voice, or the far side in the loudspeaker, leaves the line as unclear as it was.
        expect((await run(heard("mine"))).record.items).toEqual(unmeasured.record.items);
        expect((await run(heard("theirs", "echo"))).record.items).toEqual(unmeasured.record.items);

        const other = await run(heard("theirs"));
        expect(other.entries[9]!.speaker).toContain("another person at the microphone");
        expect(other.entries[9]!.suggestedSpeaker).toBeUndefined();
        expect(other.open).toHaveLength(1);
        // The line is no part of the question, so an answer decides the voice's own lines and lends this one a guess.
        expect(other.open[0]!.decides).toHaveLength(unmeasured.open[0]!.decides.length);
        const guessed = await run({
            ...heard("theirs"),
            record: await answered(other, other.open[0]!.id, guest),
        });
        expect(guessed.entries[9]).toMatchObject({ band: "guess", suggestedSpeaker: guest });
    });

    test("an answer decides the line it plays, the rest of the voice takes the name as a guess, and nothing is asked again", async () => {
        const { data, voiceAt } = scene();
        const first = await run(data);
        const theirs = (record: MeetingRecord) =>
            record.items.flatMap((item) =>
                item.kind === "speaker-range" && item.speaker === guest ? [[item.status, item.confidence]] : []
            );
        const record = await answered(first, first.open[0]!.id, guest);
        const { entries, open, record: next } = await run({ ...data, record });
        // 1 of 1 answered lines (2 / 3), before the next run of the engine and after it.
        for (const items of [theirs(record), theirs(next)]) {
            expect(items.filter(([status]) => status === "confirmed")).toHaveLength(1);
            expect(items.filter(([status]) => status === "suggested")).toHaveLength(19);
            expect(
                items.every(([status, score]) => status === "confirmed" || Math.abs(Number(score) - 2 / 3) < 0.01)
            ).toBe(true);
        }

        expect(open).toEqual([]);
        for (const [index, line] of entries.entries()) {
            if (voiceAt(index) === "theirs") {
                expect(line.suggestedSpeaker ?? line.speaker).toBe(guest);
            }
        }

        expect(entries[0]!.speaker).toBe(owner);
        expect(entries[3]!.suggestedSpeaker).toBe(owner);
    });

    test("a line that another voice mostly speaks never has the owner's name, and an answer lends it a name as a guess", async () => {
        const { data, voiceAt } = scene({ voices: ["mine", "theirs", "~theirs", "~mine"] });
        const mostly = (entries: Awaited<ReturnType<typeof run>>["entries"]) =>
            entries.filter((_, index) => voiceAt(index) === "~theirs");
        const first = await run(data);
        expect(mostly(first.entries)).toHaveLength(15);
        for (const line of mostly(first.entries)) {
            expect(line.speaker).toContain("another person at the microphone");
            expect(line.suggestedSpeaker).toBeUndefined();
        }

        expect(first.entries[3]!.suggestedSpeaker ?? first.entries[3]!.speaker).toBe(owner);
        // The answer decides only the lines that the voice speaks alone.
        expect(first.open[0]!.decides).toHaveLength(15);
        const guessed = await run({ ...data, record: await answered(first, first.open[0]!.id, guest) });
        expect(guessed.open).toEqual([]);
        for (const line of mostly(guessed.entries)) {
            // 1 of 1 answered lines (2 / 3), and the voice speaks 80 % of this one, for 3 seconds.
            expect(line).toMatchObject({ suggestedSpeaker: guest, confidence: 0.48 });
        }

        expect((await run({ ...data, record: guessed.record })).record.items).toEqual(guessed.record.items);
        // Taken back, the answer lends its name to no line.
        const back = structuredClone(guessed.record);
        back.items = back.items.filter((item) => item.status !== "confirmed");
        for (const line of mostly((await run({ ...data, record: back })).entries)) {
            expect(line.suggestedSpeaker).toBeUndefined();
        }
    });

    test("without a saved voice of the owner no line has the owner's name before the answer", async () => {
        const { data, voiceAt } = scene({
            microphoneGroups: [
                { group: "mine", seconds: 90 },
                { group: "theirs", seconds: 80 },
            ],
        });
        const first = await run(data);
        expect(first.entries.some((line) => line.speaker.includes(owner) || line.suggestedSpeaker)).toBe(false);
        expect(first.open).toHaveLength(1);
        expect(first.open[0]!.decides).toHaveLength(20);

        const mine = await run({ ...data, record: await answered(first, first.open[0]!.id, owner) });
        expect(mine.entries[0]).toMatchObject({ speaker: owner });
        expect(mine.entries[1]!.speaker).toContain("another person at the microphone");
        expect(mine.entries[2]).toMatchObject({ confidence: 0.5, suggestedSpeaker: owner });
        expect(mine.open).toHaveLength(1);
        const both = await run({ ...data, record: await answered(mine, mine.open[0]!.id, guest) });
        expect(both.open).toEqual([]);
        const named = both.entries.filter((_, index) => voiceAt(index));
        expect(named.map((line) => line.suggestedSpeaker ?? line.speaker)).toEqual(
            Array.from({ length: 40 }, (_, index) => (index % 2 ? guest : owner))
        );
        expect(
            both.record.items.filter((item) => item.kind === "speaker-range" && item.status === "confirmed")
        ).toHaveLength(2);
    });

    test("the one voice that lasts is the owner's until a person says otherwise, and his samples stand against that", async () => {
        /** The owner says five lines, too few to last. The other voice says twenty, `near` to the owner's samples. */
        const shown = async (near: number | undefined, line?: number, speaker?: string) => {
            const { data, voiceAt } = scene({
                microphoneGroups: [
                    { group: "mine", seconds: 20, ...(near === undefined ? {} : { owner: 0.84 }) },
                    { group: "theirs", seconds: 200, ...(near === undefined ? {} : { owner: near }) },
                ],
            });
            const hearings = data.hearings!.filter((row) => row.group !== "mine" || row.index < 13);
            const record = structuredClone(data.record);
            if (line !== undefined) {
                const fromSec = line * 5;
                record.items.push(
                    meetingItemSchema.parse({
                        id: "i900",
                        kind: "speaker-range",
                        status: "confirmed",
                        label: data.meeting.transcript[line]!.speaker,
                        speaker,
                        fromSec,
                        toSec: fromSec,
                        confidence: 1,
                        rules: [MeetingRule.User],
                        suggestedAt: now,
                    })
                );
            }

            const { entries, open } = await run({ ...data, hearings, record });
            const namesOf = (voice: string | undefined) => {
                const rows = entries.filter((_, index) => index < 13 && voiceAt(index) === voice && index !== line);
                const names = rows.map((row) => `${row.suggestedSpeaker ?? row.speaker} ${row.confidence ?? 1}`);
                return [...new Set(names)].sort();
            };
            return {
                names: namesOf("theirs"),
                own: namesOf("mine"),
                unclear: namesOf(undefined),
                asked: open.map((question) => question.decides.length),
            };
        };

        const before = await shown(0.2);
        expect(before.names.every((name) => name.startsWith(owner))).toBe(true);
        expect(before.asked).toEqual([]);
        // The guest is named once: his other lines take the name, with samples of the owner and without them.
        for (const near of [0.2, undefined, 0.6]) {
            const { names, own, unclear, asked } = await shown(near, 1, guest);
            expect(names).toEqual([expect.stringMatching(new RegExp(`^${guest} 0\\.6`))]);
            // What he does not say is the owner's: his short voice for sure, and a line without a clear voice as a guess.
            expect(own.every((name) => name.startsWith(owner))).toBe(true);
            expect(unclear).toEqual([`${owner} 0.5`]);
            expect(asked).toEqual([]);
        }

        // Only the owner's short voice is named: the long one can be his too, so one question asks.
        for (const near of [0.2, undefined]) {
            expect(await shown(near, 0, owner)).toMatchObject({ names: [`${owner} 0.5`], asked: [20] });
        }

        // The samples say that the long voice is the owner's. One line of somebody else inside it changes no other line.
        expect(await shown(0.84, 1, guest)).toEqual(await shown(0.84));
        expect(await shown(0.6, 0, owner)).toEqual(await shown(0.6));
    });

    test("an answer about a voice itself stands against the owner's samples, and takes his name off it", async () => {
        const { data, voiceAt } = scene({
            microphoneGroups: [
                { group: "mine", seconds: 20, owner: 0.6 },
                { group: "theirs", seconds: 200, owner: 0.84 },
            ],
        });
        const line = 1;
        const answeredAs = async (answer: string) => {
            const none = answer === "none of these";
            const item = { status: none ? "rejected" : "confirmed", rules: [MeetingRule.User], suggestedAt: now };
            const record = structuredClone(data.record);
            record.items.push(
                ...[
                    {
                        ...item,
                        id: "i900",
                        kind: "speaker-range",
                        label: data.meeting.transcript[line]!.speaker,
                        speaker: none ? owner : answer,
                        fromSec: line * 5,
                        toSec: line * 5,
                    },
                    {
                        ...item,
                        id: "i901",
                        kind: "question",
                        status: "confirmed",
                        about: "speaker",
                        fromSec: line * 5,
                        toSec: line * 5 + 4,
                        question: "Who is it?",
                        choices: [owner, guest],
                        decides: ["i900"],
                        priority: 3,
                        answer,
                        evidence: { microphoneVoice: { voice: "unclear", group: "theirs" } },
                    },
                ].map((one) => meetingItemSchema.parse(one))
            );
            const { entries } = await run({ ...data, record });
            const rows = entries.filter((_, index) => voiceAt(index) === "theirs" && index !== line);
            return [...new Set(rows.map((row) => row.suggestedSpeaker ?? row.speaker))];
        };

        expect(await answeredAs(guest)).toEqual([guest]);
        expect(await answeredAs("none of these")).not.toContain(owner);
    });

    test("one person at the microphone, a short second voice, or a declared seat changes nothing", async () => {
        const plan = async (data: SuggestInputs) => (await run(data)).record.items;
        const alone = scene({ voices: ["mine", "mine", undefined] }).data;
        expect(await plan(alone)).toEqual(await plan({ ...alone, microphoneGroups: undefined }));

        const visit = visitor(0.7);
        expect(await plan(visit)).toEqual(await plan({ ...visit, microphoneGroups: undefined }));

        const seated = scene().data;
        seated.record.seats = { room: [owner], remote: [] };
        expect(await plan(seated)).toEqual(await plan({ ...seated, microphoneGroups: undefined }));
    });

    /** The other voice says seven lines only, `owner` near to the owner's saved samples. */
    function visitor(near: number): SuggestInputs {
        const { data } = scene({
            microphoneGroups: [
                { group: "mine", seconds: 80, owner: 0.84 },
                { group: "theirs", seconds: 40, owner: near },
            ],
        });
        return {
            ...data,
            hearings: data.hearings!.map((row) =>
                row.group === "theirs" && row.index > 20 ? { ...row, group: "mine" } : row
            ),
        };
    }

    test("a voice far from the owner's samples is somebody else with few lines too, but not before 30 seconds", async () => {
        const named = async (data: SuggestInputs) =>
            (await run(data)).entries.filter((entry, index) => index < 20 && index % 3 === 1 && entry.speaker === owner)
                .length;
        const far = visitor(0.2);
        const [mine, theirs] = far.microphoneGroups!;

        const before = await named({ ...far, microphoneGroups: undefined });
        expect(before).toBeGreaterThan(0);
        expect(await named(far)).toBe(0);
        expect(await named({ ...far, microphoneGroups: [mine!, { ...theirs!, seconds: 20 }] })).toBe(before);
        // The owner's own voice is far from the samples too (another microphone), so nothing says who is who.
        expect(await named({ ...far, microphoneGroups: [{ ...mine!, owner: 0.5 }, theirs!] })).toBe(before);
    });

    test("a short voice between the owner's and a stranger's keeps the owner's name as a guess, and one question asks", async () => {
        const { entries, record } = await run(visitor(0.6));
        const theirs = entries.filter((_, index) => index < 20 && index % 3 === 1);
        expect(theirs.length).toBeGreaterThan(0);
        expect(theirs.map((entry) => entry.speaker)).toEqual(theirs.map(() => `[${owner}: 50 %]`));
        const asked = record.items.filter((item) => item.kind === "question" && item.evidence?.microphoneVoice);
        expect(asked).toMatchObject([{ evidence: { microphoneVoice: { voice: "unclear" } } }]);
    });

    test("the question about a voice at the microphone plays a line that sounds like the voice", async () => {
        const plays = async (like: number | undefined) => {
            const far = visitor(0.2);
            const hearings = far.hearings!.map((row) =>
                row.group === "theirs"
                    ? {
                          ...row,
                          toSec: row.index === 4 ? row.toSec : row.toSec + 0.5,
                          main: { ...row.main!, nearness: row.index === 4 ? like : 0.5 },
                      }
                    : row
            );
            const { record } = await run({ ...far, hearings });
            const question = record.items.find((item) => item.kind === "question" && item.evidence?.microphoneVoice);
            const { fromSec } = hearings.find((row) => row.index === 4)!;
            return question?.kind === "question" && question.clip?.fromSec === fromSec;
        };

        expect(await plays(0.8)).toBe(true);
        expect(await plays(0.5)).toBe(false);
    });

    test("seats that put the owner there alone are wrong only when somebody else's voice speaks beside theirs", async () => {
        const { ownerIsNotAlone } = await import("./engine/evidence/SharedMicrophone");
        const notAlone = (near: number, room: string[], voices = far.hearings!) =>
            ownerIsNotAlone({
                record: { seats: { room, remote: [] } },
                hearings: voices,
                groups: visitor(near).microphoneGroups!,
                selfName: owner,
            });
        const far = visitor(0.2);

        expect(notAlone(0.2, [owner])).toBe(true);
        // The owner on a second microphone was at 0.46 and 0.49 beside 0.77 and 0.84.
        expect(notAlone(0.49, [owner])).toBe(false);
        expect(notAlone(0.2, [owner, guest])).toBe(false);
        expect(notAlone(0.2, [])).toBe(false);
        // Nobody hears a voice that speaks no line alone, and nobody could be asked about it.
        expect(
            notAlone(
                0.2,
                [owner],
                far.hearings!.filter((row) => row.group !== "theirs")
            )
        ).toBe(false);
    });

    test("each piece of a joined recording has its own voices, so one person in two pieces is one person", async () => {
        const { data } = scene();
        const pieces = data.microphoneGroups!.map((row) => ({ ...row, recording: row.group }));
        const plain = await run({ ...data, microphoneGroups: undefined });
        expect((await run({ ...data, microphoneGroups: pieces })).record.items).toEqual(plain.record.items);
    });

    test("a voice is compared with the owner's samples of every project, and only with one of the same encoder", async () => {
        const { microphoneGroups } = await import("./engine/evidence/SharedMicrophone");
        const { readVoiceLibrary } = await import("@genesiscz/utils/meetings/voice-library");
        const empty = readVoiceLibrary();
        const sample = (name: string, project: string, embedding: number[]) => ({
            id: `vs_${project}-${name}` as const,
            owner: { name },
            project,
            origin: "answer" as const,
            acquiredBy: "live" as const,
            source: { rootMeeting: project, lineKey: name, recordingKey: project },
            meeting: project,
            sourceSha: project,
            seat: "mic" as const,
            track: "source-mic" as const,
            fromSec: 0,
            toSec: 3,
            embedding,
            confirmedAt: now,
        });
        const view = {
            ...empty,
            library: {
                ...empty.library,
                model: "encoder",
                samples: [
                    sample(owner, "garden", [2, 0, 0]),
                    sample(owner, "studio", [0, 5, 0]),
                    sample(guest, "garden", [0, 0, 1]),
                ],
            },
        };
        const row = { seat: "mic" as const, track: "source-mic" as const, seconds: 40, recording: "piece" };
        const groups = [
            { ...row, group: "a", model: "encoder", vector: [3, 3, 0] },
            { ...row, group: "b", model: "another", vector: [3, 3, 0] },
            { ...row, group: "c", model: "encoder", vector: [1, 0, 0], seat: "call" as const },
        ];
        const input = { record: scene().data.record, groups, selfName: owner };
        const [near, other, ...rest] = microphoneGroups({ ...input, view });
        expect(near).toMatchObject({ group: "a", recording: "piece", seconds: 40 });
        expect(near!.owner).toBeCloseTo(1, 5);
        expect(other).toEqual({ group: "b", recording: "piece", seconds: 40 });
        expect(rest).toEqual([]);
        expect(microphoneGroups(input).every((group) => group.owner === undefined)).toBe(true);
    });

    test("a run with the rule takes back the owner that an earlier run wrote on another voice", async () => {
        const { data, voiceAt } = scene();
        const before = await run({ ...data, microphoneGroups: undefined });
        expect(before.entries.filter((line) => (line.suggestedSpeaker ?? line.speaker) === owner)).toHaveLength(60);
        const { entries } = await run({ ...data, record: before.record });
        for (const [index, line] of entries.entries()) {
            const share = (line.suggestedSpeaker ?? line.speaker) === owner ? (line.confidence ?? 1) : 0;
            const most = { mine: 1, theirs: 0 }[voiceAt(index) ?? ""] ?? 0.5;
            expect(share).toBeLessThanOrEqual(most);
            expect(share > 0).toBe(most > 0);
        }
    });
});

test("a spelling fixed everywhere in one meeting is proposed in the next meeting of the project", () => {
    const at = "2026-11-02T09:00:00.000Z";
    const rows = (...meetings: string[]): Correction[] =>
        meetings.map((meeting) => ({
            at,
            meeting,
            project: "demo",
            kind: "term",
            heard: "Zushtent",
            fixed: "Zustand",
            item: "i1",
            scope: "everywhere",
        }));
    const record = (id: string, items: unknown[] = []) =>
        meetingRecordSchema.parse({
            id,
            title: "Practice",
            start: at,
            createdAt: at,
            createdBy: "new",
            project: "demo",
            items,
        });
    const decided = (status: "confirmed" | "rejected", kind: "window" | "agent") => ({
        id: "i1",
        kind: "term",
        status,
        heard: "Zushtent",
        proposed: "Zustand",
        suggestedAt: at,
        decision: {
            token: "t",
            previous: { status: "suggested" },
            actor: kind === "agent" ? { kind, harness: "codex", session: null } : { kind },
        },
    });
    const transcript = [
        { speaker: "Ada Example", startSec: 0, text: "Dáme to do Zushtent store." },
        { speaker: "Ada Example", startSec: 9, text: "Zushtent to zvládne." },
    ];
    const meeting: SourceMeeting = {
        sourceMeetingId: "later",
        title: "Practice",
        start: at,
        participants: [],
        speakers: [],
        folders: [],
        transcript,
    };
    const config = meetingsConfigSchema.parse({});
    const words = (known: string[]): WordCheck => ({
        provider: "fixture",
        language: "cs",
        verdict: (word) => ({
            class: word !== "Zushtent" || known.includes(word) ? "dictionary" : "unknown",
            count: 0,
        }),
        dispose() {},
    });
    const next = (input: {
        corrections: Correction[];
        others: MeetingRecord[];
        keep?: boolean;
        known?: string[];
        sourceWords?: SuggestInputs["sourceWords"];
        term?: string;
    }) => {
        const later = record("later");
        const changes = planSuggestions({
            record: later,
            meeting,
            rules: ["terms"],
            dictionary: {
                abbrExpansion: "every",
                entries: [
                    ...(input.keep ? [{ type: "keep" as const, value: "Zushtent" }] : []),
                    ...(input.term ? [{ type: "term" as const, value: input.term }] : []),
                ],
            },
            sourceWords: input.sourceWords ?? [],
            wordCheck: words(input.known ?? []),
            taught: taughtSpellings({
                corrections: input.corrections,
                project: "demo",
                meeting: "later",
                transcript,
                records: () => input.others,
            }),
            now: at,
        });
        const proposed = changes.fresh.filter((item) => item.rules.includes("fixed-before"));
        const shown = correctTranscript({
            record: { ...later, items: proposed },
            transcript,
            config,
            format: "json",
            withSuggested: true,
        }).entries[1]?.text;
        return { proposed, shown };
    };

    const byPerson = next({ corrections: rows("a"), others: [record("a", [decided("confirmed", "window")])] });
    expect(byPerson.proposed).toMatchObject([
        { heard: "Zushtent", proposed: "Zustand", status: "suggested", confidence: 0.95, rules: ["fixed-before"] },
    ]);
    expect(byPerson.shown).toBe("Zustand to zvládne.");
    const agentOnce = next({ corrections: rows("a"), others: [record("a", [decided("confirmed", "agent")])] });
    expect(agentOnce.proposed).toMatchObject([{ confidence: 0.65, evidence: { reviewOnly: true } }]);
    // Proposed, not applied: the line keeps the old word and shows the fix beside it.
    expect(agentOnce.shown).toBe('[nejasné: "Zushtent"; 1) Zustand 65 %] to zvládne.');
    expect(next({ corrections: rows("a", "b"), others: [] }).shown).toBe("Zustand to zvládne.");
    const realWord = next({ corrections: rows("a", "b"), others: [], known: ["Zushtent"] });
    expect(realWord.proposed).toMatchObject([{ evidence: { reviewOnly: true } }]);
    expect(realWord.shown).toContain('"Zushtent"');
    // The words of the source and the dictionary's terms are known words in any case of letters.
    for (const vocabulary of [{ sourceWords: [{ value: "zushtent" }] }, { term: "ZUSHTENT" }]) {
        const listed = next({ corrections: rows("a", "b"), others: [], ...vocabulary });
        expect(listed.proposed).toMatchObject([{ confidence: 0.65, evidence: { reviewOnly: true } }]);
    }
    expect(next({ corrections: rows("a", "b"), others: [], keep: true }).proposed).toEqual([]);
    const rejected = record("c", [decided("rejected", "window")]);
    expect(next({ corrections: rows("a", "b"), others: [rejected] }).proposed).toEqual([]);
    const undone = [...rows("a"), { ...rows("a")[0]!, retracted: true as const }];
    expect(next({ corrections: undone, others: [] }).proposed).toEqual([]);
    expect(
        taughtSpellings({ corrections: rows("a"), project: undefined, meeting: "later", transcript, records: () => [] })
    ).toEqual([]);
});

test.each([
    ["one ordinary word for another", "form", "from", ["a"], []],
    ["another form of the same name", "Edgare", "Edgar", ["a"], []],
    ["two meetings that agree", "form", "from", ["a", "b"], ["from"]],
    ["accents only", "Zoe", "Zoé", ["a"], ["Zoé"]],
    ["a term that sounds like a word", "guide", "GUID", ["a"], ["GUID"]],
])("a fix of an earlier meeting comes back only when it is no matter of its sentence: %s", (...row) => {
    const [, heard, fixed, confirmedIn, proposed] = row;
    const at = "2026-11-02T09:00:00.000Z";
    const { fresh } = planSuggestions({
        record: meetingRecordSchema.parse({
            id: "later",
            title: "Practice",
            start: at,
            createdAt: at,
            createdBy: "new",
        }),
        meeting: {
            sourceMeetingId: "later",
            title: "Practice",
            start: at,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [{ speaker: "Ada Example", startSec: 0, text: `Then ${heard} there.` }],
        },
        rules: ["terms"],
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        wordCheck: {
            provider: "fixture",
            language: "cs",
            verdict: () => ({ class: "dictionary", count: 0 }),
            dispose() {},
        },
        taught: [{ heard, fixed, confirmations: confirmedIn.length, byPerson: false, contested: false }],
        now: at,
    });
    expect(fresh.flatMap((item) => (item.kind === "term" ? [item.proposed] : []))).toEqual(proposed);
});

describe("a name that the source program wrote is one witness", () => {
    const now = "2026-11-01T09:00:00Z";
    const [alice, bob] = ["Alice Example", "Bob Example"];
    const texts = [
        "We ship the release on Friday morning.",
        "Then I test the release on Thursday.",
        "And we tell the team on Wednesday.",
        "The customer gets a mail about it.",
    ];
    const meeting: SourceMeeting = {
        title: "Planning",
        sourceMeetingId: "source-names",
        start: now,
        participants: [],
        speakers: [],
        folders: [],
        transcript: texts.map((text, index) => ({ speaker: alice, startSec: index * 10, text })),
    };
    const planned = (room: string[], extra: object = {}) =>
        meetingRecordSchema.parse({
            id: "source-names",
            title: "Planning",
            start: now,
            createdAt: now,
            createdBy: "new",
            participants: [{ name: alice }, { name: bob }],
            ...(room.length ? { seats: { room: room.map((name) => ({ name })), call: [] } } : {}),
            ...extra,
        });
    const heard = (index: number, person: string, score: number): LineLabel => ({
        index,
        labeler: "voice",
        seat: "mic",
        reason: "named",
        person,
        score,
        reviewOnly: true,
        band: "check",
        voiceGroup: person === alice ? "a" : "b",
        witnesses: { state: "voice-only", people: "voices" },
    });
    // Line 0 is the voice of somebody else, line 1 is a clear line of the named person, line 2 a weak one, and nothing
    // is known about the voice of line 3.
    const labels = [heard(0, bob, 0.6), heard(1, alice, 0.9), heard(2, alice, 0.4)];
    const lines = new Map([
        [0, "b"],
        [1, "a"],
        [2, "a"],
    ]);
    const reasons = (record: MeetingRecord, extra: Partial<Parameters<typeof sourceDoubts>[0]> = {}) =>
        [
            ...sourceDoubts({
                record,
                lines: meeting.transcript.map((line, index) => ({
                    index,
                    label: line.speaker,
                    startSec: line.startSec ?? 0,
                })),
                people: [alice, bob],
                labels,
                same: (name, other) => name === other,
                voices: { voices: new Map(), lines },
                microphone: [],
                sideOf: () => "mic",
                applyAbove: 0.7,
                ...extra,
            }),
        ].map(([index, doubt]) => [index, doubt.reason, doubt.person, doubt.confidence]);

    test("several people at the microphone: only a clear voice of the same person keeps the name plain", () => {
        expect(reasons(planned([alice, bob]))).toEqual([
            [0, "other-voice", bob, 0.6],
            [2, "weak-voice", alice, 0.4],
            [3, "no-voice", alice, 0.5],
        ]);
        // The far side of the call is not the shared microphone.
        expect(reasons(planned([alice, bob]), { sideOf: () => "call" })).toEqual([[0, "other-voice", bob, 0.6]]);
    });

    test("one person at the microphone: only the voice of somebody else speaks against the name", () => {
        expect(reasons(planned([alice]))).toEqual([[0, "other-voice", bob, 0.6]]);
    });

    test("without seats, a second lasting voice that only the microphone names keeps no name plain", () => {
        const named = [heard(0, alice, 0.9), heard(1, alice, 0.9)];
        const several = [
            { group: "a", seconds: 900, owner: 0.9 },
            { group: "b", seconds: 200, owner: 0.7 },
        ];
        const both = {
            labels: named,
            lines: meeting.transcript
                .slice(0, 2)
                .map((line, index) => ({ index, label: line.speaker, startSec: index * 10 })),
        };
        expect(reasons(planned([]), { ...both, microphone: several })).toEqual([[0, "no-voice", alice, 0.5]]);
        // A few seconds of another sound are no second person.
        const short = [several[0]!, { ...several[1]!, seconds: 20 }];
        expect(reasons(planned([]), { ...both, microphone: short })).toEqual([]);
    });

    test("a label that a person named, or that names nobody of the meeting, is left alone", () => {
        expect(reasons(planned([alice, bob], { speakers: { labels: { [alice]: alice } } }))).toEqual([]);
        expect(reasons(planned([alice, bob]), { people: [bob] })).toEqual([]);
    });

    const run = (current: MeetingRecord, extra: Partial<SuggestInputs> = {}) => {
        const next = structuredClone(current);
        applySuggestionChanges(
            next,
            planSuggestions({
                record: next,
                meeting,
                labels,
                voiceNames: { voices: new Map(), lines, people: [alice, bob] },
                dictionary: { abbrExpansion: "every", entries: [] },
                sourceWords: [],
                rules: ["speakers"],
                now,
                ...extra,
            })
        );
        return next;
    };
    const shown = (record: MeetingRecord) =>
        correctTranscript({
            record,
            transcript: meeting.transcript,
            config: meetingsConfigSchema.parse({ version: MEETINGS_CONFIG_VERSION }),
            format: "txt",
            withSuggested: true,
        }).entries.map((line) => line.speaker);

    test("a line that brings another spelling of a person takes no name away from the other lines of the voice", () => {
        // The call knows an account, and the saved samples of the same person have the full name.
        const account = "bob.e";
        const joined: SuggestInputs["peopleMerges"] = [
            { token: "m1", people: [{ name: account }, { name: bob }], name: bob, at: now },
        ];
        const seats = { room: [{ name: alice }], remote: [{ name: account }, { name: "Dana Example" }] };
        const segments = texts.map((_, index) => ({
            channel: "system" as const,
            startSec: index * 10,
            endSec: index * 10 + 9,
        }));
        const seated = (index: number, person: string): LineLabel => ({
            ...heard(index, person, 0.6),
            seat: "call",
            witnesses: { state: "voice-only", people: "seats" },
        });
        const names = (second: string) =>
            shown(
                run(planned([], { participants: [{ name: alice }, { name: account }], seats }), {
                    labels: [seated(0, account), seated(1, second), seated(2, account)],
                    voiceNames: { voices: new Map(), lines: new Map(), people: [alice, account] },
                    peopleMerges: joined,
                    evidence: { speaking: [], segments, files: [], selfName: alice },
                })
            ).slice(0, 3);
        expect(names(account)).toEqual(Array(3).fill(`[${account}: 60 %]`));
        expect(names(bob)).toEqual(Array(3).fill(`[${bob}: 60 %]`));
    });

    test("the transcript shows the guess, and a name that a person confirmed stays plain", () => {
        const guesses = ["[Bob Example: 60 %]", alice, "[Alice Example: 40 %]", "[Alice Example: 50 %]"];
        const first = run(planned([alice, bob]));
        expect(shown(first)).toEqual(guesses);
        // The next run finds its own guesses again and adds none.
        const second = run(first);
        expect(shown(second)).toEqual(guesses);
        expect(second.items.length).toBe(first.items.length);
        // A person confirms the guess of line 2: the name is plain, also after the next run.
        const confirmed = structuredClone(first);
        for (const item of confirmed.items.filter((one) => one.kind === "speaker-range" && one.fromSec === 20)) {
            item.status = "confirmed";
            item.decidedAt = now;
        }
        expect(shown(confirmed)[2]).toBe(alice);
        expect(shown(run(confirmed))).toEqual(guesses.with(2, alice));
        // Before the engine reads the voices, the source's names stand.
        expect(shown(run(planned([alice, bob]), { voiceNames: undefined }))).toEqual([alice, alice, alice, alice]);

        const assigned = planned([alice, bob], {
            speakers: {
                assignments: [0, 10, 20, 30].map((at, index) => ({
                    id: `a${index + 1}`,
                    label: alice,
                    fromSec: at,
                    toSec: at,
                    person: alice,
                    at: now,
                })),
            },
        });
        expect(shown(run(assigned))).toEqual([alice, alice, alice, alice]);
    });

    test("a guess whose sample was corrected stays until a run compares its voice, then it is made again or goes away", () => {
        // The source names nobody, so the voice is the one reason for the guess of line 0.
        const room = { ...meeting, transcript: meeting.transcript.map((line) => ({ ...line, speaker: "Room" })) };
        const alone = { voiceNames: undefined, meeting: room };
        const first = run(planned([]), alone);
        const guess = (record: MeetingRecord) =>
            record.items.flatMap((item) => (item.kind === "speaker-range" && item.fromSec === 0 ? [item] : []));
        const [made] = guess(first);
        expect(made).toMatchObject({ speaker: bob, status: "suggested" });
        const corrected = structuredClone(first);
        openGuess(guess(corrected)[0]!);

        const rerun = (record: MeetingRecord, found: LineLabel[]) => guess(run(record, { ...alone, labels: found }));
        // This run compared no voice, so it knows nothing about the line.
        expect(rerun(corrected, [])).toMatchObject([
            { id: made!.id, status: "suggested", evidence: { note: GUESS_LOST_NOTE, reviewOnly: true } },
        ]);
        const [again] = rerun(corrected, labels);
        expect(again).toMatchObject({ id: made!.id, status: "suggested", speaker: bob });
        expect(again!.evidence).not.toHaveProperty("note");
        const lost = run(corrected, { ...alone, labels: labels.slice(1) });
        expect(guess(lost)).toMatchObject([
            { id: made!.id, status: "rejected", evidence: { retired: LOST_GUESS_RETIREMENT } },
        ]);
        // One more sample later gives the name again, on the same item.
        expect(rerun(lost, labels)).toMatchObject([{ id: made!.id, status: "suggested", speaker: bob }]);
    });

    test("a guess that a later run does not make goes away, and comes back under its own id", () => {
        const first = run(planned([alice, bob]));
        const ids = first.items.filter((item) => item.evidence?.sourceDoubt).map((item) => item.id);
        expect(ids).toHaveLength(3);
        const clear = [heard(0, alice, 0.9), heard(1, alice, 0.9), heard(2, alice, 0.9), heard(3, alice, 0.9)];
        const second = run(first, { labels: clear });
        expect(shown(second)).toEqual([alice, alice, alice, alice]);
        expect(
            second.items.filter((item) => ids.includes(item.id)).map((item) => [item.status, item.evidence?.retired])
        ).toEqual(ids.map(() => ["rejected", SOURCE_NAME_RETIREMENT]));
        const third = run(second);
        expect(shown(third)).toEqual(shown(first));
        expect(
            third.items
                .filter((item) => item.evidence?.sourceDoubt && item.status === "suggested")
                .map((item) => item.id)
                .toSorted()
        ).toEqual(ids.toSorted());
    });
});

describe("what a run knows of one line", () => {
    const witnesses = { state: "voice-only", people: "voices" } as const;
    const at = "2026-03-01T10:00:00Z";
    const range = (fields: Record<string, unknown>) =>
        meetingItemSchema.parse({
            kind: "speaker-range",
            status: "suggested",
            suggestedAt: at,
            rules: [MeetingRule.VoiceEmbedding],
            label: "Voice",
            fromSec: 10,
            toSec: 10,
            ...fields,
        });
    const sure = (index: number, person: string): LineLabel => ({
        labeler: "voice",
        index,
        seat: "mic",
        person,
        score: 0.95,
        reason: "named",
        witnesses,
    });
    const run = (
        items: MeetingItem[],
        labels: LineLabel[],
        transcript: SourceMeeting["transcript"],
        extra: Partial<Parameters<typeof labeledItems>[0]> = {}
    ) =>
        labeledItems({
            agreement: new LegacyAgreement(),
            labels,
            found: [],
            record: { items, speakers: {}, participants: [] } as unknown as MeetingRecord,
            meeting: { transcript, participants: [{ name: "Cy Example" }] } as unknown as SourceMeeting,
            ...extra,
        });

    test("a finding about the other line of the same second does not keep an agent's name from being asked again", () => {
        const transcript = [10, 10].map((startSec) => ({ speaker: "Voice", startSec, text: "Yes." }));
        const confirmedAfter = (historicLine: number) => {
            const confirmed = range({
                id: "i2",
                status: "confirmed",
                speaker: "Bea Example",
                decidedAt: "2026-03-02T10:00:00Z",
                decision: {
                    token: "t",
                    previous: { status: "suggested" },
                    actor: { kind: "agent", harness: "claude-code", session: "s" },
                },
                evidence: { transcriptLine: 1 },
            });
            const historic = range({
                id: "i1",
                speaker: "Ann Example",
                evidence: { transcriptLine: historicLine, witnesses },
            });
            run([historic, confirmed], [sure(1, "Ann Example")], transcript);
            return confirmed.status;
        };

        expect(confirmedAfter(1)).toBe("confirmed");
        // Asked again: the confirm is a guess once more, and this run's sure voice then replaces it.
        expect(confirmedAfter(0)).not.toBe("confirmed");
    });

    test("an earlier voice guess stays on a line whose sound this run lost", () => {
        const transcript = [10, 20].map((startSec) => ({ speaker: "Cy Example", startSec, text: "Yes." }));
        const after = (lostSound?: (index: number) => boolean) => {
            const guess = range({
                id: "i1",
                label: "Cy Example",
                speaker: "Ann Example",
                confidence: 0.6,
                evidence: { transcriptLine: 0, witnesses },
            });
            run([guess], [sure(1, "Cy Example")], transcript, { lostSound });
            return guess.status;
        };

        expect(after()).toBe("rejected");
        expect(after((index) => index === 0)).toBe("suggested");
    });
});
