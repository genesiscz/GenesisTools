import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmdirSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wisprflowSource } from "@app/wisprflow/lib/meeting-source";
import { withTimeout } from "@genesiscz/utils/async";
import { env } from "@genesiscz/utils/env";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import * as fileLines from "@genesiscz/utils/fs/read-lines";
import { createRequestJournal, type RequestJournal } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import { type NoticeInput, noticeInputSchema } from "@genesiscz/utils/genesis-tools/areas/person/request";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingsConfigStore, meetingsConfigSchema, type VoiceGuessSource } from "@genesiscz/utils/meetings/config";
import { MeetingsConflictError } from "@genesiscz/utils/meetings/conflict";
import type { Correction } from "@genesiscz/utils/meetings/corrections";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import { strongestRange } from "@genesiscz/utils/meetings/range-strength";
import {
    type DecisionActor,
    isPersonActor,
    type MeetingItem,
    type MeetingRecord,
    MeetingStore,
    meetingItemSchema,
    meetingRecordSchema,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import {
    correctVoiceSample,
    insertVoiceSample,
    predictionPrints,
    readVoiceLibrary,
    type SampleId,
    sourceForVoicePrint,
    voiceLineKeys,
} from "@genesiscz/utils/meetings/voice-library";
import {
    addVoicePrint,
    readVoiceStore,
    removeVoicePrint,
    type VoicePrint,
} from "@genesiscz/utils/meetings/voice-store";
import * as atomicFile from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { Storage } from "@genesiscz/utils/storage/storage";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { SpeakerHint } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { ANSWER_LOG_FILE, appendAnswerEvent, readAnswerEvents, subscribeAnswers } from "./answer-log";
import { recheckAnswers, undoAnswerRecheck } from "./answer-recheck";
import type { DecisionAction } from "./decision-actions";
import {
    actorOf,
    actorText,
    callerActor,
    DecisionJournal,
    decisionActionSchema,
    decisionReach,
    itemChanges,
    itemIdOf,
    JOURNAL_FILE,
    journalEntrySchema,
} from "./decision-journal";
import type { HeardLine } from "./engine/learning/heard-voice";
import { CONTRADICTED_ANSWER } from "./engine/review/contradiction";
import { VoiceRounds } from "./engine-jobs/voice-round";
import {
    decidedLines,
    parsePersonAnswer,
    personKey,
    personPresent,
    presentInQuestion,
    statedAnswer,
} from "./listen-answers";
import { KnownSpeakerAnswers } from "./listen-known";
import {
    addQualityQuestions,
    clipProgress,
    qualityLines,
    sampleLines,
    splitVoiceStretch,
    thresholdProbe,
    uncertainSharedCallRanges,
} from "./listen-quality";
import type { ListenOutcome } from "./listen-session";
import { lineSpeakerFacts } from "./look";
import { meetingFieldsChange } from "./meeting-fields";
import { planMoment } from "./moment";
import { parseLineName } from "./moment-schema";
import { OpenedMeeting } from "./opened-meeting";
import { personStays, presenceOf, rosterPresence, stayLeaveSource } from "./person-stays";
import type { QuestionItem } from "./questions";
import type { QuestionDecider } from "./queue/decider";
import { answerQueue } from "./queue/run";
import { questionQueueSchema } from "./queue/schema";
import { questionQueue } from "./queue/source";
import { rejectFilterIds } from "./reject-filter";
import {
    adoptionAction,
    confirmRelayed,
    RELAYED_CLIP_MAX_SEC,
    RELAYED_WINDOW_START_MS,
    type RelayedConfirmDoor,
    type RelayedRequests,
    relayedActor,
    relayedAttemptId,
    relayedGroups,
    relayedQuote,
    relayedRequestId,
    relayedRowId,
    relayedTitle,
} from "./relayed";
import { reviewRow } from "./review-rows";
import { MEETINGS_PROTOCOL, meetingsMethod } from "./service/api";
import { InProcessMeetingsClient, type MeetingsClient, SocketMeetingsClient } from "./service/client";
import { meetingsServiceDir } from "./service/launch";
import { startMeetingsService } from "./service/service";
import type { MeetingVoiceJobs } from "./service/voice-jobs";
import { sharedVoiceOf } from "./shared-voices/evidence";
import { saveSourceCopy } from "./source-copy";
import { assignmentReach } from "./speaker-assign";
import { LineSpeakers } from "./speaker-evidence";
import * as voiceLabeler from "./speaker-labels/voice";
import { StaleSuggestionError } from "./suggest";
import { correctTranscript, renameKey } from "./transcript-corrections";
import { type LearningRun, looksLikeOnePerson } from "./voice-backfill";
import { enrolRemoteVoices, remoteStays, scoreRemoteLines } from "./voice-enrolment";
import { nameByVoice } from "./voice-names";
import * as voiceSamplesModule from "./voice-samples";
import { answeredVoiceTargets, replayAnsweredVoiceSamples, transitionAnsweredVoiceSamples } from "./voice-samples";

const now = "2026-11-09T18:00:00.000Z";
let stores = 0;

function term(id: string, atSec: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { id, kind: "term", status: "suggested", atSec, heard: "Ada", rules: [], suggestedAt: now, ...extra };
}

/** A suggested speaker range of the label `Voice` on the one line at `fromSec`; `extra` adds what a test is about. */
function speakerRange(id: string, fromSec: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        kind: "speaker-range",
        status: "suggested",
        label: "Voice",
        fromSec,
        toSec: fromSec,
        rules: [],
        suggestedAt: now,
        ...extra,
    };
}

/** A record with the fields every test fills the same way; `extra` adds the ones a test is about. */
function meetingRecord(id: string, extra: Record<string, unknown> = {}) {
    return meetingRecordSchema.parse({ id, title: "", start: now, createdAt: now, createdBy: "new", ...extra });
}

function question(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        kind: "question",
        status: "suggested",
        about: "term",
        heard: "Ada",
        fromSec: 50,
        toSec: 54,
        question: `Which word (${id})?`,
        choices: ["ADA", "ADO"],
        decides: [],
        rules: [],
        suggestedAt: now,
        ...extra,
    };
}

/** Two terms heard alike and their two questions: an answer to i3 settles i4. */
const lookAlikes = () => [
    term("i1", 50, { proposed: "ADA" }),
    term("i2", 70, { proposed: "ADA" }),
    question("i3", { decides: ["i1"] }),
    question("i4", { fromSec: 70, toSec: 74, decides: ["i2"] }),
];

async function fixture(
    items: Record<string, unknown>[],
    labels: Record<string, string> = {},
    fields: Partial<MeetingRecord> = {},
    selectedStore?: MeetingStore
) {
    stores += 1;
    const store = selectedStore ?? new MeetingStore(new Storage(`meetings-journal-${process.pid}-${stores}`));
    const meeting = await store.create(
        {
            title: "Harbor sync",
            start: "2026-11-09T17:00:00.000Z",
            createdBy: "new",
            items: items as MeetingItem[],
            speakers: { labels },
            ...fields,
        },
        { command: "test", change: "fixture" }
    );
    const ledger: Correction[] = [];
    const journal = new DecisionJournal({
        store,
        ledger: (lines) => ledger.push(...lines),
        now: () => new Date(now),
    });
    const item = (id: string) => store.read(meeting.id)?.items.find((entry) => entry.id === id);
    const events = () => readAnswerEvents(join(store.folder(meeting.id), ANSWER_LOG_FILE));
    return { store, meeting, journal, ledger, item, events };
}

test("clearing seats and speaker mappings is explicit and one Undo restores all three without changing meeting tags", async () => {
    const { setMeetingFields } = await import("./meeting-fields");
    const fx = await fixture(
        [],
        {},
        {
            labels: ["weekly"],
            seats: { room: ["Avery"], remote: [{ name: "Birch" }] },
            speakers: {
                labels: { Left: "Avery" },
                assignments: [{ id: "a1", label: "Left", person: "Birch", fromSec: 1, toSec: 4, at: now }],
            },
        }
    );
    const read = () => new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
    const run = (change: Parameters<typeof setMeetingFields>[0]["change"]) =>
        setMeetingFields({
            record: read(),
            store: fx.store,
            actor: { kind: "cli" },
            config: new MeetingsConfigStore(),
            change: meetingFieldsChange(change),
        });
    await expect(run({ seats: { room: [], remote: [] }, unset: ["seats"] })).rejects.toThrow("both");
    expect(read()).toEqual(fx.meeting);
    const { decided } = await run({ unset: ["seats", "speaker-labels", "assignments"] });
    expect(read().seats).toBeUndefined();
    expect(read().speakers).toEqual({ labels: {} });
    expect(read().labels).toEqual(["weekly"]);
    const journal = new DecisionJournal({ store: new MeetingStore(fx.store.storage) });
    expect(journal.read(fx.meeting.id).at(-1)?.action).toMatchObject({
        kind: "set",
        unset: ["seats", "speaker-labels", "assignments"],
    });
    await journal.revert({ meeting: fx.meeting.id, token: decided.entry!.token, actor: { kind: "cli" } });
    expect(read().seats).toEqual(fx.meeting.seats);
    expect(read().speakers).toEqual(fx.meeting.speakers);
    await run({ unset: ["seats"] });
    expect(read().seats).toBeUndefined();
    expect(read().speakers).toEqual(fx.meeting.speakers);
});

test("a live subscriber receives one journal rejection after subscribing and stops at the round end", async () => {
    const { store, meeting, journal } = await fixture([question("i1")]);
    const path = join(store.folder(meeting.id), ANSWER_LOG_FILE);
    appendAnswerEvent(path, { event: "round-start", at: now, pid: process.pid, open: 1 });
    const seen: string[] = [];
    const subscribed = subscribeAnswers({
        path,
        fromStart: false,
        timeoutMs: 4000,
        write: (line) => seen.push(SafeJSON.parse(line).event),
    });
    expect(seen).toEqual(["round-start"]);
    await journal.apply({ meeting: meeting.id, actor: { kind: "cli" }, action: { kind: "reject", items: ["i1"] } });
    expect(await subscribed).toBe(0);
    expect(seen).toEqual(["round-start", "questions-rejected", "round-ended"]);
    expect(new MeetingStore(store.storage).read(meeting.id)?.items[0]?.status).toBe("rejected");
});

const person = { kind: "listen" } as const;

/** The fixture's journal with its meeting's transcript, as the service makes it. */
function withTranscript(
    fx: Awaited<ReturnType<typeof voiceAnswerFixture>>,
    clock = () => new Date(now)
): DecisionJournal {
    return new DecisionJournal({
        store: fx.store,
        now: clock,
        split: { transcript: async () => (await fx.opened.meeting()).transcript },
    });
}

// A fixture that fails before its test's own `try` must not leave spies for the next test.
const openRestores: Array<() => void> = [];
afterEach(() => {
    for (const restore of openRestores.splice(0)) {
        restore();
    }
});

function waitForVoiceJob<T>(promise: Promise<T>, event: string): Promise<T> {
    return withTimeout(promise, 2_500, new Error(`Timed out waiting for ${event}`));
}

async function voiceAnswerFixture(
    project = `journal-voice-${++stores}`,
    extra: Record<string, unknown>[] = [],
    selectedStore?: MeetingStore
) {
    const fx = await fixture(
        [
            speakerRange("i1", 0, { toSec: 5 }),
            speakerRange("i3", 15, { speaker: "Alice Example", confidence: 0.9 }),
            question("i2", {
                about: "speaker",
                heard: undefined,
                fromSec: 0,
                toSec: 10,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i1"],
            }),
            ...extra,
        ],
        {},
        {
            ...(project ? { project } : {}),
            seats: { room: ["Alice Example", "Bob Example"], remote: [] },
            participants: ["Alice Example", "Bob Example"].map((name) => ({ name, from: ["fixture"] })),
        },
        selectedStore
    );
    const opened = OpenedMeeting.of(fx.store, fx.meeting);
    // One opened meeting answers every `of` below, so it reads the record as it is now, like a meeting opened now.
    Object.defineProperty(opened, "record", { get: () => fx.store.read(fx.meeting.id) ?? fx.meeting });
    const audio = join(fx.store.folder(fx.meeting.id), "voice-fixture.wav");
    writeFileSync(audio, "invented audio");
    const mocks = [
        spyOn(OpenedMeeting, "of").mockReturnValue(opened),
        spyOn(opened, "presence").mockResolvedValue([
            { name: "Alice Example", fromSec: 0, toSec: 30 },
            { name: "Bob Example", fromSec: 0, toSec: 30 },
        ]),
        spyOn(opened, "energy").mockResolvedValue({}),
        spyOn(opened, "evidence").mockResolvedValue({
            segments: [{ startSec: 0, endSec: 30, channel: "mic" }],
            speaking: [],
            files: [],
        }),
        spyOn(opened, "meeting").mockResolvedValue({
            sourceMeetingId: "planning",
            title: "Planning",
            start: now,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [0, 5, 10, 15].map((startSec) => ({ speaker: "Voice", startSec, text: "A fixture line." })),
        }),
        spyOn(opened, "sound").mockResolvedValue({ tracks: [], slice: () => undefined }),
    ];
    openRestores.push(() => {
        for (const mock of mocks) {
            mock.mockRestore();
        }
    });
    const embedLines: typeof voiceLabeler.embedSeatLines = async ({ lines }) =>
        lines.map((line) => ({
            ...line,
            track: "source-mic" as const,
            channels: [
                {
                    quality: "ready" as const,
                    model: "fixture-model",
                    embedding: [1, 0],
                    source: { audioPath: audio, size: statSync(audio).size, mtimeMs: statSync(audio).mtimeMs },
                    channel: 0,
                    track: "raw-mic" as const,
                    fromSec: line.fromSec,
                    toSec: line.toSec,
                },
            ],
        }));
    const embed = spyOn(voiceLabeler, "embedSeatLines").mockImplementation(embedLines);
    openRestores.push(() => embed.mockRestore());
    return {
        ...fx,
        embedLines,
        rejectFirst: async () => {
            const after: VoicePrint = {
                meeting: fx.meeting.id,
                fromSec: 0,
                toSec: 5,
                seat: "mic",
                track: "source-mic",
                sourceSha: await sha256FileAsync(audio),
                embedding: [1, 0],
                confirmedAt: now,
            };
            const receipt = insertVoiceSample({
                project,
                owner: { name: "Alice Example" },
                print: after,
                model: "fixture-model",
                origin: "enrol",
                acquiredBy: "manual",
                source: sourceForVoicePrint(after, fx.meeting.id, voiceLineKeys(await opened.meeting())[0]),
            });
            if (receipt.status !== "added") {
                throw new Error("Fixture needs a confirmed sample");
            }
            correctVoiceSample({ kind: "reject", id: receipt.id, reason: "bad-audio" });
        },
        learn: async (token: string) => {
            const { MeetingVoiceJobs } = await import("./service/voice-jobs");
            const jobs = new MeetingVoiceJobs({ store: fx.store, notify: () => {} });
            try {
                await jobs.discover(fx.store.read(fx.meeting.id)!, "answer-samples", token);
                return fx.journal.read(fx.meeting.id).find((entry) => entry.token === token)!;
            } finally {
                jobs.stop();
            }
        },
        project,
        embed,
        opened,
        restore: () => {
            embed.mockRestore();
            for (const mock of mocks.reverse()) {
                mock.mockRestore();
            }
        },
        answer: () =>
            fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i2", answer: "Alice Example" },
                actor: person,
            }),
    };
}

test("a retry with a token waits for the record lock and ignores undefined properties", async () => {
    const fx = await fixture([speakerRange("i1", 0, { toSec: 5 })]);
    const meeting = fx.meeting.id;
    const action = { kind: "set", title: "Field notes", project: undefined } as const;
    const first = await fx.journal.apply({ meeting, actor: person, action });
    const retry = () => fx.journal.apply({ meeting, actor: person, action, retryToken: first.entry!.token });
    expect((await retry()).entry?.token).toBe(first.entry!.token);

    // The writer holds the record lock while its journal line can still be rolled back.
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const writer = fx.store.withRecords({
        ids: [meeting],
        fn: async () => {
            held.resolve();
            await release.promise;
        },
    });
    await held.promise;
    let settled = false;
    const waiting = retry().finally(() => {
        settled = true;
    });
    await Bun.sleep(100);
    expect(settled).toBe(false);
    release.resolve();
    await writer;
    expect((await waiting).entry?.token).toBe(first.entry!.token);

    // A writer that rolls its line back under the lock leaves no receipt for the queued retry.
    const journalFile = join(fx.store.folder(meeting), JOURNAL_FILE);
    const rollback = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const remover = fx.store.withRecords({
        ids: [meeting],
        fn: async () => {
            locked.resolve();
            await rollback.promise;
            writeFileSync(journalFile, "");
        },
    });
    await locked.promise;
    const refused = retry().then(
        () => "returned",
        (error: Error) => error.message
    );
    await Bun.sleep(100);
    rollback.resolve();
    await remover;
    expect(await refused).toBe("No matching decision receipt for this token and payload.");
});

describe("speaker answers and their project voice prints", () => {
    let previousHome: string;
    beforeEach(() => {
        previousHome = env.tools.getHome();
        env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "journal-voice-")));
    });
    afterEach(() => env.testing.set("GENESIS_TOOLS_HOME", previousHome));

    test("E9 a retry returns only its original effect, and an unlinked conflict never becomes authority", async () => {
        const { authorityAt } = await import("./engine/learning/authority");
        const fx = await fixture(
            ["i1", "i2"].map((id) =>
                speakerRange(id, 4, {
                    speaker: "Alice Example",
                    rules: [MeetingRule.VoiceEmbedding],
                })
            )
        );
        const meeting = fx.meeting.id;
        const request = { meeting, actor: person, action: { kind: "confirm" as const, items: ["i1"] } };
        const a = (await fx.journal.apply(request)).entry!;
        const retry = { ...request, retryToken: a.token };
        const locked = spyOn(fx.store, "withRecords");
        try {
            expect((await fx.journal.apply(retry)).entry?.token).toBe(a.token);
            expect(locked).toHaveBeenCalledWith(expect.objectContaining({ ids: [meeting] }));
        } finally {
            locked.mockRestore();
        }
        await expect(fx.journal.apply({ ...retry, action: { ...request.action, items: ["i2"] } })).rejects.toThrow(
            "payload"
        );
        await expect(fx.journal.apply({ ...retry, actor: { kind: "window" } })).rejects.toThrow("payload");
        const current = () => authorityAt({ journal: fx.journal.read(meeting), asOf: now });
        const past = current();
        expect(past).toMatchObject([
            { item: "i1", origin: "direct", disposition: "confirmed", shown: "Alice Example" },
        ]);
        const b = (
            await fx.journal.apply({ ...request, action: { kind: "confirm", items: ["i2"], speaker: "Bob Example" } })
        ).entry!;
        expect(current().map((row) => row.disposition)).toEqual(["disputed", "disputed"]);
        const live = fx.store.read(meeting)!.items.filter((item) => item.id === "i1");
        expect(
            authorityAt({
                journal: fx.journal.read(meeting),
                asOf: now,
                liveItems: new Map([[meeting, new Map(live.map((item) => [item.id, item]))]]),
            })
        ).toEqual(past);
        expect(past[0]?.disposition).toBe("confirmed");
        await fx.journal.revert({ meeting, token: b.token, actor: person });
        expect(current()).toEqual(past);
        expect(authorityAt({ journal: fx.journal.read(meeting), asOf: "2026-11-09T17:59:59Z" })).toEqual([]);
        expect(fx.journal.read(meeting)).toHaveLength(3);
    });

    test("a seat takes one person: a text of the call window or two joined names are refused, and a saved one can stay", async () => {
        const fx = await fixture([]);
        const meeting = fx.meeting.id;
        const seat = (...room: string[]) =>
            fx.journal.apply({ meeting, actor: person, action: { kind: "set", seats: { room, remote: [] } } });
        await expect(seat("Has control of production tools")).rejects.toThrow("no person");
        await expect(seat("Alice Example", "Alice Example,Bea")).rejects.toThrow("more than one person");
        expect(fx.store.read(meeting)?.seats).toBeUndefined();
        await seat("Alice Example", "Example, Bea", "Carol Example, Ph.D.");
        await fx.store.update(meeting, { command: "test", change: "an old record" }, (record) => {
            record.seats = { room: ["Alice Example,Bea"], remote: [] };
        });
        await seat("Alice Example,Bea", "Alice Example");
        expect(fx.store.read(meeting)?.seats?.room).toEqual(["Alice Example,Bea", "Alice Example"]);
    });

    test("E9 aliases, seats, and an explicit rejection never supply a substitute speaker", async () => {
        const { authorityAt } = await import("./engine/learning/authority");
        const fx = await fixture([
            speakerRange("i1", 4, { speaker: "Alice Example", rules: [MeetingRule.VoiceEmbedding] }),
            term("i2", 5, { scope: "line", proposed: "ADA" }),
        ]);
        const meeting = fx.meeting.id;
        const apply = (action: DecisionAction) => fx.journal.apply({ meeting, actor: person, action });
        await apply({ kind: "rename", label: "Voice", name: "Bob Example" });
        await apply({ kind: "set", seats: { room: [{ name: "Bob Example", fromSec: 4, toSec: 5 }], remote: [] } });
        await apply({ kind: "reject", items: ["i1"] });
        await apply({ kind: "confirm", items: ["i2"] });
        const journal = fx.journal.read(meeting);
        const claims = authorityAt({ journal, asOf: now });
        expect(claims).toMatchObject([
            { item: "i2", target: { kind: "term", scope: "line", atSec: 5 } },
            { item: "i1", disposition: "negative", target: { kind: "speaker-range", speaker: "Alice Example" } },
        ]);
        expect(journal.flatMap((entry) => answeredVoiceTargets(entry, ["Alice Example", "Bob Example"]))).toEqual([]);
        expect(
            authorityAt({
                journal: journal.map((entry) => ({ ...entry, actor: { kind: "unknown" as const } })),
                asOf: now,
            }).map((c) => c.origin)
        ).toEqual(["unverified", "unverified"]);
    });

    test("automatic learning needs the exact clean window and never uses an answer from the target family", async () => {
        const { windowKey } = await import("./engine/learning/material");
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const fx = await voiceAnswerFixture();
        try {
            const line = voiceLineKeys(await fx.opened.meeting())[0]!;
            const hash = await sha256FileAsync(join(fx.store.folder(fx.meeting.id), "voice-fixture.wav"));
            const cut = { sourceSha: hash, track: "source-mic" as const, seat: "mic" as const, fromSec: 0, toSec: 5 };
            const key = windowKey(cut, line, 0);
            expect(windowKey(cut, line, 1)).not.toBe(key);
            expect(windowKey({ ...cut, toSec: 4 }, line, 0)).not.toBe(key);
            expect(windowKey(cut, line + "new", 0)).not.toBe(key);
            expect(windowKey({ ...cut, sourceSha: "a".repeat(64) }, line, 0)).not.toBe(key);
            await fx.store.update(fx.meeting.id, { command: "test", change: "verified audio" }, (draft) => {
                const item = draft.items.find((row) => row.id === "i2")!;
                item.evidence = { ...item.evidence, cleanWindow: key };
            });
            const token = (await fx.answer()).entry!.token;
            await fx.learn(token);
            // The question addressed two original lines. Only the first has a physical proof.
            expect(readVoiceLibrary().library.samples.map((s) => s.fromSec)).toEqual([0]);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const view = (record: MeetingRecord) => RecordingProfiles.read(fx.store, record, "verified");
            expect(view(next)?.view.library.samples).toHaveLength(1);
            expect(view({ ...next, project: "different" })?.view.library.samples).toHaveLength(0);
            expect(view({ ...next, start: "2026-11-08T17:00:00Z" })?.view.library.samples).toHaveLength(0);
            expect(view({ ...next, id: fx.meeting.id })?.view.library.samples).toHaveLength(0);
            expect(view({ ...next, voiceRootMeeting: fx.meeting.id })?.view.library.samples).toHaveLength(0);
            expect(view({ ...next, project: undefined })).toBeUndefined();
            // The second tier, for guesses only, takes a sample refused only for the project or the date, and never
            // a sample of the same recording.
            expect(view(next)?.guess).toBeUndefined();
            expect(view({ ...next, project: "different" })?.guess?.eligible).toBe(1);
            expect(view({ ...next, start: "2026-11-08T17:00:00Z" })?.guess?.eligible).toBe(1);
            expect(view({ ...next, id: fx.meeting.id })?.guess).toBeUndefined();
            expect(view({ ...next, voiceRootMeeting: fx.meeting.id })?.guess).toBeUndefined();
            // A recording without a project and without people reads everybody, for guesses alone, never itself.
            const everybody = (record: MeetingRecord) => RecordingProfiles.everybody(fx.store, record, "verified");
            const unknown = { ...next, project: undefined, participants: [], seats: undefined };
            expect(everybody(unknown)?.eligible).toBe(1);
            expect(everybody(next)?.eligible).toBe(1);
            expect(everybody({ ...unknown, id: fx.meeting.id })).toBeUndefined();
            const { captureSuggestionRevision } = await import("./engine/input/snapshot");
            const guard = captureSuggestionRevision({ store: fx.store, record: next, profileHistory: true });
            const other = captureSuggestionRevision({
                store: fx.store,
                record: { ...next, project: "different" },
                profileHistory: true,
            });
            expect(guard).not.toThrow();
            appendFileSync(join(fx.store.folder(fx.meeting.id), "voice-backfill.ndjson"), "\n");
            expect(guard).toThrow(StaleSuggestionError);
            expect(other).not.toThrow();
            await fx.journal.revert({ meeting: fx.meeting.id, token, actor: person });
            expect(view(next)?.view.library.samples ?? []).toHaveLength(0);
        } finally {
            fx.restore();
        }
    });

    /** A range another answer decided, on the voice "g1". */
    const answered = (id: string, fromSec: number, speaker: string, token: string) =>
        speakerRange(id, fromSec, {
            speaker,
            status: "confirmed",
            decidedAt: now,
            decision: { token, previous: { status: "suggested" }, actor: { kind: "window" } },
            evidence: { heardVoice: { group: "g1" } },
        });

    test("a confirmed line gives no sample when other answers or ear-named lines give its voice to another person", async () => {
        // The question answers i1 with Alice Example. Each case says what else is known about the voice of i1.
        const cases = [
            { heard: { group: "g1" }, others: [], samples: 2 },
            { heard: { group: "g1" }, others: [answered("i4", 20, "Bob Example", "t1")], samples: 2 },
            // One answer that named two lines is one act: it does not outvote the answer about i1.
            {
                heard: { group: "g1" },
                others: [answered("i4", 20, "Bob Example", "t1"), answered("i5", 25, "Bob Example", "t1")],
                samples: 2,
            },
            {
                heard: { group: "g1" },
                others: [answered("i4", 20, "Bob Example", "t1"), answered("i5", 25, "Bob Example", "t2")],
                samples: 0,
            },
            {
                heard: { group: "g2" },
                others: [answered("i4", 20, "Bob Example", "t1"), answered("i5", 25, "Bob Example", "t2")],
                samples: 2,
            },
            { heard: { group: "g1", earNamed: "Bob Example" }, others: [], samples: 0 },
            {
                heard: { group: "g1", earNamed: "Alice Example" },
                others: [answered("i4", 20, "Bob Example", "t1"), answered("i5", 25, "Bob Example", "t2")],
                samples: 2,
            },
        ];
        for (const { heard, others, samples } of cases) {
            const fx = await voiceAnswerFixture(undefined, others);
            try {
                await fx.store.update(fx.meeting.id, { command: "test", change: "heard voice" }, (draft) => {
                    draft.items.find((row) => row.id === "i1")!.evidence = { heardVoice: heard };
                });
                await fx.learn((await fx.answer()).entry!.token);
                const own = readVoiceLibrary().library.samples.filter((row) => row.project === fx.project);
                expect(own).toHaveLength(samples);
            } finally {
                fx.restore();
            }
        }
    });

    test("a backfill hears the voice of ranges decided before they kept it, and changes no decided item", async () => {
        const { learnMeetingVoices } = await import("./voice-backfill");
        // Two answers gave Bob Example the lines at 10 and 15 s, before a range kept its voice. The question gives
        // Alice Example the lines at 0 and 5 s.
        const older = (id: string, fromSec: number, token: string) => {
            const { evidence: _heard, ...range } = answered(id, fromSec, "Bob Example", token);
            return range;
        };
        const cases = [
            { voices: ["g1", "g1", "g1", "g1"], added: 0 },
            { voices: ["g1", "g2", "g1", "g1"], added: 1 },
            { voices: ["g2", "g2", "g1", "g1"], added: 2 },
        ];
        const rounds = new VoiceRounds();
        for (const { voices, added } of cases) {
            const fx = await voiceAnswerFixture(undefined, [older("i4", 10, "t1"), older("i5", 15, "t2")]);
            try {
                await fx.answer();
                const record = fx.store.read(fx.meeting.id)!;
                const hear = mock(async () => ({
                    cleanWindows: new Map(),
                    mains: new Map(voices.map((group, line) => [line, { group }])),
                }));
                const learn = (job: LearningRun) =>
                    learnMeetingVoices({
                        access: { store: fx.store, config: async () => meetingsConfigSchema.parse({}) },
                        record,
                        project: fx.project,
                        dryRun: job.acquiredBy === "live",
                        job: { ...job, hear },
                    });
                // The learner after a decision stays quick: it hears nothing.
                await learn({ acquiredBy: "live" });
                expect(hear).not.toHaveBeenCalled();
                await rounds.close(rounds.open() ?? { since: now, last: now, meetings: {} });
                const [row] = await learn({ acquiredBy: "backfill" });
                expect(Object.keys(rounds.open()?.meetings ?? {})).toEqual(added > 0 ? [fx.meeting.id] : []);
                expect(hear).toHaveBeenCalledTimes(1);
                expect(row).toMatchObject({ person: "Alice Example", added });
                expect(Object.values(row!.skipped).reduce((sum, count) => sum + count, 0)).toBe(2 - added);
                expect(fx.store.read(fx.meeting.id)!.items).toEqual(record.items);
            } finally {
                fx.restore();
            }
        }
    });

    test("a backfill into an empty library keeps to the model of its first sample, and skips the other one", async () => {
        const { learnMeetingVoices } = await import("./voice-backfill");
        const fx = await voiceAnswerFixture();
        const usual = fx.embed.getMockImplementation()!;
        fx.embed.mockImplementation(async (options) =>
            (await usual(options)).map((line) => ({
                ...line,
                channels: line.channels.map((channel) =>
                    channel.quality === "ready" && line.index > 0 ? { ...channel, model: "other-model" } : channel
                ),
            }))
        );
        try {
            await fx.answer();
            expect(readVoiceLibrary().library.samples).toEqual([]);
            const [row] = await learnMeetingVoices({
                access: { store: fx.store, config: async () => meetingsConfigSchema.parse({}) },
                record: fx.store.read(fx.meeting.id)!,
                project: fx.project,
                dryRun: false,
                job: { acquiredBy: "backfill", hear: async () => ({ cleanWindows: new Map(), mains: new Map() }) },
            });
            expect(row).toMatchObject({
                added: 1,
                skipped: { "sample uses a different voice model from the project": 1 },
            });
            const { library } = readVoiceLibrary();
            expect(library.samples.filter((sample) => sample.project === fx.project)).toHaveLength(1);
            expect(library.model).toBe("fixture-model");
        } finally {
            fx.restore();
        }
    });

    test("a decision that cannot be saved says whose older voice samples it could not put back", async () => {
        const fx = await fixture(lookAlikes());
        const answer = { kind: "answer", question: "Q1", answer: "ADO" } as const;
        const people = ["Alice Example"];
        const transition = spyOn(voiceSamplesModule, "transitionAnsweredVoiceSamples").mockImplementation(() => ({
            rollback: () => people,
            notRestored: [],
            removed: [],
            added: 0,
        }));
        const apply = () => fx.journal.apply({ meeting: fx.meeting.id, action: answer, actor: person });
        // A folder where the journal file goes: the append fails after the voices changed.
        mkdirSync(fx.journal.path(fx.meeting.id));
        try {
            await expect(apply()).rejects.toThrow(/older voice samples of Alice Example .*voices backfill/);
            people.length = 0;
            await expect(apply()).rejects.not.toThrow("older voice samples");
        } finally {
            transition.mockRestore();
        }
    });

    test("the next meeting no longer reads a sample that later answers contradict", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const fx = await voiceAnswerFixture();
        try {
            await fx.store.update(fx.meeting.id, { command: "test", change: "heard voice" }, (draft) => {
                draft.items.find((row) => row.id === "i1")!.evidence = { heardVoice: { group: "g1" } };
            });
            await fx.learn((await fx.answer()).entry!.token);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified");
            expect(read()?.guess?.eligible).toBe(2);
            await fx.store.update(fx.meeting.id, { command: "test", change: "later answers" }, (draft) => {
                draft.items.push(
                    meetingItemSchema.parse(answered("i4", 20, "Bob Example", "t1")),
                    meetingItemSchema.parse(answered("i5", 25, "Bob Example", "t2"))
                );
            });
            expect(read()?.guess).toBeUndefined();
            expect(read()?.exclusions).toEqual({ contradicted: 2 });
        } finally {
            fx.restore();
        }
    });

    /** The question still covers the lines at 0 and 5 s. Its target is the first one alone. */
    const decideFirstLine = (fx: Awaited<ReturnType<typeof voiceAnswerFixture>>) =>
        fx.store.update(fx.meeting.id, { command: "test", change: "one decided line" }, (draft) => {
            Object.assign(draft.items.find((row) => row.id === "i1")!, { toSec: 0 });
        });

    test("an answer teaches the lines it decided, not the lines of other people between them", async () => {
        const fx = await voiceAnswerFixture();
        try {
            await decideFirstLine(fx);
            await fx.learn((await fx.answer()).entry!.token);
            expect(fx.embed.mock.calls.flatMap(([{ lines }]) => lines.map(({ index }) => index))).toEqual([0]);
        } finally {
            fx.restore();
        }
    });

    test("an older sample of a line that its answer did not decide counts nowhere", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { listProjectVoices } = await import("./voices");
        const fx = await voiceAnswerFixture();
        try {
            await fx.learn((await fx.answer()).entry!.token);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified");
            expect(read()?.guess?.eligible).toBe(2);
            await decideFirstLine(fx);
            expect(read()?.exclusions).toEqual({ "clean-window-absent": 1, "line-not-decided": 1 });
            expect(read()?.guess?.eligible).toBe(1);
            // The listing says which one. A move to another person says nothing about the sound, so it stays out.
            const marked = async () =>
                (await listProjectVoices({ store: fx.store, project: fx.project })).people.flatMap((row) =>
                    row.samples.flatMap((one) => (one.otherLine ? [{ id: one.id, at: one.fromSec }] : []))
                );
            const [other] = await marked();
            expect(other).toMatchObject({ at: 5 });
            correctVoiceSample({ kind: "move", id: other!.id, to: { name: "Bob Example" } });
            expect(await marked()).toHaveLength(1);
            expect(read()?.guess?.eligible).toBe(1);
        } finally {
            fx.restore();
        }
    });

    test("a sample of a line leaves the meeting whose voice was told apart from the line's voice", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { VoicesApart } = await import("./shared-voices/apart");
        const fx = await voiceAnswerFixture();
        try {
            await fx.learn((await fx.answer()).entry!.token);
            await fx.store.update(fx.meeting.id, { command: "test", change: "a voice" }, (draft) => {
                for (const item of draft.items.filter((one) => one.kind === "speaker-range")) {
                    item.evidence = { ...item.evidence, voiceGroup: "voice-a", seat: "mic", endSec: item.fromSec + 10 };
                }
            });
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = (id: string) => RecordingProfiles.read(fx.store, { ...next, id }, "verified");
            const places = [
                { meeting: fx.meeting.id, voice: "voice-a", atSec: 0 },
                [{ meeting: next.id, voice: "voice-b", atSec: 0 }],
            ] as const;
            expect(read(next.id)?.guess?.eligible).toBe(2);
            await new VoicesApart(fx.store.root).set(places[0], places[1], true);
            expect(read(next.id)?.guess?.eligible ?? 0).toBe(0);
            expect(read(next.id)?.exclusions).toEqual({ "told-apart": 2 });
            expect(read("another")?.guess?.eligible).toBe(2);
            await new VoicesApart(fx.store.root).set(places[0], places[1], false);
            expect(read(next.id)?.guess?.eligible).toBe(2);
        } finally {
            fx.restore();
        }
    });
    test("a line of several voices teaches nothing, and a sample that it gave before counts nowhere", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { listProjectVoices } = await import("./voices");
        const fx = await voiceAnswerFixture();
        try {
            const { entry } = await fx.answer();
            await fx.learn(entry!.token);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified");
            expect(read()?.guess?.eligible).toBe(2);
            const journal = withTranscript(fx, () => new Date(Date.parse(now) + 1000));
            const said = await journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "assign", several: true, lines: [{ atSec: 5 }] },
                actor: person,
            });
            expect(read()?.guess?.eligible).toBe(1);
            expect(read()?.exclusions).toEqual({ "clean-window-absent": 1, "clean-window-false": 1 });
            const { people } = await listProjectVoices({ store: fx.store, project: fx.project });
            expect(
                people.flatMap((row) => row.samples.map((one) => [one.fromSec, one.severalVoices ?? false]))
            ).toEqual([
                [0, false],
                [5, true],
            ]);

            const library = readVoiceLibrary().library.samples.map((one) => one.id);
            for (const id of library) {
                correctVoiceSample({ kind: "remove", ids: [id] });
            }
            fx.embed.mockClear();
            await fx.learn(entry!.token);
            expect(fx.embed.mock.calls.flatMap(([{ lines }]) => lines.map(({ index }) => index))).not.toContain(1);

            await journal.revert({ meeting: fx.meeting.id, token: said.entry!.token, actor: person });
            expect(fx.store.read(fx.meeting.id)?.speakers).not.toHaveProperty("assignments");
        } finally {
            fx.restore();
        }
    });

    test("a line of another label between the decided lines of an answer is not one that it decided", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { listProjectVoices } = await import("./voices");
        const fx = await voiceAnswerFixture();
        try {
            await fx.learn((await fx.answer()).entry!.token);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified");
            const marked = async () =>
                (await listProjectVoices({ store: fx.store, project: fx.project })).people.flatMap((row) =>
                    row.samples.flatMap((one) => (one.otherLine ? [one.fromSec] : []))
                );
            // Without a copy of the source only the seconds of the range can answer.
            expect(read()?.guess?.eligible).toBe(2);
            const ref = { sourceId: "fixture", sourceMeetingId: "planning" };
            await fx.store.update(fx.meeting.id, { command: "test", change: "source" }, (draft) => {
                draft.sources.fixture = { meetingId: ref.sourceMeetingId };
            });
            const said = await fx.opened.meeting();
            const copy = (labels: string[]) =>
                saveSourceCopy(fx.store.folder(fx.meeting.id), "meeting", ref, {
                    ...said,
                    transcript: said.transcript.map((line, index) => ({ ...line, speaker: labels[index] ?? "Voice" })),
                });
            copy(["Voice", "Voice"]);
            expect(read()?.guess?.eligible).toBe(2);
            expect(await marked()).toEqual([]);
            copy(["Voice", "Another"]);
            expect(read()?.guess?.eligible).toBe(1);
            expect(read()?.exclusions).toEqual({ "clean-window-absent": 1, "line-not-decided": 1 });
            expect(await marked()).toEqual([5]);
        } finally {
            fx.restore();
        }
    });

    interface HeardCase {
        name: string;
        alice: number[];
        bob: number[];
        heard: number;
        marks: Array<{ at: number; soundsLike?: string; otherLine?: true; nearHeard?: number }>;
        guesses: number;
        exclusions: Record<string, number>;
    }

    // The fixture hears [1, 0] on both lines that name Alice. Her answer decided the first line alone.
    test.each<HeardCase>([
        {
            name: "near her own heard samples it is trusted, also of a line that no answer decided",
            alice: [1, 0.1],
            bob: [0, 1],
            heard: 2,
            marks: [
                { at: 0, nearHeard: 2 },
                { at: 5, nearHeard: 2 },
            ],
            guesses: 6,
            exclusions: { "clean-window-absent": 1, "near-heard": 1, "hand-enrolled": 4 },
        },
        {
            name: "near the heard samples of another person it is doubted, and two of them are enough",
            alice: [0, 1],
            bob: [1, 0.1],
            heard: 2,
            marks: [
                { at: 0, soundsLike: "Bob Example", nearHeard: 2 },
                { at: 5, soundsLike: "Bob Example", nearHeard: 2, otherLine: true },
            ],
            guesses: 4,
            exclusions: { "sounds-like-another": 2, "hand-enrolled": 4 },
        },
        {
            name: "with one heard sample of her the other checks decide",
            alice: [0, 1],
            bob: [1, 0.1],
            heard: 1,
            marks: [{ at: 0 }, { at: 5, otherLine: true }],
            guesses: 5,
            exclusions: { "clean-window-absent": 1, "line-not-decided": 1, "hand-enrolled": 4 },
        },
    ])("a sample that nobody heard: $name", async ({ alice, bob, heard, marks, guesses, exclusions }) => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { listProjectVoices } = await import("./voices");
        const fx = await voiceAnswerFixture();
        try {
            await fx.learn((await fx.answer()).entry!.token);
            await decideFirstLine(fx);
            const enrolled = (name: string, fromSec: number, embedding: number[]) => {
                const print = spokenAt(fx.meeting.id, fromSec, embedding);
                const added = insertVoiceSample({
                    project: fx.project,
                    owner: { name },
                    print,
                    model: "fixture-model",
                    origin: "enrol",
                    acquiredBy: "manual",
                    source: sourceForVoicePrint(print),
                });
                return added.status === "added" ? [added.id] : [];
            };
            const hear = (name: string, atSec: number, samples: SampleId[]) =>
                fx.journal.apply({
                    meeting: fx.meeting.id,
                    action: {
                        kind: "assign",
                        person: name,
                        stretches: [{ label: "Voice", fromSec: atSec, toSec: atSec }],
                        samples,
                    },
                    actor: person,
                });
            await hear(
                "Alice Example",
                10,
                [100, 110].flatMap((at) => enrolled("Alice Example", at, alice)).slice(0, heard)
            );
            await hear(
                "Bob Example",
                15,
                [200, 210].flatMap((at) => enrolled("Bob Example", at, bob))
            );

            const { people } = await listProjectVoices({ store: fx.store, project: fx.project });
            const listed: HeardCase["marks"] = people.flatMap((row) =>
                row.samples.flatMap(({ origin, fromSec: at, soundsLike, otherLine, nearHeard }) =>
                    origin === "answer" ? [{ at, soundsLike, otherLine, nearHeard }] : []
                )
            );
            expect(listed).toEqual(marks);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = RecordingProfiles.read(fx.store, next, "verified", "enrolments");
            expect(read?.exclusions).toEqual(exclusions);
            // A name that is applied never rests on this comparison.
            expect(read?.view.library.samples).toEqual([]);
            expect(read?.guess?.eligible).toBe(guesses);
        } finally {
            fx.restore();
        }
    });

    test("a person who played a doubted sample settles it: it supports guesses for the person they named", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { listProjectVoices } = await import("./voices");
        const fx = await voiceAnswerFixture();
        try {
            await fx.learn((await fx.answer()).entry!.token);
            await decideFirstLine(fx);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified");
            const rows = async () =>
                (await listProjectVoices({ store: fx.store, project: fx.project })).people.flatMap((row) =>
                    row.samples.map((one) => [row.person, one.fromSec, one.otherLine ?? false, one.heard ?? false])
                );
            const other = readVoiceLibrary().library.samples.find((one) => one.fromSec === 5)!;
            // Every decision is a later act, as in a real meeting.
            let tick = 1;
            const journal = withTranscript(fx, () => new Date(Date.parse(now) + 1000 * tick++));
            const hear = (name: string, actor: DecisionActor) =>
                journal.apply({
                    meeting: fx.meeting.id,
                    action: {
                        kind: "assign",
                        person: name,
                        stretches: [{ label: "Voice", fromSec: 5, toSec: 5 }],
                        samples: [other.id],
                    },
                    actor,
                });
            // An agent hears nothing.
            await hear("Alice Example", { kind: "agent", harness: "fixture", session: "s1" });
            expect(read()?.exclusions).toEqual({ "clean-window-absent": 1, "line-not-decided": 1 });
            // The line has this name already, and the person's own answer still gets its entry.
            const right = await hear("Alice Example", person);
            expect(read()?.exclusions).toEqual({ "clean-window-absent": 1, heard: 1 });
            expect(read()?.guess?.eligible).toBe(2);
            expect(await rows()).toEqual([
                ["Alice Example", 0, false, false],
                ["Alice Example", 5, false, true],
            ]);
            // `items recheck` can open the old question again. The heard sample stands on the hearing, the other one falls.
            const answered = structuredClone(fx.store.read(fx.meeting.id)!.items);
            const setItems = (items: MeetingItem[]) =>
                fx.store.update(fx.meeting.id, { command: "test", change: "items" }, (draft) => {
                    draft.items = items;
                });
            await setItems(
                answered.map((item) =>
                    item.kind === "question"
                        ? { ...item, status: "suggested", answer: undefined, decidedAt: undefined, decision: undefined }
                        : item
                )
            );
            expect(read()?.guess).toMatchObject({ eligible: 1, exclusions: { "item-not-confirmed": 1 } });
            await setItems(answered);
            await journal.revert({ meeting: fx.meeting.id, token: right.entry!.token, actor: person });
            expect(read()?.guess?.eligible).toBe(1);
            // The person hears Bob: the sample counts once it is moved to him.
            await hear("Bob Example", person);
            expect(read()?.guess?.eligible).toBe(1);
            correctVoiceSample({ kind: "move", id: other.id, to: { name: "Bob Example" } });
            expect(read()?.guess?.eligible).toBe(2);
            expect(await rows()).toContainEqual(["Bob Example", 5, false, true]);
        } finally {
            fx.restore();
        }
    });

    /** The proof of a part of line 0, spoken by the voice "g1", as a finish keeps it on the asked question. */
    const partOfLine = async (fx: Awaited<ReturnType<typeof voiceAnswerFixture>>, fromSec: number, toSec: number) => {
        const { sampleProof } = await import("./engine/learning/heard-voice");
        return sampleProof(
            { side: "mic", wholeVoice: false },
            { fromSec, toSec, group: "g1" },
            {
                sourceSha: await sha256FileAsync(join(fx.store.folder(fx.meeting.id), "voice-fixture.wav")),
                lineKey: voiceLineKeys(await fx.opened.meeting())[0]!,
                channel: 0,
            }
        );
    };
    const offerPart = async (
        fx: Awaited<ReturnType<typeof voiceAnswerFixture>>,
        options: { cleanWindow?: unknown; range?: Record<string, unknown> } = {}
    ) => {
        const cleanWindow = options.cleanWindow ?? (await partOfLine(fx, 2, 4.5));
        await fx.store.update(fx.meeting.id, { command: "test", change: "offered part" }, (draft) => {
            draft.items.find((row) => row.id === "i2")!.evidence = { transcriptLine: 0, cleanWindow };
            draft.items.find((row) => row.id === "i1")!.evidence = { transcriptLine: 0, ...options.range };
        });
    };

    test("a sample of a line with an offered part is cut from that part, and it supports guesses only", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { voiceSample } = await import("./voices");
        const fx = await voiceAnswerFixture();
        try {
            await offerPart(fx, { range: { heardVoice: { group: "g1" } } });
            const token = (await fx.answer()).entry!.token;
            await fx.learn(token);
            // The print, and nothing of the rest of the line or of the second line the question covers. The proof was
            // measured on the source's own track, so the recorder's file is not asked.
            expect(fx.embed.mock.calls.flatMap(([{ lines }]) => lines)).toEqual([
                { index: 0, fromSec: 2, toSec: 4.5, seat: "mic", track: "source-mic" },
            ]);
            const { samples } = readVoiceLibrary().library;
            expect(samples).toMatchObject([{ owner: { name: "Alice Example" }, fromSec: 2, toSec: 4.5 }]);
            // What a person hears for the sample is the part as well.
            const path = join(fx.store.folder(fx.meeting.id), "voice-fixture.wav");
            const slice = mock((asked: { fromSec: number; toSec: number }) => ({
                path,
                track: "source-mic" as const,
                fileFromSec: asked.fromSec,
                fileToSec: asked.toSec,
                clock: "source" as const,
            }));
            const sound = spyOn(fx.opened, "sound").mockResolvedValue({ tracks: [], slice });
            const played = voiceSample({ store: fx.store, id: samples[0]!.id });
            expect(await played.finally(() => sound.mockRestore())).toMatchObject({ fileFromSec: 2, fileToSec: 4.5 });

            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified");
            expect(read()?.view.library.samples).toEqual([]);
            expect(read()?.exclusions).toEqual({ stretch: 1 });
            expect(read()?.guess?.eligible).toBe(1);
            // The proof holds these seconds only.
            await offerPart(fx, { cleanWindow: await partOfLine(fx, 2, 4) });
            expect(read()?.exclusions).toEqual({ "clean-window-other": 1 });
            expect(read()?.guess).toBeUndefined();
        } finally {
            fx.restore();
        }
    });

    test("an offered part teaches nothing when its proof, its line or the other answers give it to somebody else", async () => {
        const { windowKey } = await import("./engine/learning/material");
        const cases = [
            { name: "one other answer on its voice is a tie", votes: 1, samples: 1 },
            { name: "two other answers name another person", votes: 2, samples: 0 },
            { name: "another voice leads the line", votes: 0, range: { heardVoice: { group: "g2" } }, samples: 0 },
            { name: "the key is the key of a whole line", votes: 0, wholeKey: true, samples: 0 },
        ];
        for (const { name, votes, range, wholeKey, samples } of cases) {
            const others = [10, 15].slice(0, votes).map((sec, i) => answered(`i${i + 4}`, sec, "Bob Example", `t${i}`));
            const fx = await voiceAnswerFixture(undefined, others);
            try {
                const proof = await partOfLine(fx, 2, 4.5);
                const cut = {
                    sourceSha: await sha256FileAsync(join(fx.store.folder(fx.meeting.id), "voice-fixture.wav")),
                    seat: "mic" as const,
                    track: "source-mic" as const,
                    fromSec: 2,
                    toSec: 4.5,
                };
                const key = windowKey(cut, voiceLineKeys(await fx.opened.meeting())[0]!, 0);
                await offerPart(fx, {
                    range,
                    ...(wholeKey && typeof proof === "object" ? { cleanWindow: { ...proof, key } } : {}),
                });
                await fx.learn((await fx.answer()).entry!.token);
                const own = readVoiceLibrary().library.samples.filter((row) => row.project === fx.project);
                expect({ name, samples: own.length }).toEqual({ name, samples });
            } finally {
                fx.restore();
            }
        }
    });

    test("two decisions that want one cut from different tracks each get the sound they asked for", async () => {
        const { prepareVoicePrints } = await import("./voice-samples");
        // Both questions are about line 0. Only the first one has a proof, which names the source's own track.
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i4", 0),
            question("i5", {
                about: "speaker",
                heard: undefined,
                fromSec: 0,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i4"],
            }),
        ]);
        try {
            await decideFirstLine(fx);
            await fx.store.update(fx.meeting.id, { command: "test", change: "a proof" }, (draft) => {
                const item = draft.items.find((row) => row.id === "i2")!;
                item.evidence = { ...item.evidence, cleanWindow: "proof" };
            });
            const people = ["Alice Example", "Bob Example"];
            const proven = answeredVoiceTargets((await fx.answer()).entry!, people);
            const { entry } = await fx.journal.apply({
                meeting: fx.meeting.id,
                actor: person,
                action: { kind: "answer", question: "i5", answer: "Alice Example" },
            });
            const plain = answeredVoiceTargets(entry!, people);
            expect([proven.length, plain.length]).toEqual([1, 1]);
            for (const targets of [
                [...proven, ...plain],
                [...plain, ...proven],
            ]) {
                fx.embed.mockClear();
                await prepareVoicePrints(fx.opened, targets, { dryRun: true });
                const passes = fx.embed.mock.calls.map(([{ lines }]) =>
                    lines.map(({ index, track }) => [index, track])
                );
                expect(passes.toSorted((a) => (a[0]?.[1] ? -1 : 1))).toEqual([[[0, "source-mic"]], [[0, undefined]]]);
            }

            // Two decisions that want the same track share one pass.
            fx.embed.mockClear();
            await prepareVoicePrints(fx.opened, [...plain, ...plain], { dryRun: true });
            expect(fx.embed).toHaveBeenCalledTimes(1);
        } finally {
            fx.restore();
        }
    });

    test.each([
        ["with a saved copy of the source", true],
        ["without one", false],
    ])(
        "a later decision on one range of an answer takes its own samples only, not those of another label inside its seconds, %s",
        async (_, copied) => {
            const fx = await voiceAnswerFixture(undefined, [
                speakerRange("i4", 0, { toSec: 10 }),
                speakerRange("i5", 5, { label: "Other" }),
                question("i6", {
                    about: "speaker",
                    heard: undefined,
                    fromSec: 0,
                    toSec: 15,
                    choices: ["Alice Example", "Bob Example"],
                    decides: ["i4", "i5"],
                }),
            ]);
            try {
                const said = await fx.opened.meeting();
                const transcript = said.transcript.map((line, index) =>
                    index === 1 ? { ...line, speaker: "Other" } : line
                );
                const heard = { ...said, transcript };
                const meeting = spyOn(fx.opened, "meeting").mockResolvedValue(heard);
                openRestores.push(() => meeting.mockRestore());
                const ref = { sourceId: "fixture", sourceMeetingId: said.sourceMeetingId };
                await fx.store.update(fx.meeting.id, { command: "test", change: "source" }, (draft) => {
                    draft.sources.fixture = { meetingId: ref.sourceMeetingId };
                });
                if (copied) {
                    saveSourceCopy(fx.store.folder(fx.meeting.id), "meeting", ref, heard);
                }

                const { entry } = await fx.journal.apply({
                    meeting: fx.meeting.id,
                    actor: person,
                    action: { kind: "answer", question: "i6", answer: "Alice Example" },
                });
                await fx.learn(entry!.token);
                const samples = () =>
                    readVoiceLibrary()
                        .library.samples.map((one) => one.fromSec)
                        .toSorted((a, b) => a - b);
                expect(samples()).toEqual([0, 5, 10]);
                const later = await fx.journal.apply({
                    meeting: fx.meeting.id,
                    actor: person,
                    action: { kind: "reject", items: ["i4"] },
                });
                expect(samples()).toEqual([5]);
                await fx.journal.revert({ meeting: fx.meeting.id, token: later.entry!.token, actor: person });
                expect(samples()).toEqual([0, 5, 10]);
            } finally {
                fx.restore();
            }
        }
    );

    test("a later decision on the line takes back the sample of an offered part that starts late in it", async () => {
        const fx = await voiceAnswerFixture();
        try {
            await fx.store.update(fx.meeting.id, { command: "test", change: "a range of one second" }, (draft) => {
                const range = draft.items.find((row) => row.id === "i1")!;
                if (range.kind === "speaker-range") {
                    range.toSec = 0;
                }
            });
            await offerPart(fx);
            await fx.learn((await fx.answer()).entry!.token);
            expect(readVoiceLibrary().library.samples).toHaveLength(1);
            await fx.journal.apply({
                meeting: fx.meeting.id,
                actor: person,
                action: { kind: "reject", items: ["i1"] },
            });
            expect(readVoiceLibrary().library.samples).toEqual([]);
        } finally {
            fx.restore();
        }
    });

    test("a person's whole voice and an offered part of it count once", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { keepHeardVoices } = await import("./engine/learning/whole-voices");
        const fx = await voiceAnswerFixture();
        try {
            await offerPart(fx);
            const { entry } = await fx.journal.apply({
                meeting: fx.meeting.id,
                actor: { kind: "window" },
                action: { kind: "answer", question: "i2", answer: "Alice Example" },
            });
            await fx.learn(entry!.token);
            const config = meetingsConfigSchema.parse({ meetings: { voices: { wholeVoices: "answers" } } });
            const sourceSha = await sha256FileAsync(join(fx.store.folder(fx.meeting.id), "voice-fixture.wav"));
            const keep = (sha: string) =>
                keepHeardVoices({
                    store: fx.store,
                    record: fx.store.read(fx.meeting.id)!,
                    config,
                    heard: {
                        version: 1,
                        voices: [
                            {
                                group: "g1",
                                model: "fixture-model",
                                seconds: 60,
                                sourceSha: sha,
                                seat: "mic",
                                track: "source-mic",
                                vector: [1, 0],
                            },
                        ],
                        lines: [{ index: 0, label: "Voice", fromSec: 0, toSec: 5, group: "g1", seconds: 4 }],
                    },
                });
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const guess = (on: boolean) =>
                RecordingProfiles.read(fx.store, next, "verified", "answers", () => ({ answers: on, facts: false }))
                    ?.guess;
            const origins = (on: boolean) =>
                guess(on)
                    ?.voiceLibrary()
                    .library.samples.map((row) => row.origin);
            keep(sourceSha);
            expect(origins(false)).toEqual(["answer"]);
            expect(origins(true)).toEqual(["voice"]);
            expect(guess(true)?.exclusions).toEqual({ "in-whole-voice": 1 });
            // Another recording's voice is another sound.
            keep("d".repeat(64));
            expect(origins(true)?.toSorted()).toEqual(["answer", "voice"]);
        } finally {
            fx.restore();
        }
    });

    /** A print of the fixture's microphone at `fromSec`, on another sound than the answered lines. */
    const spokenAt = (meeting: string, fromSec: number, embedding: number[]): VoicePrint => ({
        meeting,
        fromSec,
        toSec: fromSec + 4,
        seat: "mic",
        track: "source-mic",
        sourceSha: "a".repeat(64),
        embedding,
        confirmedAt: now,
    });

    test("a sample that sounds like another person is saved and listed with that name, and neither tier takes it", async () => {
        const { doubtfulSamples } = await import("./engine/learning/doubtful-samples");
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { listProjectVoices } = await import("./voices");
        const fx = await voiceAnswerFixture();
        try {
            const enrol = (name: string, fromSec: number, embedding: number[]) => {
                const print = spokenAt(fx.meeting.id, fromSec, embedding);
                insertVoiceSample({
                    project: fx.project,
                    owner: { name },
                    print,
                    model: "fixture-model",
                    origin: "enrol",
                    acquiredBy: "manual",
                    source: sourceForVoicePrint(print),
                });
            };
            // Alice's voice is [0, 1]. The fixture hears [1, 0], Bob's voice, on both lines that name her.
            for (const at of [100, 110, 120, 130]) {
                enrol("Alice Example", at, [0, 1]);
                enrol("Bob Example", at + 100, [1, 0.1]);
            }
            await fx.learn((await fx.answer()).entry!.token);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified", "enrolments");
            const marked = async () =>
                (await listProjectVoices({ store: fx.store, project: fx.project })).people.flatMap((row) =>
                    row.samples.flatMap((one) => (one.soundsLike ? [[row.person, one.fromSec, one.soundsLike]] : []))
                );
            // Four samples are too few to doubt somebody else's.
            expect(await marked()).toEqual([]);
            expect(read()?.guess?.eligible).toBe(10);
            enrol("Bob Example", 240, [1, 0.1]);
            expect(await marked()).toEqual([
                ["Alice Example", 0, "Bob Example"],
                ["Alice Example", 5, "Bob Example"],
            ]);
            expect(readVoiceLibrary().library.samples).toHaveLength(11);
            expect(read()?.exclusions).toEqual({ "sounds-like-another": 2, "hand-enrolled": 9 });
            expect(read()?.guess).toMatchObject({ eligible: 9, exclusions: { "sounds-like-another": 2 } });
            // The person who played one of the two samples knows better than the comparison.
            const played = readVoiceLibrary().library.samples.find(
                (row) => row.origin === "answer" && row.fromSec === 5
            )!;
            const heard = await fx.journal.apply({
                meeting: fx.meeting.id,
                action: {
                    kind: "assign",
                    person: "Alice Example",
                    stretches: [{ label: "Voice", fromSec: 5, toSec: 5 }],
                    samples: [played.id],
                },
                actor: person,
            });
            expect(await marked()).toEqual([["Alice Example", 0, "Bob Example"]]);
            expect(read()?.guess).toMatchObject({ eligible: 10, exclusions: { "sounds-like-another": 1 } });
            await fx.journal.revert({ meeting: fx.meeting.id, token: heard.entry!.token, actor: person });
            // The only sample of a person is never doubted: nothing says what that person sounds like.
            const { samples } = readVoiceLibrary().library;
            const bobs = samples.filter((one) => one.owner.name === "Bob Example");
            const [one, other] = samples.filter((sample) => sample.origin === "answer");
            const byName = (a: { name: string }, b: { name: string }) => a.name === b.name;
            expect(doubtfulSamples([...bobs, one!], byName).size).toBe(0);
            // A second cut of the same sound is no second voice.
            const copy = { ...one!, id: other!.id };
            expect(doubtfulSamples([...bobs, one!, copy], byName).size).toBe(0);
            // A sample of a line that no answer was about counts nowhere, so it is not doubted, and it doubts no other one.
            await decideFirstLine(fx);
            expect(await marked()).toEqual([["Alice Example", 0, "Bob Example"]]);
            expect(read()?.exclusions).toMatchObject({ "line-not-decided": 1, "sounds-like-another": 1 });
        } finally {
            fx.restore();
        }
    });

    test.each([
        { lines: [0], samples: [["Alice Example", 5]], names: ["Bob Example", "Alice Example"] },
        { lines: [0, 1], samples: [], names: ["Bob Example", "Bob Example"] },
    ])(
        "P17 an answer about contradicted lines $lines changes them, their samples follow, and Undo restores both",
        async (row) => {
            const fx = await voiceAnswerFixture();
            try {
                await fx.learn((await fx.answer()).entry!.token);
                const samples = () =>
                    readVoiceLibrary()
                        .library.samples.map((one) => [one.owner.name, one.fromSec] as const)
                        .sort((a, b) => a[1] - b[1]);
                const taught = samples();
                expect(taught).toEqual([
                    ["Alice Example", 0],
                    ["Alice Example", 5],
                ]);
                const asked = question("i4", {
                    about: "speaker",
                    heard: undefined,
                    fromSec: 0,
                    toSec: 10,
                    choices: ["Bob Example", "Alice Example"],
                    decides: ["i1"],
                    suggestedAt: "2099-01-01T00:00:00.000Z",
                    clip: { fromSec: 0, toSec: 5 },
                    evidence: {
                        reason: CONTRADICTED_ANSWER,
                        reviewOnly: true,
                        cleanWindow: false,
                        contradiction: {
                            voice: "Bob Example",
                            answer: "Alice Example",
                            source: "voice",
                            lines: row.lines.map((index) => ({
                                index,
                                item: "i1",
                                label: "Voice",
                                fromSec: index * 5,
                                endSec: index * 5 + 5,
                                whole: row.lines.length === 2,
                            })),
                        },
                    },
                });
                await fx.store.update(fx.meeting.id, { command: "test", change: "a contradiction" }, (draft) => {
                    draft.items.push(meetingItemSchema.parse(asked));
                });
                const state = () => fx.store.read(fx.meeting.id)!.items;
                const names = () =>
                    [0, 5].map(
                        (at) =>
                            strongestRange(
                                state().flatMap((item) =>
                                    item.kind === "speaker-range" && item.fromSec <= at && item.toSec >= at
                                        ? [item]
                                        : []
                                )
                            )?.speaker
                    );
                const answer = (text: string) =>
                    fx.journal.apply({
                        meeting: fx.meeting.id,
                        action: { kind: "answer", question: "i4", answer: text },
                        actor: person,
                    });
                const before = state();
                const record = fx.store.read(fx.meeting.id)!;
                const open = record.items.find(
                    (item): item is QuestionItem => item.id === "i4" && item.kind === "question"
                )!;
                const { transcript } = await fx.opened.meeting();
                // Every door lists only the lines that change, and a Listen round never gives the doubted answer again.
                expect(
                    decidedLines({ record, question: open, transcript: new TranscriptLines(transcript) }).map(
                        ({ index }) => index
                    )
                ).toEqual([...row.lines]);
                const known = new KnownSpeakerAnswers({ store: fx.store, transcript: async () => transcript });
                expect((await known.find(record, { ...open, evidence: {} }))?.name).toBe("Alice Example");
                expect(await known.find(record, open)).toBeUndefined();

                // The person of the earlier answer keeps the lines, and so does a skip; a refusal of both people is no answer.
                const { i4: _open, ...others } = Object.fromEntries(before.map((item) => [item.id, item]));
                const kept = await answer("Alice Example");
                const { i4: closed, ...untouched } = Object.fromEntries(state().map((item) => [item.id, item]));
                expect([closed!.status, untouched]).toEqual(["confirmed", others]);
                expect(samples()).toEqual(taught);
                await fx.journal.revert({ meeting: fx.meeting.id, token: kept.entry!.token, actor: person });
                expect((await answer("none of these")).skipped).toHaveLength(1);
                expect(state()).toEqual(before);

                const changed = await answer("Bob Example");
                expect(names()).toEqual([...row.names]);
                expect(samples()).toEqual(row.samples.map(([name, at]) => [name, at]));
                expect(state().find((item) => item.id === "i3")).toEqual(before.find((item) => item.id === "i3"));

                await fx.journal.revert({ meeting: fx.meeting.id, token: changed.entry!.token, actor: person });
                expect(state()).toEqual(before);
                expect(samples()).toEqual(taught);
            } finally {
                fx.restore();
            }
        }
    );

    test("a migrated sample supports guesses while a person's answer names its owner, and never the strict tier", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const fx = await voiceAnswerFixture();
        try {
            const print = (fromSec: number) => ({ ...spokenAt(fx.meeting.id, fromSec, [1, 0]), question: "i2" });
            mkdirSync(toolDataDir("meetings", "voices"), { recursive: true });
            writeFileSync(
                toolDataDir("meetings", "voices", `${fx.project}.json`),
                SafeJSON.stringify({
                    version: 1,
                    model: "fixture-model",
                    people: { "Alice Example": { samples: [print(0)] }, "Bob Example": { samples: [print(5)] } },
                })
            );
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = (record: MeetingRecord = next) => RecordingProfiles.read(fx.store, record, "verified");
            const agent = { kind: "agent", harness: "fixture", session: null } as const;
            const action = { kind: "answer", question: "i2", answer: "Alice Example" } as const;
            expect(read()?.exclusions).toEqual({ "item-not-confirmed": 2 });
            const reason = 'In chat: "The first clip sounds like Alice."';
            const byAgent = await fx.journal.apply({ meeting: fx.meeting.id, action, actor: agent, reason });
            expect(read()?.guess).toMatchObject({ eligible: 0, exclusions: { "inactive-authority": 1 } });

            // The person approves the agent's answer through a request: the request journal is the proof.
            const adopted = adoptionAction(byAgent.entry!, ["i2"]);
            const row = relayedRowId(fx.meeting.id, "i2", byAgent.entry!.token);
            const shown = { id: row, title: "First clip · Alice Example", quote: relayedQuote(byAgent.entry!) };
            const request = { id: "relayed:voice", rows: [shown] };
            const approved = relayedActor({
                request: { ...request, status: "done", picked: [row], via: "app-window" },
                meeting: fx.meeting.id,
                items: ["i2"],
                earlier: byAgent.entry!,
                action: adopted,
            });
            const adoption = await fx.journal.apply({ meeting: fx.meeting.id, action: adopted, actor: approved });
            expect(read()?.guess).toMatchObject({ eligible: 0, exclusions: { "inactive-authority": 1 } });
            const requests = createRequestJournal();
            await requests.post({
                input: {
                    kind: "notice",
                    id: request.id,
                    title: "Confirm the answer",
                    reason: "An agent recorded this answer from the chat.",
                    rows: request.rows,
                    buttons: { confirm: "Mine", decline: "Not now" },
                },
            });
            await requests.settle(request.id, "done", null, { via: "app-window", method: "click", picked: [row] });
            expect(read()?.guess?.exclusions).not.toHaveProperty("inactive-authority");
            expect(read()?.guess?.eligible).toBe(1);
            await fx.journal.revert({ meeting: fx.meeting.id, token: adoption.entry!.token, actor: person });
            await fx.journal.revert({ meeting: fx.meeting.id, token: byAgent.entry!.token, actor: person });
            await fx.answer();
            // The sample saved under Bob names a line that the person gave to Alice.
            expect(read()?.exclusions).toEqual({ migrated: 1, contradicted: 1 });
            expect(read()?.view.library.samples).toHaveLength(0);
            expect(read()?.guess?.voiceLibrary().library.samples).toMatchObject([
                { origin: "legacy", owner: { name: "Alice Example" } },
            ]);
            expect(read({ ...next, id: fx.meeting.id })?.guess).toBeUndefined();
        } finally {
            fx.restore();
        }
    });

    test.each([
        { by: "a person", actor: { kind: "window" }, doubted: true },
        { by: "an agent", actor: { kind: "agent", harness: "fixture", session: null }, doubted: false },
    ] as const)("samples of another person that $by confirmed doubt a sample: $doubted", async ({ actor, doubted }) => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const rivals = [10, 11, 12, 13, 14];
        const fx = await voiceAnswerFixture(
            undefined,
            rivals.flatMap((sec) => [
                speakerRange(`i${sec * 2}`, sec),
                question(`i${sec * 2 + 1}`, {
                    about: "speaker",
                    heard: undefined,
                    fromSec: sec,
                    choices: ["Alice Example", "Bob Example"],
                    decides: [`i${sec * 2}`],
                }),
            ])
        );
        try {
            // Five samples of Bob from the old store, near the sound that the fixture hears on Alice's lines.
            mkdirSync(toolDataDir("meetings", "voices"), { recursive: true });
            const samples = rivals.map((sec) => ({
                ...spokenAt(fx.meeting.id, sec, [1, 0.1]),
                question: `i${sec * 2 + 1}`,
            }));
            writeFileSync(
                toolDataDir("meetings", "voices", `${fx.project}.json`),
                SafeJSON.stringify({ version: 1, model: "fixture-model", people: { "Bob Example": { samples } } })
            );
            for (const at of [100, 110, 120, 130]) {
                const print = spokenAt(fx.meeting.id, at, [0, 1]);
                insertVoiceSample({
                    project: fx.project,
                    owner: { name: "Alice Example" },
                    print,
                    model: "fixture-model",
                    origin: "enrol",
                    acquiredBy: "manual",
                    source: sourceForVoicePrint(print),
                });
            }
            for (const sec of rivals) {
                await fx.journal.apply({
                    meeting: fx.meeting.id,
                    actor,
                    action: { kind: "answer", question: `i${sec * 2 + 1}`, answer: "Bob Example" },
                });
            }
            await fx.learn((await fx.answer()).entry!.token);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = RecordingProfiles.read(fx.store, next, "verified", "enrolments");
            const alice = read?.guess
                ?.voiceLibrary()
                .library.samples.filter((one) => one.owner.name === "Alice Example" && one.origin === "answer");
            expect({ alice: alice?.length, doubts: read?.exclusions["sounds-like-another"] ?? 0 }).toEqual(
                doubted ? { alice: 0, doubts: 2 } : { alice: 2, doubts: 0 }
            );
        } finally {
            fx.restore();
        }
    });

    test("a moved sample supports guesses under the owner its correction gave it, and never the strict tier", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const fx = await voiceAnswerFixture();
        try {
            await fx.learn((await fx.answer()).entry!.token);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified");
            const [first] = readVoiceLibrary().library.samples;
            const move = correctVoiceSample({ kind: "move", id: first!.id, to: { name: "Bob Example" } });
            expect(read()?.exclusions).toEqual({ moved: 1, "clean-window-absent": 1 });
            expect(read()?.view.library.samples).toHaveLength(0);
            const owners = () =>
                read()
                    ?.guess?.voiceLibrary()
                    .library.samples.map((one) => one.owner.name);
            expect(owners()?.sort()).toEqual(["Alice Example", "Bob Example"]);
            correctVoiceSample({ kind: "revert", correction: move.token });
            expect(owners()).toEqual(["Alice Example", "Alice Example"]);
            // Without the correction's receipt nothing says who gave the sample to its owner.
            correctVoiceSample({ kind: "move", id: first!.id, to: { name: "Bob Example" } });
            const file = toolDataDir("meetings", "voice-library", "library.json");
            const saved = SafeJSON.parse(readFileSync(file, "utf8"));
            saved.receipts = saved.receipts.filter((row: { kind: string }) => row.kind !== "correct");
            writeFileSync(file, SafeJSON.stringify(saved));
            expect(read()?.guess).toMatchObject({ eligible: 1, exclusions: { "missing-receipt": 1 } });
        } finally {
            fx.restore();
        }
    });

    test("a sample of a recording joined into another one supports other meetings, never the joined one", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const fx = await voiceAnswerFixture();
        try {
            await fx.learn((await fx.answer()).entry!.token);
            const part = fx.meeting.id;
            const whole = `${part}-whole`;
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = (record: MeetingRecord = next) => RecordingProfiles.read(fx.store, record, "verified");
            expect(read()?.guess?.eligible).toBe(2);
            const record = fx.store.read(part)!;
            const journal = readFileSync(join(fx.store.folder(part), "decisions.ndjson"), "utf8");
            // What a join leaves: one record with the items and the journal of both on one clock, and no record under
            // the old id.
            mkdirSync(fx.store.folder(whole), { recursive: true });
            const piece = { title: "", sourceId: "fixture", sourceMeetingId: "planning", zeroAt: now, endSec: 30 };
            const parts = [
                { ...piece, record: whole, offsetMs: 0 },
                { ...piece, record: part, offsetMs: 60_000 },
            ];
            const joinRecord = { version: 2, at: now, backup: "backup", parts };
            const items = record.items.map((item) =>
                "fromSec" in item ? { ...item, fromSec: item.fromSec + 60, toSec: item.toSec + 60 } : item
            );
            writeFileSync(
                fx.store.path(whole),
                SafeJSON.stringify({ ...record, version: 2, id: whole, join: joinRecord, items })
            );
            writeFileSync(join(fx.store.folder(whole), "decisions.ndjson"), journal.replaceAll(part, whole));
            renameSync(fx.store.path(part), join(fx.store.folder(part), "before-the-join.json"));
            expect(read()?.exclusions).toEqual({ "joined-away": 2 });
            expect(read()?.view.library.samples).toHaveLength(0);
            expect(read()?.guess?.eligible).toBe(2);
            const joined = read(fx.store.read(whole)!);
            expect(joined?.guess).toBeUndefined();
            expect(joined?.exclusions).toEqual({ "same-recording": 2 });
        } finally {
            fx.restore();
        }
    });

    test("a sample of a recording that a real join renumbered finds its question by the kept map, or by the backup", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { joinMeetings } = await import("./join-recordings");
        const recording = async (meetingId: string, start: string, lines: number, items: MeetingItem[]) => {
            const source = { sources: { wisprflow: { meetingId } } };
            const created = await fx.store.create(
                { title: meetingId, start, createdBy: "new", project: fx.project, ...source },
                { command: "new", change: "test" }
            );
            const transcript = Array.from({ length: lines }, (_, i) => ({
                speaker: "Voice",
                startSec: i * 5,
                endSec: i * 5 + 5,
                text: "A fixture line.",
            }));
            transcripts.set(meetingId, {
                ...base,
                sourceMeetingId: meetingId,
                start,
                transcript,
            });
            return fx.store.update(created.id, { command: "test", change: "items" }, (draft) => {
                draft.items = items;
            });
        };
        const transcripts = new Map<string, SourceMeeting>();
        const fx = await voiceAnswerFixture();
        const base = await fx.opened.meeting();
        const { items } = fx.store.read(fx.meeting.id)!;
        const more = [...items, ...["i4", "i5"].map((id) => meetingItemSchema.parse(speakerRange(id, 20)))];
        fx.restore();
        // `moved`: the recording with the answer and three items, before or after one with five.
        for (const moved of ["later", "earlier"] as const) {
            const asked = await recording(
                `asked-${moved}`,
                moved === "later" ? "2026-11-02T09:00:00Z" : "2026-11-02T08:00:00Z",
                4,
                items
            );
            const other = await recording(`other-${moved}`, "2026-11-02T08:30:00Z", 5, more);
            const { entry } = await fx.journal.apply({
                meeting: asked.id,
                actor: person,
                action: { kind: "answer", question: "i2", answer: "Alice Example" },
            });
            const print = { ...spokenAt(asked.id, 0, [1, 0]), confirmedAt: entry!.at, question: "i2" };
            fx.journal.publishBackfilledVoices(
                asked.id,
                [
                    {
                        project: fx.project,
                        person: "Alice Example",
                        owner: { name: "Alice Example" },
                        model: "fixture-model",
                        after: print,
                        token: entry!.token,
                        item: "i2",
                        origin: "answer",
                        acquiredBy: "backfill",
                        source: sourceForVoicePrint(print, asked.id, `["entry-v1","${asked.id}","line"]`),
                    },
                ],
                false
            );
            const next = { ...fx.meeting, id: "later-meeting", start: "2030-01-01T00:00:00Z" };
            const read = () => RecordingProfiles.read(fx.store, next, "verified");
            const sample = readVoiceLibrary().library.samples.find((row) => row.meeting === asked.id)!;
            const taught = () =>
                read()
                    ?.guess?.voiceLibrary()
                    .library.samples.some((row) => row.id === sample.id);
            expect(taught()).toBe(true);
            await joinMeetings({
                store: fx.store,
                ids: [asked.id, other.id],
                backupRoot: mkdtempSync(join(tmpdir(), "join-numbers-")),
                open: async ({ sourceMeetingId }) => {
                    const meeting = transcripts.get(sourceMeetingId)!;
                    return {
                        ...wisprflowSource,
                        load: async () => meeting,
                        recordingClock: async () => ({ startedAt: meeting.start }),
                        evidence: async () => null,
                        revision: async () => null,
                    };
                },
                probe: async () => ({ durationSec: 70 }),
            });
            const whole = fx.store
                .list()
                .find((record) => record.join?.parts.some((part) => part.record === asked.id))!;
            const part = whole.join!.parts.find((one) => one.record === asked.id)!;
            expect(part.itemIds).toEqual({ i1: "i6", i3: "i7", i2: "i8" });
            expect(whole.join!.parts.find((one) => one.record === other.id)!.itemIds).toBeUndefined();
            expect(taught()).toBe(true);
            // A record from before the map: the backup of the join still tells the numbers.
            const raw = SafeJSON.parse(readFileSync(fx.store.path(whole.id), "utf8"));
            for (const one of raw.join.parts) {
                delete one.itemIds;
            }

            writeFileSync(fx.store.path(whole.id), SafeJSON.stringify(raw));
            expect(fx.store.read(whole.id)!.join!.parts).toEqual(whole.join!.parts);
            expect(taught()).toBe(true);
            // Without the backup the old number names another item, whose decision is not the sample's.
            writeFileSync(
                fx.store.path(whole.id),
                SafeJSON.stringify({ ...raw, join: { ...raw.join, backup: "/nowhere" } })
            );
            expect(fx.store.read(whole.id)!.join!.parts.some((one) => one.itemIds)).toBe(false);
            expect(taught()).toBeFalsy();
        }
    });

    test("a sample saved under another spelling supports a guess for the one seated person it fits", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const fx = await voiceAnswerFixture();
        try {
            const save = (owner: { name: string; email?: string }, fromSec: number) => {
                const print = spokenAt(fx.meeting.id, fromSec, [1, 0]);
                insertVoiceSample({
                    project: fx.project,
                    owner,
                    print,
                    model: "fixture-model",
                    origin: "enrol",
                    acquiredBy: "manual",
                    source: sourceForVoicePrint(print),
                });
            };
            // The library holds both spellings, so a lookup by name alone finds two owners and takes neither.
            save({ name: "carol.example" }, 100);
            save({ name: "Example Carol (QT)" }, 105);
            const read = (...names: string[]) => {
                const seats = { room: names.map((name) => ({ name })), remote: [] };
                const record = { ...fx.meeting, id: "later", participants: [], items: [], seats };
                return RecordingProfiles.read(fx.store, record, "verified", "enrolments")!;
            };
            const heard = (...names: string[]) => {
                const { guess } = read(...names);
                return guess
                    ? voiceLabeler.meetingPredictionVoices({
                          record: fx.meeting,
                          project: fx.project,
                          scope: "all",
                          people: names,
                          view: guess.voiceLibrary(),
                      }).store.people["Example Carol (QT)"]?.samples.length
                    : undefined;
            };
            expect(heard("Example Carol (QT)", "Bob Example")).toBe(2);
            expect(read("Example Carol (QT)").view.merges).toEqual([]);
            // The sample fits two seated people, or nobody.
            expect(read("Carol Example Smith", "Carol Example Novak").guess?.eligible).toBe(0);
            expect(heard("Bob Example")).toBeUndefined();
            // Two addresses are two people, whatever the names say.
            save({ name: "Carol Example", email: "carol@example.com" }, 110);
            save({ name: "Carol Example Novak", email: "novak@example.com" }, 120);
            expect(heard("Example Carol (QT)")).toBeUndefined();
        } finally {
            fx.restore();
        }
    });

    test("a hand enrolment supports a guess only where the owner admits enrolments, and never the strict tier", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { readLearningSnapshot } = await import("./engine/learning/profile-view");
        const { learningMaterialDigest } = await import("./engine/learning/material");
        const fx = await voiceAnswerFixture();
        try {
            const print: VoicePrint = {
                meeting: fx.meeting.id,
                fromSec: 0,
                toSec: 5,
                seat: "mic",
                track: "source-mic",
                sourceSha: await sha256FileAsync(join(fx.store.folder(fx.meeting.id), "voice-fixture.wav")),
                embedding: [1, 0],
                confirmedAt: now,
            };
            insertVoiceSample({
                project: fx.project,
                owner: { name: "Alice Example" },
                print,
                model: "fixture-model",
                origin: "enrol",
                acquiredBy: "manual",
                source: sourceForVoicePrint(print, fx.meeting.id, voiceLineKeys(await fx.opened.meeting())[0]),
            });
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const view = (record: MeetingRecord, guessFrom: VoiceGuessSource) =>
                RecordingProfiles.read(fx.store, record, "verified", guessFrom);
            // The default keeps the refusal of every earlier build.
            expect(view(next, "answers")?.guess).toBeUndefined();
            expect(view(next, "answers")?.exclusions).toEqual({ "item-not-confirmed": 1 });
            expect(view(next, "enrolments")?.view.library.samples).toHaveLength(0);
            expect(view(next, "enrolments")?.exclusions).toEqual({ "hand-enrolled": 1 });
            expect(view(next, "enrolments")?.guess?.eligible).toBe(1);
            expect(view(next, "assignments")?.guess?.eligible).toBe(1);
            // A meeting never guesses from a sample of its own recording.
            expect(view({ ...next, id: fx.meeting.id }, "enrolments")?.guess).toBeUndefined();
            // Even with a proof, the strict tier's validator refuses a sample a person saved without an answer.
            const sample = readVoiceLibrary().library.samples[0]!;
            const offered = {
                store: fx.store,
                project: fx.project,
                meeting: next.id,
                model: "fixture-model",
                owners: [{ name: "Alice Example" }],
                policy: "verified" as const,
                scope: "all" as const,
                proofs: [
                    {
                        id: sample.id,
                        checkedAt: new Date().toISOString(),
                        digest: learningMaterialDigest(sample, "fixture-model"),
                        route: "verified" as const,
                        speech: "single" as const,
                    },
                ],
            };
            expect(readLearningSnapshot(offered).exclusions).toEqual({ "guess-only": 1 });
            expect(readLearningSnapshot({ ...offered, tier: "guess" }).view.library.samples).toHaveLength(1);
        } finally {
            fx.restore();
        }
    });

    test("a line a person named by ear is a guess-only sample with its entry's receipt; an agent's line teaches nothing; Undo retires it", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { learnMeetingVoices } = await import("./voice-backfill");
        const fx = await voiceAnswerFixture();
        try {
            const meeting = fx.meeting.id;
            // The sampler heard lines 0 and 1 as one whole voice each; line 2 has no clean window, and line 3 was heard
            // over another span than the print's, so neither gives a sample.
            const windows = new Map<number, HeardLine>([
                [0, { seat: "mic" as const, fromSec: 0, toSec: 5 }],
                [1, { seat: "mic" as const, fromSec: 5, toSec: 10 }],
                [3, { seat: "mic" as const, fromSec: 15, toSec: 19 }],
            ]);
            const part = { fromSec: 12, toSec: 14.5 };
            const line = (fromSec: number) => [{ label: "Voice", fromSec, toSec: fromSec }];
            const mine = await fx.journal.apply({
                meeting,
                actor: person,
                action: { kind: "assign", person: "Alice Example", stretches: [...line(0), ...line(10), ...line(15)] },
            });
            await fx.journal.apply({
                meeting,
                actor: { kind: "agent", harness: "fixture", session: null },
                action: { kind: "assign", person: "Bob Example", stretches: line(5) },
            });
            const backfill = (guessFrom: VoiceGuessSource) =>
                learnMeetingVoices({
                    access: { store: fx.store },
                    record: fx.store.read(meeting)!,
                    project: fx.project,
                    dryRun: false,
                    job: {
                        acquiredBy: "backfill",
                        guessFrom,
                        hear: async () => ({ cleanWindows: windows, mains: new Map() }),
                    },
                });
            await backfill("enrolments");
            expect(readVoiceLibrary().library.samples).toEqual([]);
            const rows = await backfill("assignments");
            expect(rows.reduce((sum, row) => sum + row.added, 0)).toBe(1);
            const { library } = readVoiceLibrary();
            expect(library.samples).toMatchObject([
                {
                    origin: "assign",
                    acquiredBy: "backfill",
                    owner: { name: "Alice Example" },
                    fromSec: 0,
                    question: "a1",
                },
            ]);
            expect(library.receipts).toMatchObject([{ kind: "learn", token: mine.entry!.token, item: "a1" }]);
            const { listProjectVoices } = await import("./voices");
            const listed = await listProjectVoices({ store: fx.store, project: fx.project });
            expect(listed.people.flatMap((row) => row.samples.map((one) => one.decision))).toEqual([
                { token: mine.entry!.token, item: "a1" },
            ]);
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const view = (guessFrom: VoiceGuessSource) => RecordingProfiles.read(fx.store, next, "verified", guessFrom);
            expect(view("assignments")?.view.library.samples).toHaveLength(0);
            expect(view("assignments")?.guess?.eligible).toBe(1);
            expect(view("enrolments")?.guess).toBeUndefined();
            // Of the line at 10 s the sampler offers a part, which starts after the second that the assignment names.
            windows.set(2, { seat: "mic", fromSec: 10, toSec: 15, stretch: part });
            await backfill("assignments");
            expect(readVoiceLibrary().library.samples).toMatchObject([{ fromSec: 0, toSec: 5 }, part]);
            expect(view("assignments")?.guess?.eligible).toBe(2);
            await fx.journal.revert({ meeting, token: mine.entry!.token, actor: person });
            expect(view("assignments")?.guess).toMatchObject({
                eligible: 0,
                exclusions: { "assignment-changed": 2 },
            });
        } finally {
            fx.restore();
        }
    });

    test("a line named by ear still teaches guesses after a join moved its recording and gave its assignment a new id", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { movedValue } = await import("./join-clock");
        const { learnMeetingVoices } = await import("./voice-backfill");
        const fx = await voiceAnswerFixture();
        try {
            const part = fx.meeting.id;
            await fx.journal.apply({
                meeting: part,
                actor: person,
                action: {
                    kind: "assign",
                    person: "Alice Example",
                    stretches: [{ label: "Voice", fromSec: 0, toSec: 0 }],
                },
            });
            await learnMeetingVoices({
                access: { store: fx.store },
                record: fx.store.read(part)!,
                project: fx.project,
                dryRun: false,
                job: {
                    acquiredBy: "backfill",
                    guessFrom: "assignments",
                    hear: async () => ({
                        cleanWindows: new Map([[0, { seat: "mic" as const, fromSec: 0, toSec: 5 }]]),
                        mains: new Map(),
                    }),
                },
            });
            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const guess = () => RecordingProfiles.read(fx.store, next, "verified", "assignments")?.guess;
            expect(guess()?.eligible).toBe(1);
            // What a join leaves: one record with the moved assignments and the moved journal, none under the old id.
            const record = fx.store.read(part)!;
            const journal = readFileSync(join(fx.store.folder(part), "decisions.ndjson"), "utf8");
            const whole = `${part}-whole`;
            const ids = new Map([["a1", "a4"]]);
            const move = {
                offsetMs: 60_000,
                ids,
                questionBase: 0,
                lineBase: 0,
                meeting: { from: part, to: whole },
                rounded: { count: 0 },
            };
            const piece = { title: "", sourceId: "fixture", sourceMeetingId: "planning", zeroAt: now, endSec: 30 };
            const parts = [
                { ...piece, record: whole, offsetMs: 0 },
                { ...piece, record: part, offsetMs: 60_000, itemIds: Object.fromEntries(ids) },
            ];
            const save = (assignments: unknown) => {
                mkdirSync(fx.store.folder(whole), { recursive: true });
                writeFileSync(
                    fx.store.path(whole),
                    SafeJSON.stringify({
                        ...record,
                        version: 2,
                        id: whole,
                        join: { version: 2, at: "2099-01-01T00:00:00.000Z", backup: "/nowhere", parts },
                        items: movedValue(record.items, move),
                        speakers: { ...record.speakers, assignments },
                    })
                );
            };
            save(movedValue(record.speakers.assignments, move));
            writeFileSync(
                join(fx.store.folder(whole), "decisions.ndjson"),
                journal
                    .trimEnd()
                    .split("\n")
                    .map((row) => `${SafeJSON.stringify(movedValue(SafeJSON.parse(row), move))}\n`)
                    .join("")
            );
            renameSync(fx.store.path(part), join(fx.store.folder(part), "before-the-join.json"));
            expect(fx.store.read(whole)?.speakers.assignments).toMatchObject([{ id: "a4", fromSec: 60 }]);
            expect(guess()).toMatchObject({ eligible: 1, exclusions: {} });
            // The assignment went away in the joined record: the sample does not count any more.
            save([]);
            expect(guess()).toMatchObject({ eligible: 0, exclusions: { "assignment-changed": 1 } });
        } finally {
            fx.restore();
        }
    });

    test("an answer teaches the whole voice it names, only where the owner turned whole voices on", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { keepHeardVoices, longVoicesOf, hasHeardVoices } = await import("./engine/learning/whole-voices");
        const { wholeVoicesTeach } = await import("./engine/learning/guess-sources");
        const { voiceLibrarySchema } = await import("@genesiscz/utils/meetings/voice-library");
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i4", 10, { toSec: 10 }),
            question("i5", {
                about: "speaker",
                heard: undefined,
                fromSec: 10,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i4"],
            }),
        ]);
        const sourceSha = "c".repeat(64);
        const config = (wholeVoices: "off" | "answers", own?: "off" | "answers") =>
            meetingsConfigSchema.parse({
                meetings: { voices: { wholeVoices, witnesses: "off" } },
                ...(own ? { projects: { [fx.project]: { voices: { wholeVoices: own } } } } : {}),
            });
        // Lines 0, 1 and 2 are led by one voice of `seconds`, and no line of it is a clean window.
        const keep = (seconds: number, on = config("answers"), more: string[] = []) => {
            const heard = longVoicesOf({
                voices: ["voice-a", ...more].map((group, i) => ({
                    group,
                    vector: [1, 0],
                    seconds: seconds + i,
                    seat: "mic" as const,
                    track: "source-mic" as const,
                    model: "fixture-model",
                    sourceSha,
                })),
                hearings: [0, 1, 2].map((index) => ({
                    index,
                    fromSec: index * 5,
                    toSec: index * 5 + 5,
                    main: { group: index === 2 && more[0] ? more[0] : "voice-a", share: 0.8, seconds: 4 },
                })),
                transcript: [0, 5, 10, 15].map((startSec) => ({ speaker: "Voice", startSec })),
            });
            keepHeardVoices({ store: fx.store, record: fx.store.read(fx.meeting.id)!, config: on, heard });
        };
        const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
        const read = (record: MeetingRecord = next, on = config("answers")) =>
            RecordingProfiles.read(fx.store, record, "verified", "answers", (project) => ({
                answers: wholeVoicesTeach(on, project),
                facts: false,
            }));
        const taught = () => read()?.guess?.voiceLibrary().library.samples ?? [];
        const answer = (actor: DecisionActor, question: string, person: string) =>
            fx.journal.apply({
                meeting: fx.meeting.id,
                actor,
                action: { kind: "answer", question, answer: person },
            });
        try {
            await fx.store.update(fx.meeting.id, { command: "test", change: "no clean window" }, (draft) => {
                draft.items.find((row) => row.id === "i2")!.evidence = { cleanWindow: false };
            });
            const plain = RecordingProfiles.read(fx.store, next, "verified");
            // Off: nothing is kept, and the read is the one without the setting. A project's own value wins.
            keep(60, config("off"));
            keep(60, config("answers", "off"));
            expect(hasHeardVoices(fx.store, fx.meeting.id)).toBe(false);
            keep(60);
            const first = (await answer({ kind: "window" }, "i2", "Alice Example")).entry!.token;
            expect(taught()).toMatchObject([
                {
                    origin: "voice",
                    owner: { name: "Alice Example" },
                    meeting: fx.meeting.id,
                    seat: "mic",
                    sourceSha,
                    embedding: [1, 0],
                    question: "i2",
                },
            ]);
            const strip = (view: ReturnType<typeof read>) => ({
                ...view,
                support: { ...view?.support, asOf: "", viewDigest: "" },
            });
            expect(SafeJSON.stringify(strip(read(next, config("off"))))).toBe(SafeJSON.stringify(strip(plain)));
            expect(read(next, config("answers", "off"))?.guess).toBeUndefined();
            // Guesses only: the strict tier has none, the saved library has none and refuses one.
            expect(read()?.view.library.samples).toEqual([]);
            const { library } = readVoiceLibrary();
            expect(library.samples).toEqual([]);
            expect(
                voiceLibrarySchema.safeParse({ ...library, model: "fixture-model", samples: taught() }).success
            ).toBe(false);
            // A meeting never guesses from its own recording.
            expect(read({ ...next, voiceRootMeeting: fx.meeting.id })?.guess).toBeUndefined();

            // A second person for the same voice: it teaches nobody. The Undo of that answer gives the sample back.
            const second = (await answer({ kind: "cli" }, "i5", "Bob Example")).entry!.token;
            expect(taught()).toEqual([]);
            await fx.journal.revert({ meeting: fx.meeting.id, token: second, actor: person });
            expect(taught()).toHaveLength(1);
            // The same person's second voice on that side: one sample, of the longer voice.
            keep(60, config("answers"), ["voice-b"]);
            await answer({ kind: "request", request: "fixture" }, "i5", "Alice Example");
            // Its clip is a line of that voice: the first line of the meeting is as long, and it is the other voice's.
            expect(taught()).toMatchObject([{ source: { lineKey: '["voice-v1","voice-b"]' }, fromSec: 10, toSec: 15 }]);
            keep(29);
            expect(taught()).toEqual([]);
            keep(60);
            await fx.journal.revert({ meeting: fx.meeting.id, token: first, actor: person });
            expect(taught().map((one) => one.question)).toEqual(["i5"]);
        } finally {
            fx.restore();
        }
    });

    test("a voice that a fact of its meeting names teaches guesses while the fact and nobody's answer stands against it", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { hasHeardVoices, keepHeardVoices, longVoicesOf } = await import("./engine/learning/whole-voices");
        const { staysOnItsSide, wholeVoiceTeachers } = await import("./engine/learning/guess-sources");
        const fx = await voiceAnswerFixture();
        const config = (witnesses: "name" | "teach") =>
            meetingsConfigSchema.parse({
                meetings: { voices: { witnesses, ...(witnesses === "name" ? { wholeVoices: "off" } : {}) } },
            });
        const keep = (use: "name" | "teach") => {
            const record = fx.store.read(fx.meeting.id)!;
            const heard = longVoicesOf({
                voices: [
                    {
                        group: "voice-a",
                        vector: [1, 0],
                        seconds: 60,
                        seat: "mic",
                        track: "source-mic",
                        model: "fixture-model",
                        sourceSha: "c".repeat(64),
                    },
                ],
                hearings: [{ index: 0, fromSec: 0, toSec: 5, main: { group: "voice-a", share: 0.8, seconds: 4 } }],
                transcript: [{ speaker: "Voice", startSec: 0 }],
                witnessed: { record, voices: [{ voice: "voice-a", person: "Alice Example", witnesses: ["alone"] }] },
            });
            keepHeardVoices({ store: fx.store, record, config: config(use), heard });
        };
        const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
        const read = (use: "name" | "teach" = "teach") =>
            RecordingProfiles.read(fx.store, next, "verified", "answers", (project) =>
                wholeVoiceTeachers(config(use), project)
            );
        const taught = () => read()?.guess?.voiceLibrary().library.samples ?? [];
        try {
            keep("name");
            expect(hasHeardVoices(fx.store, fx.meeting.id)).toBe(false);
            keep("teach");
            expect(taught()).toMatchObject([
                { origin: "voice", owner: { name: "Alice Example" }, seat: "mic", embedding: [1, 0] },
            ]);
            // The speaking marks are an input of the facts: new ones retire what the run said.
            writeFileSync(join(fx.store.folder(fx.meeting.id), "call-readings.jsonl"), "\n");
            expect(taught()).toEqual([]);
            // A file from before the digest counts until the next run writes one.
            const heardFile = join(fx.store.folder(fx.meeting.id), "evidence", "heard-voices.json");
            const kept = SafeJSON.parse(readFileSync(heardFile, "utf8")) as { witnessed: { sources?: string } };
            delete kept.witnessed.sources;
            writeFileSync(heardFile, SafeJSON.stringify(kept));
            expect(taught()).toHaveLength(1);
            keep("teach");
            expect(taught()[0]!.question).toBeUndefined();
            expect(staysOnItsSide(taught()[0]!.source)).toBe(true);
            // Guesses only, never saved, and only where the setting says so.
            expect(read()?.view.library.samples).toEqual([]);
            expect(readVoiceLibrary().library.samples).toEqual([]);
            expect(read("name")?.guess).toBeUndefined();

            // Other seats are another fact, and the run that read the old ones says nothing about them.
            const seats = (room: string[]) =>
                fx.store.update(fx.meeting.id, { command: "test", change: "seats" }, (draft) => {
                    draft.seats = { room, remote: [] };
                });
            await seats(["Bob Example"]);
            expect(taught()).toEqual([]);
            keep("teach");
            expect(taught()).toHaveLength(1);
            // So is a renamed label: the facts may have named the voice after it.
            await fx.store.update(fx.meeting.id, { command: "test", change: "rename" }, (draft) => {
                draft.speakers.labels = { Voice: "Bob Example" };
            });
            expect(taught()).toEqual([]);
            keep("teach");
            expect(taught()).toHaveLength(1);
            const token = (
                await fx.journal.apply({
                    meeting: fx.meeting.id,
                    actor: { kind: "listen" },
                    action: { kind: "answer", question: "i2", answer: "Bob Example" },
                })
            ).entry!.token;
            expect(taught()).toEqual([]);
            await fx.journal.revert({ meeting: fx.meeting.id, token, actor: person });
            expect(taught()).toHaveLength(1);
        } finally {
            fx.restore();
        }
    });

    test("a meeting without a project teaches its whole voices and guesses from those of others, while no setting says off", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { hasHeardVoices, heardVoicesFile, keepHeardVoices, longVoicesOf, wholeVoicesOf } = await import(
            "./engine/learning/whole-voices"
        );
        const { projectNameSchema } = await import("@genesiscz/utils/meetings/config");
        const { wholeVoiceTeachers } = await import("./engine/learning/guess-sources");
        const { captureSuggestionRevision } = await import("./engine/input/snapshot");
        const on = meetingsConfigSchema.parse({ meetings: { voices: { wholeVoices: "answers" } } });
        const off = meetingsConfigSchema.parse({ meetings: { voices: { wholeVoices: "off", witnesses: "off" } } });
        const unset = meetingsConfigSchema.parse({ meetings: { voices: { witnesses: "off" } } });
        const orchardOff = meetingsConfigSchema.parse({
            meetings: { voices: { wholeVoices: "answers", witnesses: "off" } },
            projects: { orchard: { voices: { wholeVoices: "off" } } },
        });
        const fx = await voiceAnswerFixture("");
        const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z", participants: [], seats: undefined };
        const keep = (config: typeof on) =>
            keepHeardVoices({
                store: fx.store,
                record: fx.store.read(fx.meeting.id)!,
                config,
                heard: longVoicesOf({
                    voices: [
                        {
                            group: "voice-a",
                            vector: [1, 0],
                            seconds: 60,
                            seat: "mic",
                            track: "source-mic",
                            model: "fixture-model",
                            sourceSha: "c".repeat(64),
                        },
                    ],
                    hearings: [{ index: 0, fromSec: 0, toSec: 5, main: { group: "voice-a", share: 0.8, seconds: 4 } }],
                    transcript: [{ speaker: "Voice", startSec: 0 }],
                }),
            });
        const taught = (config: typeof on, record: MeetingRecord = next) =>
            RecordingProfiles.everybody(fx.store, record, "verified", "answers", (project) =>
                wholeVoiceTeachers(config, project)
            )
                ?.voiceLibrary()
                .library.samples.map(({ origin, owner }) => [origin, owner.name]) ?? [];
        try {
            expect(fx.meeting.project).toBeUndefined();
            keep(off);
            expect(hasHeardVoices(fx.store, fx.meeting.id)).toBe(false);
            keep(on);
            expect(taught(on)).toEqual([]);
            await fx.journal.apply({
                meeting: fx.meeting.id,
                actor: { kind: "window" },
                action: { kind: "answer", question: "i2", answer: "Alice Example" },
            });
            // No sample can be saved without a project, and the library stays as it was.
            expect(readVoiceLibrary().library.samples).toEqual([]);
            const alice = [["voice", "Alice Example"]];
            expect(taught(on)).toEqual(alice);
            // No project can be given that name, so no real project takes these samples for its own.
            const [whole] = wholeVoicesOf(fx.store, fx.store.read(fx.meeting.id)!);
            expect(projectNameSchema.safeParse(whole!.sample.project).success).toBe(false);
            expect(taught(on, { ...next, project: "orchard" })).toEqual(alice);
            expect(taught(off)).toEqual([]);
            // The project that said no neither guesses from it nor teaches it.
            expect(taught(orchardOff)).toEqual(alice);
            expect(taught(orchardOff, { ...next, project: "orchard" })).toEqual([]);
            // Without a saved value nothing else could carry this answer on.
            expect(taught(unset)).toEqual(alice);
            const revision = captureSuggestionRevision({
                store: fx.store,
                record: next,
                profileHistory: true,
                wholeVoices: (project) => wholeVoiceTeachers(on, project),
            });
            expect(revision).not.toThrow();
            appendFileSync(heardVoicesFile(fx.store, fx.meeting.id), "\n");
            expect(revision).toThrow(StaleSuggestionError);
            await fx.store.update(fx.meeting.id, { command: "test", change: "project" }, (draft) => {
                draft.project = "orchard";
            });
            expect(taught(orchardOff)).toEqual([]);
            expect(taught(on)).toEqual(alice);
            // In a project the answer saves its sample, unless it stands for the voice in other meetings too.
            expect(taught(unset)).toEqual([]);
            await fx.store.update(fx.meeting.id, { command: "test", change: "shared" }, (draft) => {
                const asked = draft.items.find((item) => item.id === "i2")!;
                asked.evidence = {
                    ...asked.evidence,
                    sharedVoice: { voices: [{ meeting: fx.meeting.id, voice: "voice-a", seconds: 60 }] },
                };
            });
            expect(taught(unset)).toEqual(alice);
            expect(taught(off)).toEqual([]);
        } finally {
            fx.restore();
        }
    });

    test("an address that a join left on its recording's own lines does not pick one of two lines", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            question("i5", {
                about: "speaker",
                fromSec: 0,
                toSec: 0,
                choices: ["Alice Example", "Bob Example"],
                evidence: { transcriptLine: 1 },
            }),
        ]);
        const journal = withTranscript(fx);
        const { MeetingVoiceJobs } = await import("./service/voice-jobs");
        const jobs = new MeetingVoiceJobs({ store: fx.store, notify: () => {} });
        try {
            const meeting = fx.meeting.id;
            const source = await fx.opened.meeting();
            source.transcript = ["first", "second"].map((id) => ({
                id,
                speaker: "Voice",
                text: "We can start.",
                startSec: 0,
                endSec: 5,
            }));
            await fx.store.update(meeting, { command: "fixture", change: "joined before line addresses" }, (draft) => {
                const part = (name: string) => ({
                    record: name,
                    title: name,
                    sourceId: "fixture",
                    sourceMeetingId: name,
                    zeroAt: now,
                    offsetMs: 0,
                    endSec: 30,
                });
                draft.version = 2;
                draft.join = { version: 1, at: now, backup: "none", parts: [part("earlier"), part("later")] };
            });
            const { entry } = await journal.apply({
                meeting,
                actor: person,
                action: { kind: "answer", question: "i5", answer: "Bob Example" },
            });
            expect(await jobs.discover(fx.store.read(meeting)!, "answer-samples", entry!.token)).toMatchObject([
                { added: 0, skipped: { "two lines start at the decision's second": 1 } },
            ]);
            expect(readVoiceLibrary().library.samples).toEqual([]);
        } finally {
            jobs.stop();
            fx.restore();
        }
    });

    test("an answer about one line teaches that line's voice, never the voice of another line of the same second", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { heardVoicesFile, keepHeardVoices } = await import("./engine/learning/whole-voices");
        const { captureSuggestionRevision } = await import("./engine/input/snapshot");
        const config = meetingsConfigSchema.parse({ meetings: { voices: { wholeVoices: "answers" } } });
        const answers = () => ({ answers: true, facts: false });
        // Two lines start at second 0. The voice of line 0 is too short to keep, so only line 1 has one.
        for (const [transcriptLine, samples] of [
            [0, 0],
            [1, 1],
        ] as const) {
            const fx = await voiceAnswerFixture(undefined, [
                speakerRange("i4", 0, { evidence: { transcriptLine } }),
                question("i5", {
                    about: "speaker",
                    heard: undefined,
                    fromSec: 0,
                    choices: ["Alice Example", "Bob Example"],
                    decides: ["i4"],
                    evidence: { transcriptLine, cleanWindow: false },
                }),
            ]);
            try {
                const from = { sourceSha: "c".repeat(64), seat: "mic", track: "source-mic" } as const;
                keepHeardVoices({
                    store: fx.store,
                    record: fx.store.read(fx.meeting.id)!,
                    config,
                    heard: {
                        version: 1,
                        voices: [{ group: "voice-b", model: "fixture-model", seconds: 60, vector: [1, 0], ...from }],
                        lines: [{ index: 1, label: "Voice", fromSec: 0, toSec: 5, group: "voice-b", seconds: 4 }],
                    },
                });
                const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
                const taught = () =>
                    RecordingProfiles.read(fx.store, next, "verified", "answers", answers)?.guess?.voiceLibrary()
                        .library.samples.length ?? 0;
                const guard = () =>
                    captureSuggestionRevision({
                        store: fx.store,
                        record: next,
                        profileHistory: true,
                        wholeVoices: answers,
                    });
                const beforeAnswer = guard();
                expect(beforeAnswer).not.toThrow();
                await fx.journal.apply({
                    meeting: fx.meeting.id,
                    actor: { kind: "window" },
                    action: { kind: "answer", question: "i5", answer: "Alice Example" },
                });
                expect(taught()).toBe(samples);
                // The guesses of the next meeting rest on this answer and on these voices: a run sees both change.
                expect(beforeAnswer).toThrow(StaleSuggestionError);
                const beforeVoices = guard();
                const off = captureSuggestionRevision({ store: fx.store, record: next, profileHistory: true });
                appendFileSync(heardVoicesFile(fx.store, fx.meeting.id), "\n");
                expect(beforeVoices).toThrow(StaleSuggestionError);
                expect(off).not.toThrow();
            } finally {
                fx.restore();
            }
        }
    });

    test("a whole voice that sounds like another person counts for nobody, and a backfill hears a finished meeting once for it", async () => {
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { hasHeardVoices, heardVoicesFile, keepHeardVoices } = await import("./engine/learning/whole-voices");
        const { learnMeetingVoices } = await import("./voice-backfill");
        const fx = await voiceAnswerFixture();
        const config = meetingsConfigSchema.parse({ meetings: { voices: { wholeVoices: "answers" } } });
        try {
            await fx.store.update(fx.meeting.id, { command: "test", change: "no clean window" }, (draft) => {
                draft.items.find((row) => row.id === "i2")!.evidence = { cleanWindow: false };
            });
            await fx.journal.apply({
                meeting: fx.meeting.id,
                actor: { kind: "window" },
                action: { kind: "answer", question: "i2", answer: "Alice Example" },
            });
            const record = fx.store.read(fx.meeting.id)!;
            const hear = mock(async () => {
                const line = { index: 0, label: "Voice", fromSec: 0, toSec: 5, group: "voice-a", seconds: 4 };
                const voice = { group: "voice-a", model: "fixture-model", seconds: 60, vector: [1, 0] };
                const from = { sourceSha: "c".repeat(64), seat: "mic", track: "source-mic" } as const;
                const heard = { version: 1 as const, voices: [{ ...voice, ...from }], lines: [line] };
                keepHeardVoices({ store: fx.store, record, config, heard });
                return { cleanWindows: new Map(), mains: new Map() };
            });
            const backfill = (wholeVoices: boolean, dryRun = false) =>
                learnMeetingVoices({
                    access: { store: fx.store },
                    record,
                    project: fx.project,
                    dryRun,
                    job: { guessFrom: "answers", wholeVoices, hear },
                });
            await backfill(false);
            await backfill(true, true);
            expect(hear).toHaveBeenCalledTimes(0);
            await backfill(true);
            await backfill(true);
            expect(hear).toHaveBeenCalledTimes(1);
            // Kept voices that do not read are none: the next backfill hears the meeting again.
            writeFileSync(heardVoicesFile(fx.store, record.id), "{ not a file of voices");
            expect(hasHeardVoices(fx.store, record.id)).toBe(false);
            await backfill(true);
            await backfill(true);
            expect(hear).toHaveBeenCalledTimes(2);

            const next = { ...fx.meeting, id: "later", start: "2026-11-11T17:00:00Z" };
            const read = () =>
                RecordingProfiles.read(fx.store, next, "verified", "enrolments", () => ({
                    answers: true,
                    facts: false,
                }))?.guess;
            expect(read()?.eligible).toBe(1);
            // Alice's own sample is far from the voice, and five samples of Bob are close to it.
            const others = [
                ["Alice Example", [0, 1]] as const,
                ...[1, 2, 3, 4, 5].map(() => ["Bob Example", [1, 0.1]] as const),
            ];
            for (const [i, [name, embedding]] of others.entries()) {
                const earlier = await fx.store.create(
                    { title: `Earlier ${i}`, start: "2026-11-01T10:00:00Z", createdBy: "new" },
                    { command: "test", change: "earlier" }
                );
                const print: VoicePrint = {
                    meeting: earlier.id,
                    sourceSha: String(i).repeat(64),
                    seat: "mic",
                    track: "source-mic",
                    fromSec: 0,
                    toSec: 5,
                    embedding: [...embedding],
                    confirmedAt: now,
                };
                insertVoiceSample({
                    project: fx.project,
                    owner: { name },
                    print,
                    model: "fixture-model",
                    origin: "enrol",
                    acquiredBy: "manual",
                    source: sourceForVoicePrint(print),
                });
            }

            expect(read()).toMatchObject({ eligible: 6, exclusions: { "sounds-like-another": 1 } });
        } finally {
            fx.restore();
        }
    });

    test.each([{ kind: "listen" }, { kind: "agent", harness: "fixture", session: null }] as const)(
        "an answer of the actor $kind teaches no whole voice",
        async (actor) => {
            const { teachesWholeVoice } = await import("./engine/learning/whole-voices");
            const fx = await voiceAnswerFixture();
            try {
                const { entry } = await fx.journal.apply({
                    meeting: fx.meeting.id,
                    actor,
                    action: { kind: "answer", question: "i2", answer: "Alice Example" },
                });
                expect(teachesWholeVoice(entry!)).toBe(false);
                expect(teachesWholeVoice({ ...entry!, actor: { kind: "window" } })).toBe(true);
            } finally {
                fx.restore();
            }
        }
    );

    test("a mixed automatic answer can edit the transcript without creating a reusable voice", async () => {
        const fx = await voiceAnswerFixture();
        try {
            await fx.store.update(fx.meeting.id, { command: "test", change: "incomplete verification" }, (draft) => {
                draft.items.find((row) => row.id === "i2")!.evidence = { cleanWindow: false };
            });
            const token = (await fx.answer()).entry!.token;
            await fx.learn(token);
            expect(fx.item("i2")?.status).toBe("confirmed");
            expect(readVoiceLibrary().library.samples).toHaveLength(0);
            expect(fx.embed).not.toHaveBeenCalled();
        } finally {
            fx.restore();
        }
    });

    test("E10 a real queued answer supplies only compatible, proven support until withdrawn", async () => {
        const { readLearningSnapshot, verifyLearningWindow } = await import("./engine/learning/profile-view");
        const { VerifiedPcm } = await import("./engine/signal/VerifiedPcm");
        const { fitPieceClock } = await import("./engine/signal/clock");
        const fx = await voiceAnswerFixture();
        try {
            const token = (await fx.answer()).entry!.token;
            await fx.learn(token);
            const [clean, mixed] = readVoiceLibrary().library.samples;
            const origin = {
                sampleRate: 100,
                pieceId: "part",
                presentationId: "part",
                sourceRevision: clean!.sourceSha,
            };
            const fit = fitPieceClock("fixed-offset", {
                ...origin,
                source: "source",
                maxErrorSec: 0,
                markers: [0, 5, 10].map((transcriptSec) => ({ sample: transcriptSec * 100, transcriptSec })),
            });
            if (fit.kind !== "ok") {
                throw new Error(fit.reason);
            }
            const pcm = VerifiedPcm.create(new Float32Array(1000).fill(0.1), {
                ...origin,
                fromSample: 0,
                channel: 0,
                track: "source-mic",
                decodeOrigin: "start",
                clockMapId: fit.value.id,
            });
            const route = { seat: "mic", layout: "left-mic" } as const;
            const proofs = [clean!, mixed!].map((sample, i) => {
                const span = { fromSample: 500 * i, toSample: 500 * (i + 1) };
                const input = {
                    pcm,
                    span,
                    turns: [{ ...span, group: "one" }],
                    masks: [{ ...span, kind: i === 0 ? ("speech" as const) : ("overlap" as const) }],
                    upstream: {
                        line: sample.source.lineKey,
                        masks: "fixture",
                        turns: "fixture",
                        model: "fixture-model",
                    },
                };
                const request = { input, route, sample, clock: fit.value, checkedAt: now };
                expect(verifyLearningWindow({ ...request, route: { ...route, layout: "unknown" } }).route).toBe(
                    "unknown"
                );
                expect(verifyLearningWindow({ ...request, sample: i === 0 ? mixed! : clean! }).route).toBe("unknown");
                return verifyLearningWindow(request);
            });
            const options = {
                store: fx.store,
                project: fx.project,
                meeting: "later",
                model: "fixture-model",
                owners: [{ name: "Alice Example" }, { name: "Bob Example" }],
                policy: "verified" as const,
                proofs,
            };
            const { learningSnapshot } = await import("./engine/learning/profile-view");
            const archived = readVoiceLibrary();
            archived.merges.push({
                at: "2100-01-01T10:00:00Z",
                token: "future",
                name: "Shared Example",
                people: [{ name: "Alice Example" }, { name: "Bob Example" }],
            });
            const historical = learningSnapshot({
                ...options,
                view: archived,
                asOf: now,
                journals: fx.journal.read(fx.meeting.id),
            });
            expect(historical.view.merges).toEqual([]);
            expect(historical.support.profiles.map((row) => row.ids)).toEqual([[clean!.id], []]);
            const before = readLearningSnapshot(options);
            const prediction = voiceLabeler.meetingPredictionVoices({
                record: fx.meeting,
                project: fx.project,
                scope: "project",
                people: options.owners.map((owner) => owner.name),
                view: before.voiceLibrary(),
            });
            expect(prediction.store.people["Alice Example"]?.samples.map((s) => s.fromSec)).toEqual([0]);
            before.view.library.samples.length = 0;
            expect(before.support.profiles.map((row) => row.ids)).toEqual([[clean!.id], []]);
            expect(before.excluded).toContainEqual({ id: mixed!.id, reason: "mixed" });
            expect(readLearningSnapshot({ ...options, policy: "meeting-only" }).view.library.samples).toEqual([]);
            expect(readLearningSnapshot({ ...options, policy: "current" }).view.library.samples).toHaveLength(2);
            // The same samples as lines a person named by ear: no library policy offers one for a name.
            const byEar = readVoiceLibrary();
            byEar.library.samples = byEar.library.samples.map((sample) => ({ ...sample, origin: "assign" }));
            for (const policy of ["current", "verified"] as const) {
                const offered = { ...options, policy, view: byEar, asOf: now, journals: [] };
                expect(learningSnapshot(offered).view.library.samples).toEqual([]);
            }

            const heard = (tier?: "guess") =>
                voiceLabeler.meetingPredictionVoices({
                    record: fx.meeting,
                    project: fx.project,
                    scope: "project",
                    people: ["Alice Example"],
                    view: byEar,
                    tier,
                }).samples;
            expect(heard()).toEqual([]);
            expect(heard("guess")).toHaveLength(2);
            expect(readLearningSnapshot({ ...options, proofs: [] }).view.library.samples).toEqual([]);
            expect(readLearningSnapshot({ ...options, model: "other" }).view.library.samples).toEqual([]);
            expect(
                readLearningSnapshot({
                    ...options,
                    proofs: options.proofs.map((row) => ({ ...row, checkedAt: "2100-01-01T10:00:00Z" })),
                }).view.library.samples
            ).toEqual([]);
            await fx.journal.revert({ meeting: fx.meeting.id, token, actor: person });
            expect(readLearningSnapshot(options).view.library.samples).toEqual([]);
            expect(before.voiceLibrary().library.samples.map((sample) => sample.id)).toEqual([clean!.id]);
            expect(readVoiceLibrary().library.receipts).toHaveLength(2);
        } finally {
            fx.restore();
        }
    });

    test("T6 a confirmed relay labels its clip, while only the direct clean window supplies a later match", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i4", 0, { toSec: 4 }),
            ...[5, 10].map((at, i) =>
                speakerRange(`i${i + 5}`, at, {
                    speaker: "Alice Example",
                    rules: [MeetingRule.VoiceEmbedding],
                })
            ),
        ]);
        const { store, journal, project } = fx;
        const meeting = fx.meeting.id;
        const alice = "Alice Example";
        const bob = "Bob Example";
        const earlier = await fixture([], {}, { project, start: "2026-11-08T17:00:00Z" }, store);
        const later = await fixture([], {}, { project, start: "2026-11-10T17:00:00Z" }, store);
        const other = await fixture([], {}, { project: "separate-project" }, store);
        const config = meetingsConfigSchema.parse({});
        const bytes = () => [earlier, later, other].map((call) => readFileSync(store.path(call.meeting.id)));
        const untouched = bytes();
        try {
            const source = await fx.opened.meeting();
            const predict = (call: MeetingRecord) =>
                nameByVoice({
                    lines: [
                        {
                            index: 0,
                            seat: "mic",
                            track: "source-mic",
                            fromSec: 20,
                            toSec: 25,
                            channels: [
                                {
                                    quality: "ready",
                                    model: "fixture-model",
                                    embedding: [1, 0],
                                    fromSec: 20,
                                    toSec: 25,
                                    channel: 0,
                                    track: "raw-mic",
                                    source: {
                                        audioPath: join(store.folder(call.id), "prediction.wav"),
                                        size: 1,
                                        mtimeMs: 1,
                                    },
                                },
                            ],
                        },
                    ],
                    attended: [alice, bob].map((name) => ({ person: name, seat: "mic", fromSec: 0, toSec: 30 })),
                    ...config.global.speakerLabels.voice,
                    minSamples: 1,
                    exclusion: { ...config.global.speakerLabels.voice.exclusion, enabled: false },
                    store: readVoiceStore(call.project!),
                    meeting: call.id,
                })[0]!;
            const prior = predict(earlier.meeting);
            expect(prior.person).toBeUndefined();
            expect(predict(later.meeting).person).toBeUndefined();

            const relayer = { kind: "agent", harness: "fixture", session: "relay" } as const;
            const agent = await journal.apply({
                meeting,
                actor: relayer,
                action: { kind: "confirm", items: ["i4"], speaker: alice },
                reason: 'In chat: "The first clip sounds like Alice."',
            });
            const adopted = adoptionAction(agent.entry!, ["i4"]);
            const row = relayedRowId(meeting, "i4", agent.entry!.token);
            const relay = relayedActor({
                request: {
                    id: "relayed:fixture",
                    status: "done",
                    picked: [row],
                    rows: [{ id: row, title: "First clip", quote: relayedQuote(agent.entry!) }],
                },
                meeting,
                items: ["i4"],
                earlier: agent.entry!,
                action: adopted,
            });
            const adoption = await journal.apply({ meeting, action: adopted, actor: relay });
            const relayedEntry = await fx.learn(adoption.entry!.token);
            expect(relayedEntry).toMatchObject({ actor: { kind: "request", relayedBy: relayer }, decided: ["i4"] });
            expect(relayedEntry.voices).toBeUndefined();
            const { authorityAt } = await import("./engine/learning/authority");
            const state = { asOf: now, journal: journal.read(meeting) };
            expect(authorityAt(state)[0]?.origin).toBe("unverified");
            const request = {
                id: "relayed:fixture",
                status: "done",
                picked: [row],
                rows: [{ id: row, title: "First clip", quote: relayedQuote(agent.entry!) }],
            };
            expect(authorityAt({ ...state, ratifications: new Map([[request.id, request]]) })[0]?.origin).toBe(
                "ratified"
            );
            expect(
                authorityAt({ ...state, ratifications: new Map([[request.id, { ...request, picked: [] }]]) })[0]?.origin
            ).toBe("unverified");
            expect(
                correctTranscript({
                    record: store.read(meeting)!,
                    transcript: source.transcript,
                    config,
                    format: "json",
                }).entries[0]
            ).toMatchObject({ speaker: alice, band: "confirmed" });
            expect(fx.embed).not.toHaveBeenCalled();
            expect(readVoiceLibrary().library.receipts).toEqual([]);
            expect(predict(later.meeting).person).toBeUndefined();

            fx.embed.mockImplementationOnce(async (input) =>
                (await fx.embedLines(input)).map((line) => ({
                    ...line,
                    channels: line.channels.map((channel) =>
                        line.index === 2
                            ? { ...channel, quality: "unknown" as const, reason: "overlapping speech" }
                            : channel
                    ),
                }))
            );
            const direct = await journal.apply({
                meeting,
                actor: person,
                action: { kind: "confirm", items: ["i5", "i6"] },
            });
            const token = direct.entry!.token;
            const learned = await fx.learn(token);
            const [print] = readVoiceLibrary().library.samples;
            expect(learned.actor).toEqual(person);
            expect(learned.decided).toEqual(["i5", "i6"]);
            expect(learned.voices).toMatchObject([{ token, item: "i5", id: print!.id }]);
            expect(readVoiceLibrary().library.samples).toMatchObject([
                {
                    owner: { name: alice },
                    question: "i5",
                    fromSec: 5,
                    toSec: 10,
                    source: { lineKey: voiceLineKeys(source)[1] },
                },
            ]);
            expect(readVoiceLibrary().library.receipts).toMatchObject([
                { kind: "learn", token, item: "i5", id: print!.id, source: print!.source },
            ]);
            expect(fx.item("i6")).toMatchObject({ status: "confirmed", speaker: alice });
            expect(predict(later.meeting)).toMatchObject({ person: alice, score: 1 });
            expect(predict(other.meeting).person).toBeUndefined();
            expect(bytes()).toEqual(untouched);

            const reopened = new DecisionJournal({ store: new MeetingStore(store.storage) });
            await reopened.revert({ meeting, token, items: ["i5"], actor: person });
            expect(readVoiceLibrary().library.samples).toEqual([]);
            expect(readVoiceLibrary().library.receipts).toMatchObject([
                { kind: "learn", id: print!.id, active: false },
            ]);
            expect(predict(later.meeting).person).toBeUndefined();
            expect(predictionPrints({ project, scope: "project" }).samples).toEqual([]);
            expect(reopened.read(meeting).find((entry) => entry.token === token)?.voices?.[0]?.id).toBe(print!.id);
            expect(fx.item("i6")).toMatchObject({ status: "confirmed", decision: { token } });
            expect(bytes()).toEqual(untouched);
        } finally {
            fx.restore();
        }
    });

    test.each([
        ["negative", "not Alice Example"],
        ["uncertain", "I cannot tell whether this is Alice Example"],
        ["mixed", "Alice Example and Bob Example"],
    ])("T6 a speaker response with %s testimony creates no print", async (_, answer) => {
        const fx = await voiceAnswerFixture();
        try {
            const meeting = fx.meeting.id;
            const result = await fx.journal.apply({
                meeting,
                actor: person,
                action: { kind: "answer", question: "i2", answer },
            });
            const token = result.entry!.token;
            const reopened = new MeetingStore(fx.store.storage);
            const journal = new DecisionJournal({ store: reopened });
            const learned = await fx.learn(token);
            expect(learned).toMatchObject({ token, actor: person, action: { kind: "answer", question: "i2", answer } });
            expect(learned.voices).toBeUndefined();
            expect(journal.read(meeting).map((entry) => entry.token)).toEqual([token]);
            expect(fx.embed).not.toHaveBeenCalled();
            expect(readVoiceLibrary().library).toMatchObject({ samples: [], receipts: [], rejected: [] });
        } finally {
            fx.restore();
        }
    });

    test("T6 a direct correction fences vectors computed for the superseded answer", async () => {
        const fx = await voiceAnswerFixture();
        const { MeetingVoiceJobs } = await import("./service/voice-jobs");
        const jobs = new MeetingVoiceJobs({ store: fx.store, notify: () => {} });
        const computed = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        fx.embed.mockImplementationOnce(async (input) => {
            const vectors = await fx.embedLines(input);
            computed.resolve();
            await resume.promise;
            return vectors;
        });
        const meeting = fx.meeting.id;
        const store = new MeetingStore(fx.store.storage);
        const journal = new DecisionJournal({ store });
        try {
            const wrong = await fx.answer();
            const oldToken = wrong.entry!.token;
            const oldWork = jobs.discover(store.read(meeting)!, "answer-samples", oldToken);
            expect(oldWork).toBeDefined();
            await waitForVoiceJob(computed.promise, "vectors for the first answer");
            expect(readVoiceLibrary().library).toMatchObject({ samples: [], receipts: [] });

            const corrected = await journal.apply({
                meeting,
                actor: person,
                action: { kind: "answer", question: "i2", answer: "Bob Example", replaces: oldToken },
            });
            const newToken = corrected.entry!.token;
            const currentWork = jobs.discover(store.read(meeting)!, "answer-samples", newToken);
            expect(currentWork).toBeDefined();
            resume.resolve();
            expect(await oldWork).toEqual([
                {
                    meeting,
                    person: "Alice Example",
                    added: 0,
                    present: 0,
                    skipped: { "confirmation undone or replaced": 2 },
                },
            ]);
            expect(await currentWork).toEqual([{ meeting, person: "Bob Example", added: 2, present: 0, skipped: {} }]);

            const { library } = readVoiceLibrary();
            const expected = library.samples.map((sample) => ({
                id: sample.id,
                token: newToken,
                item: "i2",
                source: sample.source,
                owner: { name: "Bob Example" },
            }));
            expect(library.samples).toMatchObject([
                { meeting, question: "i2", owner: { name: "Bob Example" }, fromSec: 0, toSec: 5 },
                { meeting, question: "i2", owner: { name: "Bob Example" }, fromSec: 5, toSec: 10 },
            ]);
            expect(new Set(library.samples.map((sample) => sample.id)).size).toBe(2);
            expect(library.receipts).toMatchObject(expected.map((print) => ({ ...print, kind: "learn" })));
            const [live, superseded] = journal.read(meeting);
            expect(live).toMatchObject({ token: newToken, voices: expected });
            expect(superseded).toMatchObject({ token: oldToken, revertedBy: newToken });
            expect(superseded?.voices).toBeUndefined();
            const { authorityAt } = await import("./engine/learning/authority");
            const history = journal.read(meeting);
            expect(authorityAt({ journal: history, asOf: now }).find((row) => row.item === "i2")).toMatchObject({
                token: oldToken,
                origin: "direct",
                target: { answer: "Alice Example" },
            });
            expect(authorityAt({ journal: history, asOf: live!.at }).find((row) => row.item === "i2")).toMatchObject({
                token: newToken,
                parent: oldToken,
                origin: "direct",
                target: { answer: "Bob Example" },
            });
            expect(authorityAt({ journal: history, asOf: live!.at }).find((row) => row.item === "i1")).toMatchObject({
                origin: "derived",
                parent: newToken,
            });
            await expect(journal.revert({ meeting, token: oldToken, actor: person })).rejects.toThrow(
                "nothing was reopened"
            );
            expect(readVoiceLibrary().library).toEqual(library);
        } finally {
            resume.resolve();
            jobs.stop();
            fx.restore();
        }
    });

    test("T6 two joined source lines with the same words and time need an exact address to teach", async () => {
        const open = OpenedMeeting.of.bind(OpenedMeeting);
        const inJoinedSource = (id: string, evidence?: Record<string, unknown>) =>
            question(id, {
                about: "speaker",
                fromSec: 0,
                toSec: 0,
                choices: ["Alice Example", "Bob Example"],
                ...(evidence ? { evidence } : {}),
            });
        const fx = await voiceAnswerFixture(undefined, [
            inJoinedSource("i4"),
            inJoinedSource("i5", { transcriptLine: 1 }),
            speakerRange("i6", 0),
            { ...inJoinedSource("i7"), decides: ["i6"] },
        ]);
        const journal = withTranscript(fx);
        const { MeetingVoiceJobs } = await import("./service/voice-jobs");
        const jobs = new MeetingVoiceJobs({ store: fx.store, notify: () => {} });
        try {
            const meeting = fx.meeting.id;
            const source = await fx.opened.meeting();
            source.transcript = ["fixture-part-a", "fixture-part-b"].map((sourceMeetingId) => ({
                sourceMeetingId,
                id: "same-line-id",
                speaker: "Voice",
                text: "We can start.",
                startSec: 0,
                endSec: 5,
            }));
            const answer = (id: string) =>
                journal.apply({
                    meeting,
                    actor: person,
                    action: { kind: "answer", question: id, answer: "Bob Example", lookAlikes: "leave" },
                });
            expect((await answer("i4")).skipped).toMatchObject([
                { id: "i4", reason: expect.stringContaining("2 lines start at 00:00"), needs: "listen" },
            ]);
            const vague = await answer("i7");
            expect(await jobs.discover(fx.store.read(meeting)!, "answer-samples", vague.entry!.token)).toMatchObject([
                { added: 0, skipped: { "two lines start at the decision's second": 1 } },
            ]);
            expect(fx.embed).not.toHaveBeenCalled();
            expect(readVoiceLibrary().library.samples).toEqual([]);

            const precise = await answer("i5");
            const token = precise.entry!.token;
            const learn = jobs.discover(fx.store.read(meeting)!, "answer-samples", token);
            expect(jobs.discover(fx.store.read(meeting)!, "answer-samples", token)).toBeUndefined();
            expect(await learn).toMatchObject([{ added: 1, person: "Bob Example" }]);
            const [sample] = readVoiceLibrary().library.samples;
            const address = '["entry-v1","fixture-part-b","same-line-id"]';
            expect(sample).toMatchObject({
                owner: { name: "Bob Example" },
                question: "i5",
                fromSec: 0,
                toSec: 5,
                source: { rootMeeting: meeting, lineKey: address },
            });
            const reopened = withTranscript(fx);
            expect(reopened.read(meeting, { item: "i5" })).toMatchObject([
                { token, voices: [{ id: sample!.id, token, item: "i5", source: { lineKey: address } }] },
            ]);
            expect(readVoiceLibrary().library.receipts).toMatchObject([
                { kind: "learn", token, item: "i5", id: sample!.id },
            ]);
            expect(reopened.read(meeting, { item: "i4" })[0]?.voices).toBeUndefined();

            const { duplicateMeeting } = await import("./duplicate");
            const { id: copy } = await duplicateMeeting({ store: fx.store, ref: meeting, withoutItems: true });
            const copyRecord = await fx.store.update(
                copy,
                { command: "fixture", change: "address the same source line" },
                (record) => {
                    record.items = meetingRecord("fixture", {
                        items: [inJoinedSource("i5", { transcriptLine: 1 })],
                    }).items;
                }
            );
            const copyOpened = open(fx.store, copyRecord);
            const spies = [
                spyOn(copyOpened, "meeting").mockResolvedValue(source),
                spyOn(copyOpened, "energy").mockResolvedValue(await fx.opened.energy()),
                spyOn(copyOpened, "evidence").mockResolvedValue(await fx.opened.evidence()),
                spyOn(copyOpened, "sound").mockResolvedValue(await fx.opened.sound()),
            ];
            const chooseOpened = spyOn(OpenedMeeting, "of").mockImplementation((_store, record) => {
                if (record.id === copy) {
                    return copyOpened;
                }
                if (record.id === meeting) {
                    return fx.opened;
                }
                throw new Error(`Unexpected source ${record.id} in test fixture`);
            });
            try {
                const copied = await reopened.apply({
                    meeting: copy,
                    actor: person,
                    action: { kind: "answer", question: "i5", answer: "Bob Example", lookAlikes: "leave" },
                });
                expect(await jobs.discover(fx.store.read(copy)!, "answer-samples", copied.entry!.token)).toMatchObject([
                    { added: 0, present: 1 },
                ]);
                expect(readVoiceLibrary().library.samples).toEqual([sample!]);
                expect(reopened.read(copy, { item: "i5" })[0]?.voices).toBeUndefined();
                await reopened.revert({ meeting: copy, token: copied.entry!.token, actor: person });
                expect(readVoiceLibrary().library.samples).toEqual([sample!]);
                expect(fx.store.read(meeting)?.items.find((item) => item.id === "i5")?.decision?.token).toBe(token);
            } finally {
                chooseOpened.mockRestore();
                for (const spy of spies.reverse()) {
                    spy.mockRestore();
                }
            }
        } finally {
            jobs.stop();
            fx.restore();
        }
    });

    test.each([
        "partial Undo",
        "cancel",
        "project",
        "owner",
        "audio",
        "source line",
        "rejection",
        "publication failure",
    ] as const)("P6 commits a two-item confirm before embedding and checks %s at publication", async (interruption) => {
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i4", 0, {
                speaker: "Alice Example",
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { endSec: 5 },
            }),
            speakerRange("i5", 10, {
                speaker: "Bob Example",
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { endSec: 15 },
            }),
        ]);
        const meeting = fx.meeting.id;
        const events: import("./service/api").VoiceJob[] = [];
        let jobs: MeetingVoiceJobs | undefined;
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const embed = fx.embedLines;
        fx.embed.mockImplementationOnce(async (input) => {
            const lines = await embed(input);
            started.resolve();
            await resume.promise;
            return lines;
        });
        const decision = fx.journal.apply({ meeting, actor: person, action: { kind: "confirm", items: ["i4", "i5"] } });
        try {
            expect(
                await waitForVoiceJob(
                    Promise.race([
                        decision.then(() => "decision returned"),
                        started.promise.then(() => "embedder blocked"),
                    ]),
                    "decision confirmation"
                )
            ).toBe("decision returned");
            const confirm = await decision;
            expect(confirm.entry?.voices).toBeUndefined();
            expect(fx.embed).not.toHaveBeenCalled();
            const { MeetingVoiceJobs } = await import("./service/voice-jobs");
            jobs = new MeetingVoiceJobs({ store: fx.store, notify: (job) => events.push(job) });
            const work = jobs.discover(fx.store.read(meeting)!, "answer-samples", confirm.entry!.token);
            if (!work) {
                throw new Error("The confirmed items did not queue work");
            }
            await waitForVoiceJob(
                Promise.race([
                    started.promise,
                    work.then(() => {
                        throw new Error("The voice job finished before embedding");
                    }),
                ]),
                "the embedder to start"
            );
            expect(events.map((job) => job.state)).toContain("queued");
            expect(events.at(-1)?.state).toBe("running");
            if (interruption === "partial Undo") {
                await fx.journal.revert({ meeting, actor: person, token: confirm.entry!.token, items: ["i4"] });
            } else if (interruption === "cancel") {
                expect(jobs.cancel(events.at(-1)!.id)?.state).toBe("cancelled");
                expect(jobs.discover(fx.store.read(meeting)!)).toBeUndefined();
            } else if (interruption === "project" || interruption === "owner") {
                await fx.store.update(meeting, { command: "fixture", change: interruption }, (record) => {
                    if (interruption === "project") {
                        record.project = "changed-project";
                    } else {
                        const row = record.items.find((item) => item.id === "i4");
                        if (row?.kind === "speaker-range") {
                            row.speaker = "Bob Example";
                        }
                    }
                });
            } else if (interruption === "audio") {
                appendFileSync(join(fx.store.folder(meeting), "voice-fixture.wav"), "different speech");
            } else if (interruption === "source line") {
                (await fx.opened.meeting()).transcript[0]!.text = "Replacement line";
            } else if (interruption === "rejection") {
                await fx.rejectFirst();
            } else {
                mkdirSync(join(fx.store.folder(meeting), "voice-backfill.ndjson"));
            }
            resume.resolve();
            if (interruption === "cancel" || interruption === "publication failure") {
                await expect(work!).rejects.toThrow();
                expect(events.at(-1)?.state).toBe(interruption === "cancel" ? "cancelled" : "failed");
                expect(readVoiceLibrary().library.samples).toEqual([]);
            } else {
                await work;
                const added = interruption === "project" || interruption === "audio" ? 0 : 1;
                expect(events.at(-1)).toMatchObject({
                    state: "done",
                    added,
                    skipped: 2 - added,
                    progress: { done: 2, total: 2 },
                });
                expect(readVoiceLibrary().library.samples.map((s) => s.question)).toEqual(added ? ["i5"] : []);
                if (interruption === "partial Undo") {
                    jobs.stop();
                    const store = new MeetingStore(fx.store.storage);
                    const restarted = new MeetingVoiceJobs({ store, notify: () => {} });
                    try {
                        await restarted.discover(store.read(meeting)!);
                        expect(
                            new DecisionJournal({ store })
                                .read(meeting)
                                .find((e) => e.token === confirm.entry!.token)
                                ?.voices?.map((v) => v.item)
                        ).toEqual(["i5"]);
                        expect(readVoiceLibrary().library.samples).toHaveLength(1);
                    } finally {
                        restarted.stop();
                    }
                }
            }
        } finally {
            resume.resolve();
            try {
                await waitForVoiceJob(decision, "the decision to finish during cleanup");
            } finally {
                jobs?.stop();
                fx.restore();
            }
        }
    });

    test("P6 service returns a human confirm while its embedder is blocked and serves partial Undo on the same connection", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i4", 0, {
                speaker: "Alice Example",
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { endSec: 5 },
            }),
            speakerRange("i5", 10, {
                speaker: "Bob Example",
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { endSec: 15 },
            }),
        ]);
        const meeting = fx.meeting.id;
        const code = "human-job";
        const dir = mkdtempSync(join(tmpdir(), "voice-confirm-"));
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        fx.embed.mockImplementationOnce(async (input) => {
            entered.resolve();
            await resume.promise;
            return fx.embedLines(input);
        });
        const start = await startMeetingsService({ dir, code, store: () => fx.store, watch: false, idleMs: 0 });
        if (start.status !== "started") {
            throw new Error("Fixture needs a fresh service");
        }
        const client = await SocketMeetingsClient.connect(start.service.entry, {
            role: "window",
            protocol: MEETINGS_PROTOCOL,
            code,
        });
        try {
            const finished = Promise.withResolvers<import("./service/api").VoiceJob>();
            const { voiceJobSchema } = await import("./service/api");
            await client.subscribe({ meeting, events: ["voices.job"] }, (event) => {
                const job = voiceJobSchema.parse(event.params);
                if (job.state === "done" || job.state === "failed") {
                    finished.resolve(job);
                }
            });
            const confirm = await client.call(
                "decision.apply",
                { meeting, action: { kind: "confirm", items: ["i4", "i5"] } },
                { timeoutMs: 2500 }
            );
            expect(confirm.entry?.voices).toBeUndefined();
            await waitForVoiceJob(entered.promise, "the service to start embedding");
            expect(await client.call("voices.jobs", { project: fx.project })).toEqual([
                expect.objectContaining({
                    meeting,
                    kind: "answer-samples",
                    state: "running",
                    progress: expect.objectContaining({ done: 0, total: 2 }),
                }),
            ]);
            await client.call("decision.revert", { meeting, token: confirm.entry!.token, items: ["i4"] });
            resume.resolve();
            expect(await waitForVoiceJob(finished.promise, "the terminal voice job event")).toMatchObject({
                added: 1,
                skipped: 1,
                state: "done",
            });
            expect(readVoiceLibrary().library.samples).toEqual([
                expect.objectContaining({ question: "i5", acquiredBy: "live" }),
            ]);
        } finally {
            resume.resolve();
            client.close();
            start.service.stop("test end");
            await start.service.stopped;
            fx.restore();
        }
    });

    test("P6 offline CLI exits before learning and two service starts recover one line exactly once", async () => {
        const fx = await voiceAnswerFixture(
            undefined,
            [
                speakerRange("i4", 0, {
                    speaker: "Alice Example",
                    rules: [MeetingRule.VoiceEmbedding],
                    evidence: { endSec: 10 },
                }),
            ],
            new MeetingStore()
        );
        const dir = mkdtempSync(join(tmpdir(), "voice-rpc-"));
        const meeting = fx.meeting.id;
        const code = "receipt-rehearsal";
        try {
            await fx.rejectFirst();
            const home = env.tools.getHome();
            const cli = Bun.spawn(
                [process.execPath, "run", "src/meetings/index.ts", "confirm", meeting, "i4", "--json"],
                {
                    env: { HOME: home, GENESIS_TOOLS_HOME: home, PATH: env.getProcessEnv().PATH },
                    stdout: "pipe",
                    stderr: "pipe",
                }
            );
            const [exitCode, output, errors] = await Promise.all([
                cli.exited,
                new Response(cli.stdout).text(),
                new Response(cli.stderr).text(),
            ]);
            expect({ exitCode, errors: exitCode ? errors : "" }).toEqual({ exitCode: 0, errors: "" });
            expect(output).toContain('"token"');
            // The confirm asks for a run of the engine, and a test's child starts no service for it.
            expect(existsSync(join(meetingsServiceDir(), "service.json"))).toBe(false);
            expect(new DecisionJournal({ store: new MeetingStore() }).read(meeting)[0]).toMatchObject({
                actor: { kind: "cli" },
            });
            expect(readVoiceLibrary().library.samples).toEqual([]);
            const { voiceJobSchema } = await import("./service/api");
            for (const added of [1, 0]) {
                const ready = Promise.withResolvers<void>();
                const blocked = Promise.withResolvers<void>();
                if (added) {
                    fx.embed.mockImplementationOnce(async (input) => {
                        expect(input.lines.map((l) => l.index)).toEqual([1]);
                        ready.resolve();
                        await blocked.promise;
                        return fx.embedLines(input);
                    });
                } else {
                    fx.embed.mockRejectedValue(new Error("already committed or refused lines must not embed"));
                }
                const start = await startMeetingsService({
                    dir,
                    code,
                    watch: false,
                    idleMs: 0,
                    store: () => new MeetingStore(),
                });
                if (start.status !== "started") {
                    throw new Error("Fixture expected a fresh service");
                }
                const client = await SocketMeetingsClient.connect(start.service.entry, {
                    protocol: MEETINGS_PROTOCOL,
                    role: "window",
                    code,
                });
                try {
                    if (added) {
                        expect(await client.call("voices.jobs", { project: fx.project })).toEqual([
                            expect.objectContaining({ kind: "backfill" }),
                        ]);
                        await waitForVoiceJob(ready.promise, "embedding after restart");
                    }
                    const finished = Promise.withResolvers<void>();
                    await client.subscribe({ project: fx.project, events: ["voices.job"] }, (e) => {
                        if (voiceJobSchema.parse(e.params).state === "done") {
                            finished.resolve();
                        }
                    });
                    const list = () => client.call("voices.jobs", { project: fx.project });
                    if (!(await list()).some((r) => r.state === "done")) {
                        blocked.resolve();
                        await waitForVoiceJob(finished.promise, "the recovered voice job to finish");
                    }
                    expect(await list()).toContainEqual(
                        expect.objectContaining({ state: "done", added, skipped: 2 - added })
                    );
                    expect(readVoiceLibrary().library.samples.map((v) => v.fromSec)).toEqual([5]);
                } finally {
                    blocked.resolve();
                    client.close();
                    start.service.stop("restart");
                    await start.service.stopped;
                }
            }
            expect(fx.embed).toHaveBeenCalledTimes(1);
        } finally {
            fx.restore();
        }
    }, 30_000);

    test("P6 stale decision Undo preserves a later human transfer and redo uses the stored sibling", async () => {
        const fx = await voiceAnswerFixture();
        const meeting = fx.meeting.id;
        try {
            const { entry } = await fx.answer();
            expect(entry?.voices).toBeUndefined();
            await fx.learn(entry!.token);
            const [first, sibling] = readVoiceLibrary().library.samples;
            correctVoiceSample({ kind: "move", id: first!.id, to: { name: "Bob Example" } });
            fx.embed.mockClear();
            fx.embed.mockRejectedValue(new Error("Undo must use the journal receipt"));
            const journal = new DecisionJournal({ store: new MeetingStore(fx.store.storage) });
            const undo = await journal.revert({ meeting, token: entry!.token, actor: person });
            const moved = readVoiceLibrary().library.samples;
            expect(moved).toEqual([expect.objectContaining({ id: first!.id, owner: { name: "Bob Example" } })]);
            await journal.revert({ meeting, token: undo.entry!.token, actor: person });
            expect(readVoiceLibrary().library.samples).toEqual(
                expect.arrayContaining([moved[0], expect.objectContaining({ id: sibling!.id, owner: sibling!.owner })])
            );
            expect(fx.embed).not.toHaveBeenCalled();
        } finally {
            fx.restore();
        }
    });

    test("P6 a restart finishes pending naming from receipts without embedding or repeating the pass", async () => {
        const fx = await voiceAnswerFixture();
        const { MeetingVoiceJobs } = await import("./service/voice-jobs");
        const named = Promise.withResolvers<void>();
        const passes: string[] = [];
        const start = () =>
            new MeetingVoiceJobs({
                store: new MeetingStore(fx.store.storage),
                notify: (row) => {
                    if (row.progress.step.startsWith("Naming again") && row.state === "done") {
                        named.resolve();
                    }
                },
                config: async () => meetingsConfigSchema.parse({ meetings: { voices: { reproposeDelaySec: 0 } } }),
                nameMeeting: async ({ meeting }) => {
                    passes.push(meeting);
                    return { meeting, added: 0, warnings: [] };
                },
            });
        const jobs = start();
        try {
            const answer = await fx.answer();
            await fx.learn(answer.entry!.token);
            fx.embed.mockClear();
            fx.embed.mockRejectedValue(new Error("stored receipts must suffice"));
            await jobs.discover(fx.store.read(fx.meeting.id)!);
            await waitForVoiceJob(named.promise, "the naming job to finish");
            expect(passes).toEqual([fx.meeting.id]);
            expect(fx.embed).not.toHaveBeenCalled();
            expect(
                new DecisionJournal({ store: new MeetingStore(fx.store.storage) }).pendingNaming(
                    fx.meeting.id,
                    fx.project
                )
            ).toEqual([]);
            const again = start();
            try {
                await again.discover(fx.store.read(fx.meeting.id)!);
                expect(again.busy).toBe(false);
            } finally {
                again.stop();
            }
        } finally {
            jobs.stop();
            fx.restore();
        }
    });

    test("P6 a naming pass that newer writes overtook runs once more, and only that pass finishes its samples", async () => {
        const fx = await voiceAnswerFixture();
        const { MeetingVoiceJobs } = await import("./service/voice-jobs");
        const named = Promise.withResolvers<void>();
        const passes: string[] = [];
        const jobs = new MeetingVoiceJobs({
            store: new MeetingStore(fx.store.storage),
            notify: (row) => {
                if (row.progress.step.startsWith("Naming again") && row.state === "done") {
                    named.resolve();
                }
            },
            config: async () => meetingsConfigSchema.parse({ meetings: { voices: { reproposeDelaySec: 0 } } }),
            nameMeeting: async ({ meeting }) => {
                passes.push(meeting);
                if (passes.length === 1) {
                    throw new StaleSuggestionError(meeting);
                }
                return { meeting, added: 0, warnings: [] };
            },
        });
        const pending = () =>
            new DecisionJournal({ store: new MeetingStore(fx.store.storage) }).pendingNaming(fx.meeting.id, fx.project);
        try {
            const answer = await fx.answer();
            await fx.learn(answer.entry!.token);
            await jobs.discover(fx.store.read(fx.meeting.id)!);
            await waitForVoiceJob(named.promise, "the naming pass after the overtaken one");
            expect(passes).toEqual([fx.meeting.id, fx.meeting.id]);
            expect(pending()).toEqual([]);
        } finally {
            jobs.stop();
            fx.restore();
        }
    });

    test("P6 assigning a project starts recovery and socket cancellation fences publication until explicit backfill", async () => {
        const fx = await voiceAnswerFixture("");
        const project = "new-rehearsal";
        const meeting = fx.meeting.id;
        const code = "project-learning";
        const dir = mkdtempSync(join(tmpdir(), "voice-project-"));
        const resume = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const start = await startMeetingsService({ dir, code, store: () => fx.store, watch: false, idleMs: 0 });
        if (start.status !== "started") {
            throw new Error("Fixture needs its own service");
        }
        const client = await SocketMeetingsClient.connect(start.service.entry, {
            role: "window",
            protocol: MEETINGS_PROTOCOL,
            code,
        });
        try {
            const events: import("./service/api").VoiceJob[] = [];
            const { voiceJobSchema } = await import("./service/api");
            await client.subscribe({ meeting, project, events: ["voices.job"] }, ({ params }) =>
                events.push(voiceJobSchema.parse(params))
            );
            await client.call("decision.apply", {
                meeting,
                action: { kind: "answer", question: "i2", answer: "Alice Example" },
            });
            expect(await client.call("voices.jobs", {})).toEqual([]);
            expect(readVoiceLibrary().library.samples).toEqual([]);
            // The mocked source handle refers to the original record; the real service opens the new record on each call.
            fx.opened.record.project = project;
            fx.embed.mockImplementationOnce(async (input) => {
                entered.resolve();
                await resume.promise;
                return fx.embedLines(input);
            });
            await client.call("decision.apply", { meeting, action: { kind: "set", project } });
            await waitForVoiceJob(entered.promise, "the service to start embedding");
            const [active] = await client.call("voices.jobs", { project });
            expect(active).toMatchObject({ meeting, kind: "backfill", state: "running" });
            expect(await client.call("voices.jobs.cancel", { id: active!.id })).toMatchObject({ state: "cancelled" });
            resume.resolve();
            const result = await client.call("voice.backfill", { meetings: [meeting] });
            expect(result).toMatchObject({ added: 2, present: 0 });
            expect(events.filter((e) => e.id === active!.id).map((e) => e.state)).toEqual(
                expect.arrayContaining(["queued", "running", "cancelled"])
            );
            expect((await client.call("voices.jobs", { project })).map((r) => r.state)).toEqual(["cancelled", "done"]);
            expect(readVoiceLibrary().library.samples.every((row) => row.project === project)).toBe(true);
        } finally {
            resume.resolve();
            client.close();
            start.service.stop("test end");
            await start.service.stopped;
            fx.restore();
        }
    });

    test("P6 a queued Undo retires only its item and consecutive publications coalesce one naming pass", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            ...[
                ["i4", 0],
                ["i5", 5],
                ["i6", 10],
            ].map(([id, sec]) =>
                speakerRange(String(id), Number(sec), {
                    speaker: "Alice Example",
                    rules: [MeetingRule.VoiceEmbedding],
                    evidence: { endSec: Number(sec) + 5 },
                })
            ),
        ]);
        const meeting = fx.meeting.id;
        const named = Promise.withResolvers<void>();
        const events: import("./service/api").VoiceJob[] = [];
        const { MeetingVoiceJobs } = await import("./service/voice-jobs");
        const jobs = new MeetingVoiceJobs({
            store: fx.store,
            notify: (row) => {
                events.push(row);
                if (row.state === "done" && row.progress.step.startsWith("Naming again")) {
                    named.resolve();
                }
            },
            config: async () => meetingsConfigSchema.parse({ meetings: { voices: { reproposeDelaySec: 0.02 } } }),
            nameMeeting: async () => {
                return { meeting, added: 0, warnings: [] };
            },
        });
        const firstStarted = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        fx.embed.mockImplementationOnce(async (input) => {
            firstStarted.resolve();
            await resume.promise;
            return fx.embedLines(input);
        });
        const confirm = async (items: string[]) =>
            (await fx.journal.apply({ meeting, actor: person, action: { kind: "confirm", items } })).entry!;
        try {
            const first = await confirm(["i4"]);
            const work = jobs.discover(fx.store.read(meeting)!, "answer-samples", first.token);
            if (!work) {
                throw new Error("The first set of confirmed items did not queue work");
            }
            await waitForVoiceJob(
                Promise.race([
                    firstStarted.promise,
                    work.then(() => {
                        throw new Error("The voice job finished before embedding");
                    }),
                ]),
                "the first voice job to start"
            );
            const second = await confirm(["i5", "i6"]);
            const queued = jobs.discover(fx.store.read(meeting)!, "answer-samples", second.token);
            expect(jobs.list(fx.project).map((j) => j.state)).toEqual(["running", "queued"]);
            await fx.journal.revert({ meeting, token: second.token, actor: person, items: ["i5"] });
            resume.resolve();
            await Promise.all([work, queued]);
            await waitForVoiceJob(named.promise, "the naming job to finish");
            expect(
                events
                    .filter((r) => r.state === "running" && r.progress.step.startsWith("Naming again"))
                    .map((r) => r.progress.step)
            ).toEqual(["Naming again with 2 new samples"]);
            expect(readVoiceLibrary().library.samples.map((s) => s.question)).toEqual(["i4", "i6"]);
        } finally {
            resume.resolve();
            jobs.stop();
            fx.restore();
        }
    });

    test("P2 rejection survives live human answers, explicit confirms, saved and freshly embedded backfill and journal replay", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i4", 0, {
                speaker: "Alice Example",
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { endSec: 5 },
            }),
        ]);
        const meeting = fx.meeting.id;
        const client = new InProcessMeetingsClient({ deps: { store: () => new MeetingStore(fx.store.storage) } });
        const rows = () => readVoiceLibrary().library.samples;
        const recover = () => client.call("voice.backfill", { meetings: [meeting] });
        try {
            const confirmation = { kind: "confirm" as const, items: ["i4"] };
            const yes = await fx.journal.apply({ meeting, actor: person, action: confirmation });
            await fx.learn(yes.entry!.token);
            expect(rows()).toMatchObject([{ origin: "confirm", acquiredBy: "live" }]);
            await fx.journal.revert({ meeting, token: yes.entry!.token, actor: person });
            const answer = await fx.answer();
            await fx.learn(answer.entry!.token);
            expect(rows().map((row) => row.origin)).toEqual(["answer", "answer"]);
            const [bad, other] = rows();
            const rejection = await client.call("voices.reject", { id: bad!.id, reason: "bad-audio" });
            if (rejection.status !== "applied") {
                throw new Error("The fixture needs a committed rejection.");
            }
            expect(await recover()).toMatchObject({
                added: 0,
                present: 1,
                rows: [expect.objectContaining({ skipped: expect.objectContaining({ "bad-audio": 1 }) })],
            });
            replayAnsweredVoiceSamples(fx.journal.read(meeting).reverse());
            expect(rows().map((row) => row.id)).toEqual([other!.id]);
            expect(fx.item("i2")?.status).toBe("confirmed");
            await fx.journal.revert({ meeting, token: answer.entry!.token, actor: person });
            const second = await fx.answer();
            const learned = await fx.learn(second.entry!.token);
            expect(rows().map((row) => row.fromSec)).toEqual([5]);
            expect(learned.voices).toHaveLength(1);
            await fx.store.update(
                meeting,
                { command: "fixture", change: "a new proposal on the rejected line" },
                (record) => {
                    record.items.push(
                        ...meetingRecord("fixture", {
                            items: [
                                speakerRange("i7", 0, {
                                    speaker: "Alice Example",
                                    rules: [MeetingRule.VoiceEmbedding],
                                    evidence: { endSec: 5 },
                                }),
                            ],
                        }).items
                    );
                }
            );
            const later = await fx.journal.apply({
                meeting,
                actor: person,
                action: { kind: "confirm", items: ["i7"] },
            });
            await fx.learn(later.entry!.token);
            expect(later.entry?.decided).toContain("i7");
            expect(rows().map((row) => row.fromSec)).toEqual([5]);
            // Neither later decision owns the rejected clip. Its known line can be skipped before embedding.
            fx.embed.mockClear();
            const recomputed = await recover();
            expect(fx.embed).not.toHaveBeenCalled();
            expect(recomputed.added).toBe(0);
            expect(recomputed.rows.some((r) => (r.skipped["bad-audio"] ?? 0) > 0)).toBe(true);
            const remaining = rows()[0]!;
            await client.call("voices.remove", { id: remaining.id, person: remaining.owner.name });
            expect((await recover()).added).toBe(1);
            expect((await recover()).added).toBe(0);
            expect(rows().map((row) => [row.fromSec, row.acquiredBy])).toEqual([[5, "backfill"]]);
            expect(await client.call("voices.undo", { token: rejection.token })).toMatchObject({
                status: "applied",
                ids: [],
            });
            expect(readVoiceLibrary().library.rejected).toEqual([]);
            expect(rows().map((row) => row.fromSec)).toEqual([5]);
        } finally {
            client.close();
            fx.restore();
        }
    });

    test("P2 confirmed manual add obeys a wrong-person or mixed-audio refusal after reopening", async () => {
        const fx = await voiceAnswerFixture();
        const client = new InProcessMeetingsClient({ deps: { store: () => fx.store } });
        const sound = await import("./sound");
        const inputs = spyOn(sound, "readSoundInputs").mockResolvedValue({
            folder: fx.store.folder(fx.meeting.id),
            timelineZeroMs: 0,
            tracks: "best",
            rows: [],
        });
        const { addVoiceSample } = await import("./voices");
        const manual = (name: string) =>
            addVoiceSample({
                store: fx.store,
                meeting: fx.meeting.id,
                person: name,
                fromSec: 0,
                toSec: 5,
                confirmed: true,
                config: async () => meetingsConfigSchema.parse({}),
            });
        const rounds = new VoiceRounds();
        await rounds.close(rounds.open() ?? { since: now, last: now, meetings: {} });
        try {
            expect(await manual("Alice Example")).toMatchObject({ samples: 1 });
            expect(rounds.open()).toBeDefined();
            const first = readVoiceLibrary().library.samples[0]!;
            expect(first).toMatchObject({ origin: "enrol", acquiredBy: "manual" });
            await client.call("voices.reject", { id: first.id, reason: "wrong-person" });
            expect(await manual("Alice Example")).toEqual({ samples: 0, skipped: ["wrong-person"] });
            expect(await manual("Bob Example")).toMatchObject({ samples: 1 });
            const bob = readVoiceLibrary().library.samples[0]!;
            const moved = await client.call("voices.move", { id: bob.id, to: { name: "Alice Example" } });
            expect(moved).toMatchObject({ status: "refused" });
            expect(readVoiceLibrary().library.samples).toEqual([bob]);
            await client.call("voices.reject", { id: bob.id, reason: "several-voices" });
            expect(await manual("Bob Example")).toEqual({ samples: 0, skipped: ["several-voices"] });
            expect((await manual("Alice Example")).samples).toBe(0);
            expect(readVoiceLibrary().library.samples).toEqual([]);
            const { duplicateMeeting } = await import("./duplicate");
            const copy = await duplicateMeeting({ store: fx.store, ref: fx.meeting.id, withoutItems: true });
            expect(fx.store.read(copy.id)?.seats).toBeUndefined();
            // The empty copy has no occupancy decisions. Supply the same seats
            // explicitly so the refusal test still reaches the sample gate.
            const seats = fx.store.read(fx.meeting.id)!.seats!;
            expect(seats).toBeDefined();
            await new DecisionJournal({ store: fx.store }).apply({
                meeting: copy.id,
                actor: { kind: "listen" },
                action: { kind: "set", seats },
            });
            const originalSource = await fx.opened.meeting();
            const retimed = spyOn(fx.opened, "meeting").mockResolvedValue({
                ...originalSource,
                transcript: originalSource.transcript.map((l) => ({ ...l, startSec: l.startSec! + 10 })),
            });
            try {
                const retry = await addVoiceSample({
                    store: fx.store,
                    meeting: copy.id,
                    fromSec: 10,
                    toSec: 15,
                    person: "Bob Example",
                    confirmed: true,
                });
                expect(retry).toEqual({ samples: 0, skipped: ["several-voices"] });
                expect(readVoiceLibrary().library.samples).toEqual([]);
            } finally {
                retimed.mockRestore();
            }
        } finally {
            inputs.mockRestore();
            client.close();
            fx.restore();
        }
    });
    test("a question of one second learns the whole line that starts there, and a later backfill finds it present", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i6", 10),
            question("i7", {
                about: "speaker",
                heard: undefined,
                fromSec: 10,
                toSec: 10,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i6"],
                evidence: { labels: ["Voice"] },
            }),
        ]);
        try {
            const { entry } = await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i7", answer: "Bob Example" },
                actor: person,
            });
            const learned = await fx.learn(entry!.token);
            // The line at 10 runs to the next line's start: the whole of it is the sample, never an empty stretch.
            expect(learned.voices?.map((voice) => [voice.person, voice.after.fromSec, voice.after.toSec])).toEqual([
                ["Bob Example", 10, 15],
            ]);
            const { backfillVoices } = await import("./voice-backfill");
            const again = await backfillVoices({ store: fx.store, meetings: [fx.meeting.id], dryRun: true });
            expect(again).toMatchObject({ added: 0, present: 1 });
        } finally {
            fx.restore();
        }
    });
    test("a direct correction of the physical side changes the line without enrolling the other voice", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i6", 10),
            question("i7", {
                about: "speaker",
                heard: undefined,
                fromSec: 10,
                toSec: 10,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i6"],
                evidence: {
                    labels: ["Voice"],
                    cleanWindow: true,
                    review: {
                        rank: 1,
                        consequential: true,
                        inputChoices: ["Alice Example"],
                        voice: { scope: "a".repeat(64), group: "c".repeat(64), side: "mic", related: [] },
                    },
                },
            }),
        ]);
        try {
            const { entry } = await fx.journal.apply({
                meeting: fx.meeting.id,
                actor: person,
                action: { kind: "answer", question: "i7", answer: "Bob Example" },
            });
            const answered = entry!.changes.find((row) => row.id === "i7")!.after;
            expect(answered).toMatchObject({ status: "confirmed", answer: "Bob Example" });
            expect(answered?.evidence?.offerRelated).not.toBe(true);
            expect(answeredVoiceTargets(entry!, ["Alice Example", "Bob Example"])).toEqual([]);
            expect(entry!.settled).toEqual([]);
        } finally {
            fx.restore();
        }
    });
    test("a comment alone leaves the clip of an open question clean", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i6", 10),
            question("i7", {
                about: "speaker",
                heard: undefined,
                fromSec: 10,
                toSec: 10,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i6"],
                evidence: {
                    labels: ["Voice"],
                    cleanWindow: true,
                    review: { rank: 1, consequential: true, inputChoices: ["Alice Example"] },
                },
            }),
        ]);
        try {
            const { entry } = await fx.journal.apply({
                meeting: fx.meeting.id,
                actor: person,
                action: { kind: "answer", question: "i7", answer: "", comment: "Not sure." },
            });
            const saved = entry!.changes.find((row) => row.id === "i7")!.after;
            expect(saved).toMatchObject({ status: "suggested", evidence: { cleanWindow: true } });
        } finally {
            fx.restore();
        }
    });

    test("a Listen replay of a known answer is not a second voice confirmation", async () => {
        const fx = await voiceAnswerFixture();
        try {
            const { entry } = await fx.answer();
            const people = ["Alice Example", "Bob Example"];
            expect(answeredVoiceTargets(entry!, people)).toHaveLength(1);
            const action = entry!.action;
            if (action.kind !== "answer") {
                throw new Error("the fixture answers a question");
            }
            const replay = {
                ...entry!,
                actor: { kind: "listen" as const },
                action: { ...action, knownAnswer: { meeting: fx.meeting.id, date: "2026-11-02", revision: 1 } },
            };
            expect(answeredVoiceTargets(replay, people)).toEqual([]);
        } finally {
            fx.restore();
        }
    });

    test("voice backfill takes a name, never a sentence that an old free-text answer stored as the speaker", () => {
        for (const name of [
            "Alice Example",
            "Example Bob (QT)",
            "alice.example01",
            "J. R. Example",
            "Dr. Ada Example",
            "Bob Example, Jr.",
        ]) {
            expect(looksLikeOnePerson(name)).toBe(true);
        }
        for (const sentence of [
            "That one was me. No, the merge part was Bob Example",
            "It was me. Bob",
            "Alice, then Bob",
            "Bob Example: the second part",
        ]) {
            expect(looksLikeOnePerson(sentence)).toBe(false);
        }
        // A participant or attendance name is one person, whatever its punctuation.
        expect(looksLikeOnePerson("Example, Carol", ["example, carol"])).toBe(true);
        expect(looksLikeOnePerson("Example, Carol")).toBe(false);
    });

    test("voice backfill recovers two historical answers without seats and Undo retains the other person's sample", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            question("i4", {
                about: "speaker",
                heard: undefined,
                fromSec: 10,
                toSec: 15,
                choices: ["Alice Example", "Bob Example"],
            }),
        ]);
        try {
            const meeting = fx.meeting.id;
            await fx.store.update(meeting, { command: "fixture", change: "no saved seats" }, (record) => {
                record.seats = undefined;
            });
            fx.opened.record.seats = undefined;
            const answers = withTranscript(fx);
            for (const [question, answer] of [
                ["i2", "Alice Example"],
                ["i4", "Bob Example"],
            ] as const) {
                await answers.apply({
                    meeting,
                    actor: person,
                    action: { kind: "answer", question, answer, lookAlikes: "leave" },
                });
            }
            const store = new MeetingStore(fx.store.storage);
            const client = new InProcessMeetingsClient({ deps: { store: () => store } });
            const result = await client.call("voice.backfill", { project: fx.project });
            expect(result.rows).toEqual([
                { meeting, person: "Alice Example", added: 2, present: 0, skipped: {} },
                { meeting, person: "Bob Example", added: 1, present: 0, skipped: {} },
            ]);
            const people = readVoiceStore(fx.project).people;
            expect(people["Alice Example"]?.samples.map((print) => [print.seat, print.fromSec])).toEqual([
                ["mic", 0],
                ["mic", 5],
            ]);
            expect(people["Bob Example"]?.samples[0]?.fromSec).toBe(10);
            const journal = new DecisionJournal({ store });
            const first = journal.read(meeting).find((entry) => entry.question === "i2")!;
            expect(first.voices).toHaveLength(2);
            await journal.revert({ meeting, token: first.token, actor: person });
            expect(readVoiceStore(fx.project).people).toEqual({ "Bob Example": people["Bob Example"]! });
        } finally {
            fx.restore();
        }
    });

    test("a voice backfill that cannot tell the other meetings fails, and the next run tells them", async () => {
        const fx = await voiceAnswerFixture();
        const client = new InProcessMeetingsClient({ deps: { store: () => fx.store } });
        try {
            const meeting = fx.meeting.id;
            await fx.answer();
            const rounds = new VoiceRounds();
            // A folder where the file of the round belongs: the write of the round fails.
            mkdirSync(rounds.file, { recursive: true });
            await expect(client.call("voice.backfill", { meetings: [meeting] })).rejects.toThrow(/other meetings/);

            renameSync(rounds.file, `${rounds.file}.aside`);
            expect((await client.call("voice.backfill", { meetings: [meeting] })).added).toBe(0);
            expect(rounds.open()?.meetings).toHaveProperty([meeting]);
        } finally {
            client.close();
            fx.restore();
        }
    });

    test("voice backfill cannot turn a copy into another owner of an answer that can outlive Undo", async () => {
        const { duplicateMeeting } = await import("./duplicate");
        const fx = await voiceAnswerFixture();
        const client = new InProcessMeetingsClient({ deps: { store: () => fx.store } });
        try {
            const meeting = fx.meeting.id;
            const answer = await fx.answer();
            const copy = await duplicateMeeting({ store: fx.store, ref: meeting });
            expect(fx.journal.read(copy.id)[0]?.copiedFrom).toBe(meeting);
            fx.embed.mockClear();
            const learn = (id: string) => client.call("voice.backfill", { meetings: [id] });
            expect((await learn(copy.id)).added).toBe(0);
            expect(fx.embed).not.toHaveBeenCalled();
            expect((await learn(meeting)).added).toBe(2);
            expect((await learn(copy.id)).added).toBe(0);
            await fx.journal.revert({ meeting, token: answer.entry!.token, actor: person });
            expect((await learn(copy.id)).added).toBe(0);
            expect(readVoiceStore(fx.project).people).toEqual({});
            expect(fx.store.read(copy.id)?.items.find((item) => item.id === "i2")?.status).toBe("confirmed");
        } finally {
            client.close();
            fx.restore();
        }
    });

    test("voice backfill skips replaced and reverted answers, even with their recordings available", async () => {
        const fx = await voiceAnswerFixture();
        try {
            const meeting = fx.meeting.id;

            const first = await fx.answer();

            const second = await fx.journal.apply({
                meeting,
                actor: person,
                action: { kind: "answer", question: "i2", answer: "Bob Example", replaces: first.entry!.token },
            });
            const client = new InProcessMeetingsClient({ deps: { store: () => fx.store } });
            const result = await client.call("voice.backfill", { meetings: [meeting], dryRun: true });
            expect(result.rows).toMatchObject([
                { person: "Alice Example", added: 0, skipped: { "confirmation undone or replaced": 1 } },
                { person: "Bob Example", added: 2 },
            ]);
            await fx.journal.revert({ meeting, token: second.entry!.token, actor: person });
            await fx.journal.revert({ meeting, token: first.entry!.token, actor: person });
            fx.embed.mockClear();
            expect((await client.call("voice.backfill", { meetings: [meeting] })).added).toBe(0);
            expect(fx.embed).not.toHaveBeenCalled();
            expect(readVoiceStore(fx.project).people).toEqual({});
        } finally {
            fx.restore();
        }
    });

    test("voice backfill dry run reports counts and keeps the journal, record, cache and store untouched", async () => {
        const fx = await voiceAnswerFixture();
        try {
            await fx.answer();
            const meeting = fx.meeting.id;
            const folder = fx.store.folder(meeting);
            const files = readdirSync(folder, { recursive: true });
            const saved = readFileSync(fx.store.path(meeting));
            const history = readFileSync(fx.journal.path(meeting));
            const client = new InProcessMeetingsClient({ deps: { store: () => fx.store } });
            expect(await client.call("voice.backfill", { meetings: [meeting], dryRun: true })).toMatchObject({
                dryRun: true,
                added: 2,
                present: 0,
            });
            expect(fx.embed.mock.calls.at(-1)?.[0].cachePath).toBe("");
            expect(readVoiceStore(fx.project).people).toEqual({});
            expect(readFileSync(fx.store.path(meeting))).toEqual(saved);
            expect(readFileSync(fx.journal.path(meeting))).toEqual(history);
            expect(readdirSync(folder, { recursive: true })).toEqual(files);
        } finally {
            fx.restore();
        }
    });

    test("voice backfill counts an existing interval on another track and adds zero on the second run", async () => {
        const fx = await voiceAnswerFixture();
        try {
            const meeting = fx.meeting.id;
            const answer = await fx.answer();
            const original = (await fx.learn(answer.entry!.token)).voices![0]!.after;
            removeVoicePrint(fx.project, "Alice Example");
            const existing = { ...original, track: "mic-raw" as const, question: "another-confirmation" };
            addVoicePrint(fx.project, "Alice Example", existing, "fixture-model");
            const client = new InProcessMeetingsClient({ deps: { store: () => new MeetingStore(fx.store.storage) } });
            expect(await client.call("voice.backfill", { meetings: [meeting] })).toMatchObject({
                added: 1,
                present: 1,
            });
            expect(await client.call("voice.backfill", { meetings: [meeting, meeting] })).toMatchObject({
                added: 0,
                present: 2,
            });
            const prints = readVoiceStore(fx.project).people["Alice Example"]?.samples;
            expect(prints).toHaveLength(2);
            expect(prints).toContainEqual(existing);
        } finally {
            fx.restore();
        }
    });

    test("voice backfill refuses a meeting without a project and names its set command", async () => {
        const fx = await fixture([]);
        const client = new InProcessMeetingsClient({ deps: { store: () => fx.store } });
        await expect(client.call("voice.backfill", { meetings: [fx.meeting.id] })).rejects.toThrow(
            `tools meetings set ${fx.meeting.id} --project`
        );
    });

    test("voice backfill and live sampling leave a confirmed two-speaker answer out of the project store", async () => {
        const fx = await voiceAnswerFixture();
        try {
            const meeting = fx.meeting.id;
            const answer = await fx.journal.apply({
                meeting,
                actor: person,
                action: { kind: "answer", question: "i2", answer: "Alice Example + Bob Example" },
            });
            expect(answer.entry?.voices).toBeUndefined();
            const client = new InProcessMeetingsClient({ deps: { store: () => fx.store } });
            expect((await client.call("voice.backfill", { meetings: [meeting] })).added).toBe(0);
            expect(fx.embed).not.toHaveBeenCalled();
            expect(readVoiceStore(fx.project).people).toEqual({});
        } finally {
            fx.restore();
        }
    });

    test("voice backfill honors a partial Undo of a human confirm and ignores an agent answer", async () => {
        const fx = await voiceAnswerFixture(undefined, [
            speakerRange("i4", 0, {
                speaker: "Alice Example",
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { endSec: 5 },
            }),
            speakerRange("i5", 10, {
                speaker: "Bob Example",
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { endSec: 15 },
            }),
        ]);
        try {
            const meeting = fx.meeting.id;

            const confirm = await fx.journal.apply({
                meeting,
                actor: { kind: "cli" },
                action: { kind: "confirm", items: ["i4", "i5"] },
            });
            await fx.journal.revert({ meeting, actor: person, token: confirm.entry!.token, items: ["i4"] });
            await fx.journal.apply({
                meeting,
                actor: { kind: "agent", harness: "fixture", session: null },
                action: { kind: "answer", question: "i2", answer: "Alice Example", lookAlikes: "leave" },
            });
            const client = new InProcessMeetingsClient({ deps: { store: () => fx.store } });
            expect(await client.call("voice.backfill", { meetings: [meeting] })).toMatchObject({
                added: 1,
                present: 0,
            });
            expect(readVoiceStore(fx.project).people).toMatchObject({
                "Bob Example": { samples: [{ question: "i5", fromSec: 10 }] },
            });
            expect(readVoiceStore(fx.project).people["Alice Example"]).toBeUndefined();
        } finally {
            fx.restore();
        }
    });

    test("an ear answer can teach a person missing from seats and attendance", async () => {
        const fx = await voiceAnswerFixture();
        try {
            fx.meeting.seats = undefined;
            await fx.store.update(fx.meeting.id, { command: "fixture", change: "missing seats" }, (record) => {
                record.seats = undefined;
            });
            spyOn(fx.opened, "presence").mockResolvedValue([]);
            await fx.learn((await fx.answer()).entry!.token);
            expect(readVoiceStore(fx.project).people["Alice Example"]?.samples).toHaveLength(2);
        } finally {
            fx.restore();
        }
    });

    test("a changed speaker answer replaces its prints and Undo restores the original person's prints", async () => {
        const fx = await voiceAnswerFixture();
        try {
            const first = await fx.answer();
            await fx.learn(first.entry!.token);
            const original = readVoiceStore(fx.project);
            const second = await fx.journal.apply({
                meeting: fx.meeting.id,
                actor: person,
                action: { kind: "answer", question: "i2", answer: "Bob Example", replaces: first.entry!.token },
            });
            await fx.learn(second.entry!.token);
            expect(readVoiceStore(fx.project).people["Alice Example"]).toBeUndefined();
            expect(readVoiceStore(fx.project).people["Bob Example"]?.samples).toHaveLength(2);
            await fx.journal.revert({ meeting: fx.meeting.id, token: second.entry!.token, actor: person });
            expect(readVoiceStore(fx.project)).toEqual(original);
            removeVoicePrint(fx.project, "Alice Example");
            replayAnsweredVoiceSamples(fx.journal.read(fx.meeting.id).reverse());
            expect(readVoiceStore(fx.project)).toEqual(original);
        } finally {
            fx.restore();
        }
    });

    test("a person's saved answer samples only whole question lines, journals embeddings, and replays without sound", async () => {
        const fx = await voiceAnswerFixture();
        try {
            await fx.journal.plan({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i2", answer: "Alice Example" },
                actor: person,
            });
            expect(fx.embed).not.toHaveBeenCalled();
            const answer = await fx.answer();
            await fx.learn(answer.entry!.token);
            const prints = readVoiceStore(fx.project).people["Alice Example"]?.samples;
            expect(prints?.map((print) => print.fromSec)).toEqual([0, 5]);
            expect(fx.item("i3")?.status).toBe("suggested");
            const journal = new DecisionJournal({ store: new MeetingStore(fx.store.storage), ledger: () => {} });
            const entries = journal.read(fx.meeting.id);
            expect(entries[0]?.voices?.map((change) => change.after)).toEqual(prints);
            expect(answer.entry?.voices).toBeUndefined();
            const saved = readVoiceStore(fx.project);
            removeVoicePrint(fx.project, "Alice Example");
            fx.embed.mockRejectedValue(new Error("replay must use persisted embeddings"));
            replayAnsweredVoiceSamples(entries);
            expect(readVoiceStore(fx.project)).toEqual(saved);
            replayAnsweredVoiceSamples(entries);
            expect(readVoiceStore(fx.project)).toEqual(saved);
        } finally {
            fx.restore();
        }
    });

    test("a failed record save rolls the samples and journal back together", async () => {
        const fx = await voiceAnswerFixture();
        const path = fx.store.path(fx.meeting.id);
        const before = readFileSync(path);
        const write = atomicFile.atomicWriteFileSync;
        const fail = spyOn(atomicFile, "atomicWriteFileSync").mockImplementation((file, data, options) => {
            if (file === path) {
                throw new Error("fixture save refused");
            }
            return write(file, data, options);
        });
        try {
            await expect(fx.answer()).rejects.toThrow("fixture save refused");
            expect(fx.embed).not.toHaveBeenCalled();
            expect(readVoiceStore(fx.project).people).toEqual({});
            expect(readVoiceLibrary().library).toMatchObject({ samples: [], receipts: [] });
            expect(readFileSync(path)).toEqual(before);
            expect(fx.events()).toEqual([]);
            expect(
                new DecisionJournal({ store: new MeetingStore(fx.store.storage), ledger: () => {} }).read(fx.meeting.id)
            ).toEqual([]);
            expect(
                new MeetingStore(fx.store.storage).read(fx.meeting.id)?.items.find((item) => item.id === "i2")?.status
            ).toBe("suggested");
        } finally {
            fail.mockRestore();
            fx.restore();
        }
    });

    test("Undo after reopening removes exactly the answer's samples; replay and Undo of Undo agree", async () => {
        const fx = await voiceAnswerFixture();
        try {
            const answer = await fx.answer();
            const unrelated: VoicePrint = {
                ...(await fx.learn(answer.entry!.token)).voices![0]!.after,
                track: "mic-raw",
                question: "other-question",
                confirmedAt: "later-confirmation",
            };
            addVoicePrint(fx.project, "Alice Example", unrelated, "fixture-model");
            const journal = new DecisionJournal({ store: new MeetingStore(fx.store.storage), ledger: () => {} });
            const undo = await journal.revert({ meeting: fx.meeting.id, token: answer.entry!.token, actor: person });
            expect(readVoiceStore(fx.project).people["Alice Example"]?.samples).toEqual([unrelated]);
            expect(
                new MeetingStore(fx.store.storage).read(fx.meeting.id)?.items.find((item) => item.id === "i2")?.status
            ).toBe("suggested");
            removeVoicePrint(fx.project, "Alice Example");
            replayAnsweredVoiceSamples(journal.read(fx.meeting.id).reverse());
            expect(readVoiceStore(fx.project).people).toEqual({});
            await journal.revert({ meeting: fx.meeting.id, token: undo.entry!.token, actor: person });
            const restored = readVoiceStore(fx.project);
            expect(restored.people["Alice Example"]?.samples).toHaveLength(2);
            removeVoicePrint(fx.project, "Alice Example");
            replayAnsweredVoiceSamples(journal.read(fx.meeting.id).reverse());
            expect(readVoiceStore(fx.project)).toEqual(restored);
        } finally {
            fx.restore();
        }
    });

    test("withdrawing a legacy confirmation puts back the print it replaced only while that print's own confirmation is live", () => {
        const window = { meeting: "m-legacy", sourceSha: "sha-legacy", fromSec: 0, toSec: 5 };
        const older: VoicePrint = {
            ...window,
            seat: "mic",
            track: "source-mic",
            embedding: [1, 0],
            confirmedAt: "2026-11-09T17:10:00.000Z",
            question: "i8",
        };
        const newer: VoicePrint = {
            ...older,
            embedding: [0, 1],
            confirmedAt: "2026-11-09T17:20:00.000Z",
            question: "i9",
        };
        const asked = (id: string, token?: string) => ({
            id,
            kind: "question",
            about: "speaker",
            fromSec: 0,
            toSec: 10,
            question: "Who speaks here?",
            choices: ["Alice Example", "Bob Example"],
            decides: [],
            rules: [],
            suggestedAt: now,
            ...(token
                ? {
                      status: "confirmed",
                      answer: "Alice Example",
                      decidedAt: now,
                      decision: { token, previous: { status: "suggested" } },
                  }
                : { status: "suggested" }),
        });
        const entry = (token: string, at: string, rest: Record<string, unknown>) =>
            journalEntrySchema.parse({ token, at, meeting: "m-legacy", actor: person, ...rest });
        const answer = (token: string, at: string, item: string, voice: Record<string, unknown>) =>
            entry(token, at, {
                action: { kind: "answer", question: item, answer: "Alice Example" },
                question: item,
                changes: [{ id: item, before: asked(item), after: asked(item, token) }],
                voices: [{ person: "Alice Example", model: "fixture-model", item, ...voice }],
            });
        const withdraw = (token: string, at: string, item: string, of: string) =>
            entry(token, at, {
                action: { kind: "revert", token: of },
                changes: [{ id: item, before: asked(item, of), after: asked(item) }],
            });

        for (const firstWithdrawn of [false, true]) {
            const project = `journal-voice-legacy-${++stores}`;
            const confirmedOlder = answer("ta", "2026-11-09T17:10:00.000Z", "i8", { project, after: older });
            // The legacy store kept one print per window: the newer confirmation replaced the older one's print.
            const confirmedNewer = answer("tb", "2026-11-09T17:20:00.000Z", "i9", {
                project,
                before: older,
                after: newer,
            });
            insertVoiceSample({
                project,
                owner: { name: "Alice Example" },
                model: "fixture-model",
                print: newer,
                source: sourceForVoicePrint(newer),
                origin: "answer",
                acquiredBy: "live",
                decision: { token: "tb", item: "i9" },
            });
            const saved = [
                ...(firstWithdrawn ? [withdraw("wa", "2026-11-09T17:30:00.000Z", "i8", "ta")] : []),
                confirmedNewer,
                confirmedOlder,
            ];
            const known = new Map(saved.map((one) => [one.token, one]));
            const outcome = transitionAnsweredVoiceSamples({
                entry: withdraw("wb", "2026-11-09T17:40:00.000Z", "i9", "tb"),
                entryOf: (token) => known.get(token),
                journal: () => saved,
                project,
            });
            const samples = readVoiceStore(project).people["Alice Example"]?.samples ?? [];
            if (firstWithdrawn) {
                expect(samples).toEqual([]);
                expect(outcome.notRestored.map((change) => change.before?.confirmedAt)).toEqual([older.confirmedAt]);
            } else {
                expect(samples.map((print) => print.confirmedAt)).toEqual([older.confirmedAt]);
                expect(outcome.notRestored).toEqual([]);
            }
        }
    });

    test("agent answers, model confirmations, and meetings without a project never seed a voice", async () => {
        for (const mode of ["agent", "confirm", "no-project"] as const) {
            const fx = await voiceAnswerFixture(mode === "no-project" ? "" : undefined);
            try {
                await fx.journal.apply({
                    meeting: fx.meeting.id,
                    action:
                        mode === "confirm"
                            ? { kind: "confirm", items: ["i3"] }
                            : { kind: "answer", question: "i2", answer: "Alice Example" },
                    actor: mode === "agent" ? { kind: "agent", harness: "fixture", session: null } : person,
                });
                expect(fx.embed).not.toHaveBeenCalled();
                if (fx.project) {
                    expect(readVoiceStore(fx.project).people).toEqual({});
                }
            } finally {
                fx.restore();
            }
        }
    });
});

describe("decision journal", () => {
    test("reopening different tokens reads the journal once per decision", async () => {
        const ids = ["i1", "i2", "i3"];
        const fx = await fixture(ids.map((id, index) => term(id, 10 + index, { proposed: "ADA" })));
        for (const id of ids) {
            await fx.journal.apply({ meeting: fx.meeting.id, action: { kind: "confirm", items: [id] }, actor: person });
        }
        const reads = spyOn(fileLines, "readLinesSync");
        try {
            await fx.journal.apply({ meeting: fx.meeting.id, action: { kind: "reopen", items: ids }, actor: person });
            expect(reads.mock.calls.filter(([path]) => path === fx.journal.path(fx.meeting.id))).toHaveLength(1);
            expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items.map((item) => item.status)).toEqual([
                "suggested",
                "suggested",
                "suggested",
            ]);
            reads.mockClear();
            await fx.journal.apply({ meeting: fx.meeting.id, action: { kind: "confirm", items: ids }, actor: person });
            await fx.journal.apply({ meeting: fx.meeting.id, action: { kind: "reopen", items: ids }, actor: person });
            expect(reads.mock.calls.filter(([path]) => path === fx.journal.path(fx.meeting.id))).toHaveLength(1);
            expect(
                new MeetingStore(fx.store.storage)
                    .read(fx.meeting.id)!
                    .items.every((item) => item.status === "suggested")
            ).toBe(true);
        } finally {
            reads.mockRestore();
        }
    });

    test("the internal observer receives committed locked snapshots and excludes the next queued write", async () => {
        const fx = await fixture(lookAlikes());
        const snapshots: Array<{ before: MeetingRecord; after: MeetingRecord }> = [];
        const queued: Array<Promise<MeetingRecord>> = [];
        const journal = new DecisionJournal({
            store: fx.store,
            ledger: () => {},
            now: () => new Date(now),
            onApplied: (snapshot) => {
                snapshots.push(snapshot);
                expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)).toEqual(snapshot.after);
                queued.push(
                    fx.store.update(fx.meeting.id, { command: "test", change: "concurrent title" }, (record) => {
                        record.title = "Next writer";
                    })
                );
            },
        });
        const request = { meeting: fx.meeting.id, action: { kind: "confirm", items: ["i1"] } as const, actor: person };
        await journal.plan({ ...request, action: { kind: "confirm", items: ["i1"] } });
        expect(snapshots).toHaveLength(0);
        await journal.apply({ ...request, action: { kind: "confirm", items: ["i1"] } });
        await Promise.all(queued);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]?.before.items[0]?.status).toBe("suggested");
        expect(snapshots[0]?.after.items[0]?.status).toBe("confirmed");
        expect(snapshots[0]?.after.title).toBe("Harbor sync");
        expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)?.title).toBe("Next writer");
        await journal.apply({ ...request, action: { kind: "confirm", items: ["i1"] } });
        expect(snapshots).toHaveLength(1);
    });

    test('an answer that leaves its look-alikes decides only its own question (the window\'s "Only this question")', async () => {
        const fx = await fixture(lookAlikes());
        const action = { kind: "answer", question: "Q1", answer: "ADO", lookAlikes: "leave" } as const;
        const planned = await fx.journal.plan({ meeting: fx.meeting.id, action, actor: person });

        expect(planned.entry).toMatchObject({ settled: [], decided: ["i1", "i3"] });

        const { entry } = await fx.journal.apply({ meeting: fx.meeting.id, action, actor: person });

        expect(entry).toMatchObject({ question: "i3", settled: [], decided: ["i1", "i3"] });
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "ADO" });
        expect(fx.item("i4")).toMatchObject({ status: "suggested" });
        expect(fx.item("i2")).toMatchObject({ status: "suggested", proposed: "ADA" });
    });

    test("an answer and the look-alike it settled are one entry, and its token reverts both", async () => {
        const fx = await fixture(lookAlikes());
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "Q1", answer: "ADO", comment: "heard twice" },
            actor: person,
            reason: "the speaker spelled it",
        });

        expect(entry).toMatchObject({ question: "i3", settled: ["i4"], decided: ["i1", "i2", "i3", "i4"] });
        expect(fx.item("i2")).toMatchObject({
            status: "confirmed",
            proposed: "ADO",
            decision: {
                token: entry?.token,
                actor: person,
                entry: { action: "answer", reason: "the speaker spelled it", question: "i3" },
            },
        });

        const reverted = await fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: person });

        for (const id of ["i1", "i2", "i3", "i4"]) {
            expect(fx.item(id)).toMatchObject({ status: "suggested" });
            expect(fx.item(id)).not.toHaveProperty("decision");
            expect(fx.item(id)).not.toHaveProperty("decidedAt");
        }

        expect(fx.item("i1")).toMatchObject({ proposed: "ADA" });
        expect(fx.item("i3")).not.toHaveProperty("answer");
        expect(reverted.entry?.action).toEqual({ kind: "revert", token: entry!.token });
        expect(fx.events().map((event) => event.event)).toEqual(["answered", "reopened"]);
        expect(fx.events()[1]).toMatchObject({ item: "i3", also: ["i4"] });
        // Each confirmation, then its withdrawal: dictionary suggest reads the pair as no evidence.
        expect(fx.ledger.map((line) => [line.item, line.fixed, line.retracted === true])).toEqual([
            ["i1", "ADO", false],
            ["i2", "ADO", false],
            ["i1", "ADO", true],
            ["i2", "ADO", true],
        ]);
    });

    test("a later decision on one of its items refuses the revert, and nothing is undone", async () => {
        const fx = await fixture(lookAlikes());
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO" },
            actor: person,
        });
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "reject", items: ["i2"] },
            actor: { kind: "cli" },
        });

        await expect(
            fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: person })
        ).rejects.toMatchObject({ code: "item-changed" });
        expect(fx.item("i3")).toMatchObject({ status: "confirmed", answer: "ADO" });
        expect(fx.item("i2")).toMatchObject({ status: "rejected" });
    });

    test("a filtered reject skips an item confirmed after the filter picked it", async () => {
        const fx = await fixture([
            term("i1", 10, { proposed: "ADA", confidence: 0.4 }),
            term("i2", 20, { proposed: "ADA", confidence: 0.3 }),
        ]);
        const filter = { kind: "term" as const, where: "confidence<0.5" };
        const picked = rejectFilterIds(fx.store.read(fx.meeting.id)!.items, filter);
        expect(picked).toEqual(["i1", "i2"]);
        await fx.journal.apply({ meeting: fx.meeting.id, action: { kind: "confirm", items: ["i1"] }, actor: person });

        const { skipped } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "reject", items: picked, filter },
            actor: { kind: "cli" },
        });

        expect(fx.item("i1")).toMatchObject({ status: "confirmed" });
        expect(fx.item("i2")).toMatchObject({ status: "rejected" });
        expect(skipped).toEqual([{ id: "i1", reason: "it no longer matches the filter", needs: "nothing" }]);
    });

    test("plan answers the entry an apply would make and writes nothing", async () => {
        const fx = await fixture(lookAlikes());
        const recordPath = fx.store.path(fx.meeting.id);
        const bytes = readFileSync(recordPath, "utf8");
        const planned = await fx.journal.plan({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO" },
            actor: { kind: "window" },
        });

        expect(planned.entry).toMatchObject({ settled: ["i4"], decided: ["i1", "i2", "i3", "i4"] });
        expect(readFileSync(recordPath, "utf8")).toBe(bytes);
        expect(existsSync(join(fx.store.folder(fx.meeting.id), JOURNAL_FILE))).toBe(false);
        expect(fx.events()).toEqual([]);
        expect(fx.ledger).toEqual([]);
    });

    test("an agent caller is recorded with its harness and session, and a person at a command as cli", async () => {
        const agent = callerActor({ agent: "codex", sessionId: "1234abcd-5678", isInAgent: true });
        expect(agent).toEqual({
            kind: "agent",
            harness: "codex",
            session: "1234abcd-5678",
            caller: { harness: "codex", session: "1234abcd-5678" },
        });
        expect(callerActor({ agent: "unknown", sessionId: null, isInAgent: false })).toEqual({ kind: "cli" });

        const fx = await fixture([term("i1", 10, { proposed: "wiki" })]);
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i1"] },
            actor: agent,
            reason: "the dictionary has it",
        });

        expect(fx.item("i1")?.decision?.actor).toEqual(agent);
        expect(fx.journal.read(fx.meeting.id)).toEqual([
            expect.objectContaining({ token: entry?.token, actor: agent }),
        ]);
        expect(actorText(agent)).toBe("an agent (Codex, session 1234abcd)");
        expect(actorText({ kind: "window" })).toBe("you");
        expect(actorText({ kind: "listen" })).toBe("you in the terminal");
        expect(actorText({ kind: "agent", harness: "claude-code", session: null })).toBe("an agent (Claude Code)");
        expect(actorText({ kind: "agent", harness: "grok", session: null })).toBe("an agent (Grok)");
        expect(actorText({ kind: "agent", harness: "other-agent", session: null })).toBe("an agent (other-agent)");
        expect(actorText({ kind: "unknown" })).toBe("someone, before the history existed");
    });

    test("a rule's decision reads as what the rule looked at, never its id, in the words a row shows after 'by'", () => {
        const rule = { kind: "rule", rule: MeetingRule.Attendance } as const;
        const record = meetingRecord("rule-decided", {
            items: [
                term("i1", 10, {
                    status: "confirmed",
                    proposed: "Ada",
                    decision: {
                        token: "t1",
                        previous: { status: "suggested" },
                        actor: rule,
                        entry: { action: "confirm" },
                    },
                }),
            ],
        });

        expect(actorText(rule)).toBe("a rule (the attendance record shows who was there)");
        expect(reviewRow(record, record.items[0]!).decision?.by).toBe(
            "a rule (the attendance record shows who was there)"
        );
        // An id this build has no words for (a record from another build) still never reaches the screen.
        expect(actorText({ kind: "rule", rule: "E2" })).toBe("a rule");
    });

    test("a future journal action remains visible, cannot be undone, and does not block known decisions", async () => {
        const fx = await fixture([term("i1", 10, { proposed: "Wiki" })]);
        const result = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i1"] },
            actor: person,
        });
        const file = fx.journal.path(fx.meeting.id);
        appendFileSync(
            file,
            `${SafeJSON.stringify({
                token: "future-token",
                at: now,
                meeting: fx.meeting.id,
                actor: { kind: "window" },
                action: { kind: "future-action", extra: { version: 9 } },
                changes: [],
            })}\n`
        );
        const bytes = readFileSync(file, "utf8");
        const record = readFileSync(fx.store.path(fx.meeting.id), "utf8");
        const entries = fx.journal.read(fx.meeting.id);
        expect(entries).toHaveLength(2);
        expect(entries[0]?.action).toEqual({ kind: "unsupported", name: "future-action" });
        expect(journalEntrySchema.parse(entries[0]).action).toEqual(entries[0]?.action);
        expect(decisionActionSchema.safeParse({ kind: "unsupported", name: "future-action" }).success).toBe(false);
        expect(journalEntrySchema.safeParse({ ...entries[0], action: { kind: "answer" } }).success).toBe(false);
        await expect(
            fx.journal.revert({ meeting: fx.meeting.id, token: "future-token", actor: person })
        ).rejects.toThrow("newer build");
        expect(readFileSync(file, "utf8")).toBe(bytes);
        expect(readFileSync(fx.store.path(fx.meeting.id), "utf8")).toBe(record);
        await fx.journal.revert({ meeting: fx.meeting.id, token: result.entry!.token, actor: person });
        expect(fx.item("i1")?.status).toBe("suggested");
        expect(readFileSync(file, "utf8").startsWith(bytes)).toBe(true);
    });

    test("an item decided before the journal reads as unknown, and its old token still reopens it", async () => {
        const fx = await fixture([
            term("i1", 10, {
                status: "confirmed",
                proposed: "Wiki",
                decidedAt: now,
                decision: { token: "older-token", previous: { status: "suggested", proposed: "wiki" } },
            }),
        ]);
        const legacy = fx.item("i1")!;

        expect(actorOf(legacy)).toEqual({ kind: "unknown" });

        const { entry } = await fx.journal.revert({
            meeting: fx.meeting.id,
            token: "older-token",
            items: ["i1"],
            actor: { kind: "window" },
        });

        expect(entry?.changes.map((change) => change.id)).toEqual(["i1"]);
        expect(fx.item("i1")).toMatchObject({ status: "suggested", proposed: "wiki" });
        expect(fx.item("i1")).not.toHaveProperty("decision");
    });

    test("a respelling confirms the item with the new text (R45) and its Undo brings the proposal back", async () => {
        const fx = await fixture([term("i1", 10, { heard: "OMP", proposed: "OMP" })]);
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "respell", item: "i1", text: " EMP " },
            actor: { kind: "window" },
        });

        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "EMP" });
        expect(fx.item("i1")?.decision?.entry).toEqual({ action: "respell" });
        expect(fx.ledger).toEqual([expect.objectContaining({ heard: "OMP", fixed: "EMP" })]);

        const same = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "respell", item: "i1", text: "EMP" },
            actor: { kind: "window" },
        });
        expect(same).toEqual({ skipped: [{ id: "i1", reason: 'it is confirmed as "EMP" already', needs: "nothing" }] });

        await fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: { kind: "window" } });
        expect(fx.item("i1")).toMatchObject({ status: "suggested", proposed: "OMP" });
    });

    test("confirming a stem term with another spelling moves its replacement stem too", async () => {
        const fx = await fixture([term("i1", 10, { heardStem: "Ada", proposed: "ADA", proposedStem: "ADA" })]);
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i1"], proposed: "ADO" },
            actor: person,
        });

        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "ADO", proposedStem: "ADO" });
    });

    test("a respelt question names the answer command with the text quoted for the shell", async () => {
        const fx = await fixture([question("i1")]);
        const result = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "respell", item: "i1", text: 'Alice "Work" $(id)' },
            actor: { kind: "window" },
        });

        expect(result.skipped?.[0]?.reason).toEndWith(`--answer 'Alice "Work" $(id)'`);
    });

    test("spelling reach survives reopen, changes only selected lines and can decline dictionary teaching", async () => {
        const fx = await fixture([term("i1", 5, { proposed: "ADA" })]);
        const reach = {
            lines: [
                { atSec: 5, line: 0 },
                { atSec: 15, line: 2 },
            ],
            dictionary: false,
        };
        const action = decisionActionSchema.parse({ kind: "confirm", items: ["i1"], reach });
        const decided = await fx.journal.apply({ meeting: fx.meeting.id, action, actor: person });
        const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        const transcript = [5, 10, 15].map((startSec) => ({ startSec, speaker: "Speaker 1", text: "Ada is here" }));
        const corrected = correctTranscript({
            record: reopened,
            transcript,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            dictionary: false,
        });
        expect(corrected.entries.map((line) => line.text)).toEqual(["ADA is here", "Ada is here", "ADA is here"]);
        expect(corrected.outcomes.filter((outcome) => outcome.item === "i1")).toHaveLength(1);
        expect(corrected.outcomes.find((outcome) => outcome.item === "i1")).toMatchObject({
            status: "applied",
            lines: [{ index: 0 }, { index: 2 }],
        });
        expect(reopened.items[0]).toMatchObject({ reach });
        expect(fx.ledger[0]).toMatchObject({ learn: false });
        await fx.journal.revert({ meeting: fx.meeting.id, token: decided.entry!.token, actor: person });
        expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)?.items[0]).not.toHaveProperty("reach");
    });

    test("an answer with learn add writes the dictionary entry, and its Undo removes that entry", async () => {
        const words = { heard: "zorb", rules: [MeetingRule.UnknownWord], evidence: { occurrences: 3 } };
        const fx = await fixture(
            [term("i1", 5, words), question("i2", { heard: "zorb", choices: [], decides: ["i1"], group: "words" })],
            {},
            { project: "work" }
        );
        const config = new MeetingsConfigStore(fx.store.storage);
        const entries = async () => (await config.read()).projects.work?.dictionary?.entries ?? [];
        const answer = (text: string) =>
            fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i2", answer: text, learn: "add" },
                actor: person,
            });

        const fixed = await answer("sorb");
        expect(await entries()).toEqual([{ type: "fix", value: "zorb", substitution: "sorb" }]);
        expect(fixed.entry?.dictionary).toEqual([
            {
                scope: { kind: "project", project: "work" },
                after: { type: "fix", value: "zorb", substitution: "sorb" },
            },
        ]);
        await fx.journal.revert({ meeting: fx.meeting.id, token: fixed.entry!.token, actor: person });
        expect(await entries()).toEqual([]);
        expect(fx.item("i1")).toMatchObject({ status: "suggested" });

        const kept = await answer("zorb");
        expect(await entries()).toEqual([{ type: "keep", value: "zorb" }]);
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "zorb" });

        // An entry edited after the answer is the person's own now: the Undo leaves it and says so.
        await config.putDictionaryEntry(
            { kind: "project", project: "work" },
            { type: "fix", value: "zorb", substitution: "zorbik" }
        );
        const undone = await fx.journal.revert({ meeting: fx.meeting.id, token: kept.entry!.token, actor: person });
        expect(undone.warnings).toContain('The work dictionary entry "zorb" changed since this answer; it stays.');
        expect(await entries()).toEqual([{ type: "fix", value: "zorb", substitution: "zorbik" }]);
    });

    async function learnFixture() {
        const words = { heard: "zorb", rules: [MeetingRule.UnknownWord], evidence: { occurrences: 3 } };
        const fx = await fixture(
            [term("i1", 5, words), question("i2", { heard: "zorb", choices: [], decides: ["i1"], group: "words" })],
            {},
            { project: "work" }
        );
        const config = new MeetingsConfigStore(fx.store.storage);
        const entries = async () => (await config.read()).projects.work?.dictionary?.entries ?? [];
        const answer = (text: string, replaces?: string) =>
            fx.journal.apply({
                meeting: fx.meeting.id,
                action: {
                    kind: "answer",
                    question: "i2",
                    answer: text,
                    learn: "add",
                    ...(replaces ? { replaces } : {}),
                },
                actor: person,
            });
        return { fx, config, entries, answer };
    }

    test("a changed answer with learn add replaces the earlier answer's entry, and its Undo brings that entry back", async () => {
        const { fx, entries, answer } = await learnFixture();
        const first = await answer("sorb");
        const changed = await answer("zorbik", first.entry!.token);

        expect(await entries()).toEqual([{ type: "fix", value: "zorb", substitution: "zorbik" }]);
        expect(changed.entry?.dictionary).toEqual([
            {
                scope: { kind: "project", project: "work" },
                before: { type: "fix", value: "zorb", substitution: "sorb" },
                after: { type: "fix", value: "zorb", substitution: "zorbik" },
            },
        ]);
        await fx.journal.revert({ meeting: fx.meeting.id, token: changed.entry!.token, actor: person });
        expect(await entries()).toEqual([{ type: "fix", value: "zorb", substitution: "sorb" }]);
    });

    test("an Undo whose dictionary write fails leaves the record and the dictionary as they were, so a retry works", async () => {
        const { fx, entries, answer } = await learnFixture();
        const fixed = await answer("sorb");
        const failing = spyOn(MeetingsConfigStore.prototype, "changeDictionaryEntryIfSame").mockRejectedValueOnce(
            new Error("config disk full")
        );

        try {
            await expect(
                fx.journal.revert({ meeting: fx.meeting.id, token: fixed.entry!.token, actor: person })
            ).rejects.toThrow("config disk full");
        } finally {
            failing.mockRestore();
        }

        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "sorb" });
        expect(await entries()).toEqual([{ type: "fix", value: "zorb", substitution: "sorb" }]);
        await fx.journal.revert({ meeting: fx.meeting.id, token: fixed.entry!.token, actor: person });
        expect(fx.item("i1")).toMatchObject({ status: "suggested" });
        expect(await entries()).toEqual([]);
    });

    test("an Undo leaves a dictionary entry edited after it read the config, and says so", async () => {
        const { fx, config, entries, answer } = await learnFixture();
        const fixed = await answer("sorb");
        const original = MeetingsConfigStore.prototype.changeDictionaryEntryIfSame;
        const racing = spyOn(MeetingsConfigStore.prototype, "changeDictionaryEntryIfSame").mockImplementationOnce(
            async function (this: MeetingsConfigStore, scope, change) {
                // A person edits the entry between the Undo's read and its write.
                await config.putDictionaryEntry(scope, { type: "fix", value: "zorb", substitution: "zorbik" });
                return original.call(this, scope, change);
            }
        );

        try {
            const undone = await fx.journal.revert({
                meeting: fx.meeting.id,
                token: fixed.entry!.token,
                actor: person,
            });
            expect(undone.warnings).toContain('The work dictionary entry "zorb" changed since this answer; it stays.');
            expect(undone.entry?.dictionary).toBeUndefined();
        } finally {
            racing.mockRestore();
        }

        expect(await entries()).toEqual([{ type: "fix", value: "zorb", substitution: "zorbik" }]);
    });

    test("a word corrected without learn leaves one dictionary question; a person's yes writes the entry, an agent's is refused", async () => {
        const words = { heard: "zorb", rules: [MeetingRule.UnknownWord], evidence: { occurrences: 31 } };
        const fx = await fixture(
            [term("i1", 5, words), question("i2", { heard: "zorb", choices: [], decides: ["i1"], group: "words" })],
            {},
            { project: "work" }
        );
        const config = new MeetingsConfigStore(fx.store.storage);
        const entries = async () => (await config.read()).projects.work?.dictionary?.entries ?? [];
        const agent = { kind: "agent", harness: "claude", session: null } as const;

        // Not only an agent: a rule and an unrecorded actor are not a person either. The refusal is an instruction
        // for the agent in the one shape every instruction has (docs/adr/0049-agent-instructions.md).
        for (const actor of [agent, { kind: "rule", rule: "fixture" } as const, { kind: "unknown" } as const]) {
            await expect(
                fx.journal.apply({
                    meeting: fx.meeting.id,
                    action: { kind: "answer", question: "i2", answer: "sorb", learn: "add" },
                    actor,
                })
            ).rejects.toThrow("==== FOR AGENTS (error) ====\nOnly a person adds a word to the dictionary");
        }
        const answered = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i2", answer: "sorb" },
            actor: agent,
        });
        expect(await entries()).toEqual([]);
        const asks = fx.store
            .read(fx.meeting.id)!
            .items.filter((item) => item.kind === "question" && item.about === "dictionary");
        expect(asks).toEqual([
            expect.objectContaining({
                status: "suggested",
                group: "words",
                heard: "zorb",
                choices: ["add", "do not add"],
                priority: 3,
                evidence: { fixed: "sorb", occurrences: 31, item: "i1" },
            }),
        ]);
        const ask = asks[0]!.id;
        await expect(
            fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: ask, answer: "add" },
                actor: agent,
            })
        ).rejects.toThrow("person");

        const yes = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: ask, answer: "add" },
            actor: person,
        });
        expect(await entries()).toEqual([{ type: "fix", value: "zorb", substitution: "sorb" }]);
        await fx.journal.revert({ meeting: fx.meeting.id, token: yes.entry!.token, actor: person });
        expect(await entries()).toEqual([]);
        expect(fx.item(ask)).toMatchObject({ status: "suggested" });

        // The Undo of the word's answer takes its dictionary question back too.
        await fx.journal.revert({ meeting: fx.meeting.id, token: answered.entry!.token, actor: person });
        expect(fx.item(ask)).toBeUndefined();
    });

    test("spelling preview resolves moved line addresses and omits untimed lines", async () => {
        const fx = await fixture([term("i1", 5, { proposed: "ADA" })]);
        const planned = await fx.journal.plan({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i1"], reach: { lines: [{ atSec: 10, line: 1 }] } },
            actor: person,
        });
        const reach = decisionReach({
            entry: planned.entry!,
            named: ["i1"],
            transcript: [
                { speaker: "Speaker 1", text: "Ada has no timestamp" },
                { startSec: 5, speaker: "Speaker 1", text: "Ada is here" },
                { startSec: 10, speaker: "Speaker 1", text: "Ada is there" },
            ],
            ledger: [],
            repeats: 2,
        });
        expect(reach.spelling?.occurrences.map(({ line, selected }) => ({ line, selected }))).toEqual([
            { line: 1, selected: false },
            { line: 2, selected: true },
        ]);
    });

    test("spelling reach names the heard and the proposed words and where each line says them (U12)", async () => {
        const fx = await fixture([term("i1", 5, { proposed: "ADA" })]);
        const planned = await fx.journal.plan({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i1"] },
            actor: person,
        });
        const reach = decisionReach({
            entry: planned.entry!,
            named: ["i1"],
            transcript: [
                { startSec: 5, speaker: "Speaker 1", text: "Ada is here, Ada again" },
                // An emoji is two UTF-16 units: the range counts them as the window's NSRange does.
                { startSec: 10, speaker: "Speaker 1", text: "😀 Ada" },
                { startSec: 15, speaker: "Speaker 1", text: "Nothing to change" },
            ],
            ledger: [],
            repeats: 2,
        });

        expect(reach.spelling).toMatchObject({ heard: "Ada", proposed: "ADA" });
        expect(reach.spelling?.occurrences.map(({ line, ranges }) => ({ line, ranges }))).toEqual([
            {
                line: 0,
                ranges: [
                    { location: 0, length: 3 },
                    { location: 13, length: 3 },
                ],
            },
            { line: 1, ranges: [{ location: 3, length: 3 }] },
        ]);
    });

    test("changing only spelling reach stamps a new decision and permits explicit dictionary teaching", async () => {
        const fx = await fixture([term("i1", 5, { proposed: "ADA" })]);
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: decisionActionSchema.parse({
                kind: "confirm",
                items: ["i1"],
                reach: { lines: [{ atSec: 5, line: 0 }], dictionary: false },
            }),
            actor: person,
        });
        const nextReach = {
            lines: [
                { atSec: 5, line: 0 },
                { atSec: 10, line: 1 },
            ],
            dictionary: true,
        };
        const second = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: decisionActionSchema.parse({ kind: "respell", item: "i1", text: "ADA", reach: nextReach }),
            actor: person,
        });
        const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(reopened.items[0]).toMatchObject({ reach: nextReach, decision: { token: second.entry!.token } });
        expect(second.entry!.token).not.toBe(first.entry!.token);
        expect(fx.ledger.at(-1)).toMatchObject({ scope: "line", learn: true });
        await fx.journal.revert({ meeting: fx.meeting.id, token: second.entry!.token, actor: person });
        expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)?.items[0]).toMatchObject({
            reach: { lines: [{ atSec: 5, line: 0 }], dictionary: false },
        });
    });

    test("rephrasing a question preserves its answer and targets, survives reopen, and undoes without deciding it", async () => {
        const fx = await fixture(lookAlikes());
        const before = fx.item("i3")!;
        if (before.kind !== "question") {
            throw new Error("fixture must hold a question");
        }
        const action = decisionActionSchema.parse({
            kind: "rephrase",
            question: "Q1",
            text: "Which API was named?",
            expectedText: "Which word (i3)?",
        });
        const edited = await fx.journal.apply({ meeting: fx.meeting.id, action, actor: person });
        expect(edited.entry?.decided).toEqual([]);
        expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)?.items.find((item) => item.id === "i3")).toEqual({
            ...before,
            question: "Which API was named?",
        });
        expect(fx.item("i1")?.status).toBe("suggested");
        await fx.journal.revert({ meeting: fx.meeting.id, token: edited.entry!.token, actor: person });
        expect(fx.item("i3")).toEqual(before);
        expect(fx.events()).toEqual([]);
        expect(fx.ledger).toEqual([]);
    });

    test("rephrasing refuses an outdated draft and undo refuses to overwrite a later wording", async () => {
        const fx = await fixture([question("i1", { status: "confirmed", answer: "ADA" })]);
        const apply = (text: string, expectedText: string) =>
            fx.journal.apply({
                meeting: fx.meeting.id,
                action: decisionActionSchema.parse({ kind: "rephrase", question: "i1", text, expectedText }),
                actor: person,
            });
        const first = await apply("First wording?", "Which word (i1)?");
        await expect(apply("Stale wording?", "Which word (i1)?")).rejects.toMatchObject({ code: "item-changed" });
        await apply("Second wording?", "First wording?");
        await expect(
            fx.journal.revert({ meeting: fx.meeting.id, token: first.entry!.token, actor: person })
        ).rejects.toMatchObject({ code: "item-changed" });
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", answer: "ADA", question: "Second wording?" });
    });

    test("a speaker rename is an entry with the label before and after, and its revert takes the name away", async () => {
        const fx = await fixture([], { S2: "Bob Example" });
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "rename", label: "S1", name: "Dana Example" },
            actor: { kind: "cli" },
        });

        expect(entry?.labels).toEqual([{ label: "S1", after: "Dana Example" }]);
        expect(fx.store.read(fx.meeting.id)?.speakers.labels).toEqual({ S2: "Bob Example", S1: "Dana Example" });

        await fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: { kind: "cli" } });
        expect(fx.store.read(fx.meeting.id)?.speakers.labels).toEqual({ S2: "Bob Example" });
    });

    test("the one behind a label's name is who gave it that name, not who gave the same name and took it back", async () => {
        const fx = await fixture([], {});
        const meeting = fx.meeting.id;
        const agent = { kind: "agent", harness: "fixture", session: null } as const;
        const rename = async (name: string, actor: DecisionActor) =>
            (await fx.journal.apply({ meeting, action: { kind: "rename", label: "S1", name }, actor })).entry!.token;
        const undo = async (token: string) =>
            (await fx.journal.revert({ meeting, token, actor: { kind: "cli" } })).entry!.token;
        const behind = () => {
            const record = fx.store.read(meeting)!;
            const name = record.speakers.labels.S1!;
            return [name, fx.journal.nameDeciders(record).renames.get(renameKey("S1", name))];
        };
        await rename("Alice Example", agent);
        const other = await rename("Bob Example", { kind: "cli" });
        const again = await rename("Alice Example", { kind: "cli" });
        expect(behind()).toEqual(["Alice Example", "cli"]);
        const undone = await undo(again);
        expect(behind()).toEqual(["Bob Example", "cli"]);
        const both = await undo(other);
        expect(behind()).toEqual(["Alice Example", "agent"]);
        // An Undo of an Undo puts the decision of the person back.
        await undo(both);
        expect(behind()).toEqual(["Bob Example", "cli"]);
        await undo(undone);
        expect(behind()).toEqual(["Alice Example", "cli"]);
    });

    test("read lists newest first, keeps only an item's entries, and names the revert that undid an entry", async () => {
        const fx = await fixture([term("i1", 10, { proposed: "wiki" }), term("i2", 20, { proposed: "jira" })]);
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i1"] },
            actor: { kind: "cli" },
        });
        const second = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "reject", items: ["i2"] },
            actor: { kind: "cli" },
        });
        const undo = await fx.journal.revert({ meeting: fx.meeting.id, token: first.entry!.token, actor: person });

        const tokens = (entries: Array<{ token: string }>): Array<string | undefined> =>
            entries.map((entry) => entry.token);

        expect(tokens(fx.journal.read(fx.meeting.id))).toEqual([
            undo.entry?.token,
            second.entry?.token,
            first.entry?.token,
        ]);
        expect(tokens(fx.journal.read(fx.meeting.id, { item: "i2" }))).toEqual([second.entry?.token]);
        expect(fx.journal.read(fx.meeting.id, { item: "i1" })[1]).toMatchObject({ revertedBy: undo.entry?.token });
        expect(fx.journal.read(fx.meeting.id, { limit: 1 })).toHaveLength(1);
    });

    // A torn line (a crash or a full disk during the append, a hand edit) is skipped, so the journal, every Undo by
    // token and the Esc of a listen round still work for the meeting.
    test("a line that is not JSON is skipped: read lists the others and their tokens still revert", async () => {
        const fx = await fixture([term("i1", 10, { proposed: "wiki" }), term("i2", 20, { proposed: "jira" })]);
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i1"] },
            actor: { kind: "cli" },
        });
        appendFileSync(fx.journal.path(fx.meeting.id), '{"token":"torn-line","at":"2026-11-09T18:0\n');
        const second = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i2"] },
            actor: { kind: "cli" },
        });

        expect(fx.journal.read(fx.meeting.id).map((entry): string | undefined => entry.token)).toEqual([
            second.entry?.token,
            first.entry?.token,
        ]);
        await fx.journal.revert({ meeting: fx.meeting.id, token: first.entry!.token, actor: person });
        expect(fx.item("i1")).toMatchObject({ status: "suggested" });
        expect(fx.item("i2")).toMatchObject({ status: "confirmed" });
    });

    // A decision is saved only with its journal line: a line that cannot be written leaves the record as it was, so a
    // retry decides it again (and journals it), and its Undo works. Before, the record kept the decision and the retry
    // skipped the item as decided, with no entry to undo.
    test("a journal line that cannot be written leaves the record undecided, so a retry journals it and its Undo works", async () => {
        const fx = await fixture(lookAlikes());
        const answer = { kind: "answer", question: "Q1", answer: "ADO" } as const;
        // A folder where the journal file goes: the append fails as a full disk or a missing permission would.
        mkdirSync(fx.journal.path(fx.meeting.id));

        await expect(fx.journal.apply({ meeting: fx.meeting.id, action: answer, actor: person })).rejects.toThrow();
        for (const id of ["i1", "i2", "i3", "i4"]) {
            expect(fx.item(id)).toMatchObject({ status: "suggested" });
            expect(fx.item(id)).not.toHaveProperty("decision");
        }
        expect(fx.events()).toEqual([]);
        expect(fx.ledger).toEqual([]);

        rmdirSync(fx.journal.path(fx.meeting.id));
        const { entry } = await fx.journal.apply({ meeting: fx.meeting.id, action: answer, actor: person });
        expect(entry?.decided).toEqual(["i1", "i2", "i3", "i4"]);

        await fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: person });
        expect(fx.item("i3")).toMatchObject({ status: "suggested" });
        expect(fx.events().map((event) => event.event)).toEqual(["answered", "reopened"]);
    });

    test("an answer log line that cannot be written takes the journal line back and saves nothing", async () => {
        const fx = await fixture(lookAlikes());
        mkdirSync(join(fx.store.folder(fx.meeting.id), ANSWER_LOG_FILE));

        await expect(
            fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "Q1", answer: "ADO" },
                actor: person,
            })
        ).rejects.toThrow();
        expect(readFileSync(fx.journal.path(fx.meeting.id), "utf8")).toBe("");
        expect(fx.journal.read(fx.meeting.id)).toEqual([]);
        expect(fx.item("i3")).toMatchObject({ status: "suggested" });
        expect(fx.ledger).toEqual([]);
    });

    test("a record that cannot be saved takes its journal and answer log lines back", async () => {
        const fx = await fixture(lookAlikes());
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "Q1", answer: "ADO" },
            actor: person,
        });
        const journalBefore = readFileSync(fx.journal.path(fx.meeting.id), "utf8");
        const write = spyOn(atomicFile, "atomicWriteFileSync").mockImplementationOnce(() => {
            throw new Error("ENOSPC: no space left on device");
        });

        try {
            await expect(
                fx.journal.revert({ meeting: fx.meeting.id, token: first.entry!.token, actor: person })
            ).rejects.toThrow("ENOSPC");
        } finally {
            write.mockRestore();
        }

        expect(readFileSync(fx.journal.path(fx.meeting.id), "utf8")).toBe(journalBefore);
        expect(fx.events().map((event) => event.event)).toEqual(["answered"]);
        expect(fx.item("i3")).toMatchObject({ status: "confirmed", decision: { token: first.entry!.token } });
        expect(fx.ledger.every((line) => line.retracted !== true)).toBe(true);

        await fx.journal.revert({ meeting: fx.meeting.id, token: first.entry!.token, actor: person });
        expect(fx.item("i3")).toMatchObject({ status: "suggested" });
        expect(fx.events().map((event) => event.event)).toEqual(["answered", "reopened"]);
    });

    // A real tear has no line end: the next entry must start on a line of its own, or it is glued onto the torn bytes
    // and the newest decision is the one that no longer reads.
    test("an entry after a torn last line without a line end still reads, and its token reverts", async () => {
        const fx = await fixture([term("i1", 10, { proposed: "wiki" })]);
        appendFileSync(fx.journal.path(fx.meeting.id), '{"token":"torn-line","at":"2026-11-09T18:0');
        const decided = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i1"] },
            actor: { kind: "cli" },
        });

        expect(fx.journal.read(fx.meeting.id).map((entry): string | undefined => entry.token)).toEqual([
            decided.entry?.token,
        ]);
        await fx.journal.revert({ meeting: fx.meeting.id, token: decided.entry!.token, actor: person });
        expect(fx.item("i1")).toMatchObject({ status: "suggested" });
    });

    test("an add is one entry with the items it made, and its Undo removes them unless decided since", async () => {
        const fx = await fixture([term("i1", 10)]);
        const finding = {
            kind: "term" as const,
            at: 20,
            heard: "harbour",
            proposed: "Harbor",
            confidence: 0.7,
            reason: "the agenda",
        };
        const added = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "add", findings: [finding, { ...finding, at: 30 }] },
            actor: { kind: "agent", harness: "codex", session: null },
        });

        expect(added.entry?.changes.map((change) => [change.id, change.before, change.after?.status])).toEqual([
            ["i2", undefined, "suggested"],
            ["i3", undefined, "suggested"],
        ]);
        expect(fx.store.read(fx.meeting.id)?.history.at(-1)).toMatchObject({
            command: "items add",
            change: "2 findings",
        });
        await fx.journal.apply({ meeting: fx.meeting.id, action: { kind: "confirm", items: ["i3"] }, actor: person });
        await expect(
            fx.journal.revert({ meeting: fx.meeting.id, token: added.entry!.token, actor: person })
        ).rejects.toThrow("i3 (confirmed now) was decided again");
        await fx.journal.revert({ meeting: fx.meeting.id, token: added.entry!.token, items: ["i2"], actor: person });
        expect(fx.store.read(fx.meeting.id)?.items.map((item) => item.id)).toEqual(["i1", "i3"]);
    });

    test("an agent's add saved before the plain-words rule still reads and undoes; only a new add is refused (U18)", async () => {
        const fx = await fixture([term("i1", 10)]);
        const finding = { kind: "term" as const, at: 20, heard: "harbour", proposed: "Harbor", confidence: 0.7 };
        const coded = "seat-of-one and rule RA agree";
        const added = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "add", findings: [{ ...finding, reason: "the agenda" }] },
            actor: { kind: "agent", harness: "codex", session: null },
        });
        const file = fx.journal.path(fx.meeting.id);
        writeFileSync(file, readFileSync(file, "utf8").replace('"the agenda"', SafeJSON.stringify(coded)));

        const entries = fx.journal.read(fx.meeting.id);
        expect(entries).toHaveLength(1);
        expect(journalEntrySchema.safeParse(entries[0]).success).toBe(true);
        expect(decisionActionSchema.safeParse({ kind: "add", findings: [{ ...finding, reason: coded }] }).success).toBe(
            false
        );
        await fx.journal.revert({ meeting: fx.meeting.id, token: added.entry!.token, actor: person });
        expect(fx.store.read(fx.meeting.id)?.items.map((item) => item.id)).toEqual(["i1"]);
    });

    test("a set is one entry with the fields before and after, and its Undo puts them back until changed again", async () => {
        const fx = await fixture([]);
        const set = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "set", project: "Harbor", labels: ["Ops"] },
            actor: { kind: "window" },
        });

        expect(set.entry?.fields).toEqual([
            { field: "project", after: "Harbor" },
            { field: "labels", before: [], after: ["Ops"] },
        ]);
        expect(set.entry?.changes).toEqual([]);
        await fx.journal.revert({ meeting: fx.meeting.id, token: set.entry!.token, actor: { kind: "window" } });
        expect(fx.store.read(fx.meeting.id)).toMatchObject({ labels: [] });
        expect(fx.store.read(fx.meeting.id)?.project).toBeUndefined();

        const again = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "set", project: "Harbor" },
            actor: { kind: "window" },
        });
        await fx.journal.apply({ meeting: fx.meeting.id, action: { kind: "set", project: "Atlas" }, actor: person });
        await expect(
            fx.journal.revert({ meeting: fx.meeting.id, token: again.entry!.token, actor: { kind: "window" } })
        ).rejects.toThrow(`the project of ${fx.meeting.id} changed again after the decision this Undo names`);
        const same = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "set", project: "Atlas" },
            actor: person,
        });
        expect(same).toEqual({ skipped: [] });
    });

    test("with ownRound, an answer made while no listen round runs writes its own round around its line", async () => {
        stores += 1;
        const fx = await fixture(lookAlikes());
        const own = new DecisionJournal({
            store: fx.store,
            ledger: () => undefined,
            now: () => new Date(now),
            ownRound: true,
        });
        await own.apply({
            meeting: fx.meeting.id,
            action: { kind: "skip", question: "i4" },
            actor: { kind: "window" },
        });

        expect(fx.events().map((event) => event.event)).toEqual(["round-start", "skipped", "round-end"]);
        expect(fx.events()[2]).toMatchObject({ reason: "done", asked: 1, open: 1 });
    });

    test("a plan's reach names the look-alikes an answer settles and the dictionary a spelling teaches", async () => {
        const fx = await fixture(lookAlikes());
        const planned = await fx.journal.plan({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO" },
            actor: person,
        });
        const seen = (meeting: string, extra: Partial<Correction> = {}): Correction => ({
            at: now,
            meeting,
            kind: "term",
            scope: "everywhere",
            heard: "Ada",
            fixed: "ADO",
            item: "i9",
            ...extra,
        });
        const reach = decisionReach({
            entry: planned.entry!,
            named: ["i3"],
            transcript: [
                { speaker: "S1", text: "ada said so", startSec: 50 },
                { speaker: "S1", text: "nothing here", startSec: 60 },
            ],
            ledger: [
                seen("2026-11-01_harbor"),
                seen("2026-11-02_retro"),
                seen("2026-11-02_retro", { retracted: true }),
            ],
            repeats: 2,
        });

        // i1 is the question's own target inside the span it asks about: the same question, not a look-alike. i2
        // goes with the look-alike question i4 that decides it.
        expect(reach.items).toEqual([
            { id: "i4", match: "same", role: "look-alike", after: "ADO" },
            { id: "i1", match: "same", role: "same", before: "ADA", after: "ADO" },
        ]);
        expect(reach.lines).toBe(1);
        expect(reach.dictionary).toEqual([
            { heard: "Ada", fixed: "ADO", seenBefore: 1, teaches: true },
            { heard: "Ada", fixed: "ADO", seenBefore: 1, teaches: true },
        ]);
        expect(fx.events()).toEqual([]);
    });
});

describe("speaker assignments (assign)", () => {
    /** Three voices: S1 twice, S2 once, S3 in the second section. */
    const transcript: TranscriptEntry[] = [
        { startSec: 10, speaker: "S1", text: "We start with the harbor." },
        { startSec: 20, speaker: "S2", text: "The crane is late." },
        { startSec: 30, speaker: "S1", text: "Then we wait." },
        { startSec: 70, speaker: "S1", text: "Back again." },
        { startSec: 80, speaker: "S3", text: "I joined late." },
    ];

    async function assignFixture() {
        const fx = await fixture([], { S2: "Alex Example" });
        const journal = new DecisionJournal({
            store: fx.store,
            ledger: () => undefined,
            split: { transcript: async () => transcript },
            now: () => new Date(now),
        });
        const record = () => fx.store.read(fx.meeting.id)!;
        return { ...fx, journal, record };
    }

    test("a stretch of one label is one assignment, the transcript shows the person, and the token removes it", async () => {
        const fx = await assignFixture();
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "assign", person: "Dana Example", stretches: [{ label: "S1", fromSec: 5, toSec: 35 }] },
            actor: person,
        });

        expect(fx.record().speakers.assignments).toEqual([
            { id: "a1", label: "S1", fromSec: 5, toSec: 35, person: "Dana Example", at: now },
        ]);
        expect(entry?.assignments).toEqual([{ id: "a1", after: fx.record().speakers.assignments![0]! }]);
        const corrected = correctTranscript({
            record: fx.record(),
            transcript,
            config: meetingsConfigSchema.parse({}),
            format: "txt",
        });
        expect(corrected.entries.map((line) => line.speaker)).toEqual([
            "Dana Example",
            "Alex Example",
            "Dana Example",
            "S1",
            "S3",
        ]);
        expect(fx.record().history.at(-1)).toMatchObject({
            command: "speakers assign",
            change: "S1 00:05–00:35 → Dana Example",
        });

        await fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: person });

        expect(fx.record().speakers).not.toHaveProperty("assignments");
    });

    test("a stretch of every voice and a line by its start find their labels; a line that is not there is skipped", async () => {
        const fx = await assignFixture();
        const { entry, skipped } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: {
                kind: "assign",
                person: "Kim Example",
                email: "kim@example.com",
                stretches: [{ fromSec: 15, toSec: 32 }],
                lines: [{ atSec: 80, line: 4 }, { atSec: 99 }],
            },
            actor: person,
        });

        expect(fx.record().speakers.assignments?.map((one) => [one.id, one.label, one.fromSec, one.toSec])).toEqual([
            ["a1", "S2", 15, 32],
            ["a2", "S1", 15, 32],
            ["a3", "S3", 80, 80],
        ]);
        expect(fx.record().speakers.assignments?.[0]?.email).toBe("kim@example.com");
        expect(skipped).toEqual([{ id: "line 01:39", reason: "no line starts at 01:39", needs: "nothing" }]);
        expect(entry?.skipped).toEqual(skipped);
    });

    test("the same stretch given to someone else replaces it, and an Undo of the first is refused", async () => {
        const fx = await assignFixture();
        const stretch = { label: "S1", fromSec: 5, toSec: 35 };
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "assign", person: "Dana Example", stretches: [stretch] },
            actor: person,
        });
        const again = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "assign", person: "Dana Example", stretches: [stretch] },
            actor: person,
        });
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "assign", person: "Lee Example", stretches: [stretch] },
            actor: person,
        });

        expect(again.entry).toBeUndefined();
        expect(fx.record().speakers.assignments?.map((one) => [one.id, one.person])).toEqual([["a1", "Lee Example"]]);
        await expect(
            fx.journal.revert({ meeting: fx.meeting.id, token: first.entry!.token, actor: person })
        ).rejects.toMatchObject({ code: "item-changed" });
    });

    test("a person who gives again what an agent gave makes the assignment their own; a second time changes nothing", async () => {
        const fx = await assignFixture();
        // The adoption is a later act, so this journal's clock moves with every decision.
        let tick = 0;
        const journal = new DecisionJournal({
            store: fx.store,
            ledger: () => undefined,
            split: { transcript: async () => transcript },
            now: () => new Date(Date.parse(now) + 1000 * tick++),
        });
        const action = {
            kind: "assign" as const,
            person: "Dana Example",
            stretches: [{ label: "S1", fromSec: 5, toSec: 35 }],
        };
        const relayer = { kind: "agent", harness: "fixture", session: null } as const;
        await journal.apply({ meeting: fx.meeting.id, action, actor: relayer });
        const repeated = await journal.apply({ meeting: fx.meeting.id, action, actor: relayer });
        const adopted = await journal.apply({ meeting: fx.meeting.id, action, actor: person });
        const again = await journal.apply({ meeting: fx.meeting.id, action, actor: person });

        expect(repeated.entry).toBeUndefined();
        expect(adopted.entry).toMatchObject({ actor: person, assignments: [{ id: "a1" }] });
        expect(again.entry).toBeUndefined();
        expect(fx.record().speakers.assignments?.map((one) => [one.id, one.person])).toEqual([["a1", "Dana Example"]]);
    });

    // record.ts: "A later assignment over the same lines wins". A stretch given again keeps its id, so the order of
    // the acts, not the order of the list, must decide a line two assignments cover.
    test("the latest act wins on a line two assignments cover, also when it gives an earlier stretch again", async () => {
        const fx = await assignFixture();
        let tick = 0;
        const journal = new DecisionJournal({
            store: fx.store,
            ledger: () => undefined,
            split: { transcript: async () => transcript },
            now: () => new Date(Date.parse(now) + 1000 * tick++),
        });
        const give = (who: string, fromSec: number, toSec: number) =>
            journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "assign", person: who, stretches: [{ label: "S1", fromSec, toSec }] },
                actor: person,
            });
        await give("Dana Example", 5, 35);
        const lee = await give("Lee Example", 25, 35);
        const kim = await give("Kim Example", 5, 35);
        const speakers = () =>
            correctTranscript({
                record: fx.record(),
                transcript,
                config: meetingsConfigSchema.parse({}),
                format: "txt",
            }).entries.map((line) => line.speaker);

        expect(speakers()).toEqual(["Kim Example", "Alex Example", "Kim Example", "S1", "S3"]);
        await journal.revert({ meeting: fx.meeting.id, token: kim.entry!.token, actor: person });
        expect(speakers()).toEqual(["Dana Example", "Alex Example", "Lee Example", "S1", "S3"]);
        await journal.revert({ meeting: fx.meeting.id, token: lee.entry!.token, actor: person });
        expect(speakers()).toEqual(["Dana Example", "Alex Example", "Dana Example", "S1", "S3"]);
    });

    test("giving a stretch again to the same person takes back a later assignment inside it", async () => {
        const fx = await assignFixture();
        let tick = 0;
        const journal = new DecisionJournal({
            store: fx.store,
            ledger: () => undefined,
            split: { transcript: async () => transcript },
            now: () => new Date(Date.parse(now) + 1000 * tick++),
        });
        const give = (who: string, fromSec: number, toSec: number) =>
            journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "assign", person: who, stretches: [{ label: "S1", fromSec, toSec }] },
                actor: person,
            });
        await give("Dana Example", 5, 35);
        await give("Lee Example", 25, 35);
        const again = await give("Dana Example", 5, 35);
        const speakers = () =>
            correctTranscript({
                record: fx.record(),
                transcript,
                config: meetingsConfigSchema.parse({}),
                format: "txt",
            }).entries.map((line) => line.speaker);

        expect(again.entry).toBeDefined();
        expect(speakers()).toEqual(["Dana Example", "Alex Example", "Dana Example", "S1", "S3"]);
        expect(fx.record().speakers.assignments?.map((one) => [one.id, one.person])).toEqual([
            ["a1", "Dana Example"],
            ["a2", "Lee Example"],
        ]);
    });

    test("a rename to a name another label holds says both labels become one person (G-PPL-4)", async () => {
        const fx = await assignFixture();
        const planned = await fx.journal.plan({
            meeting: fx.meeting.id,
            action: { kind: "rename", label: "S3", name: "Alex Example" },
            actor: person,
        });

        expect(planned.warnings).toEqual(["S2 is named Alex Example already: S3 and S2 become one person"]);
    });

    test("the reach is the same label in the hint range around it and in the sections with the same people", () => {
        const record = meetingRecordSchema.parse({
            id: "m1",
            title: "Harbor sync",
            start: now,
            createdAt: now,
            createdBy: "new",
            sections: [
                { fromSec: 0, toSec: 40, present: ["Dana Example", "Alex Example"] },
                { fromSec: 40, toSec: 60, present: ["Dana Example"] },
                { fromSec: 60, toSec: 90, present: ["Alex Example", "Dana Example"] },
            ],
        });
        const assigned = [{ id: "a1", label: "S1", fromSec: 9, toSec: 11, person: "Dana Example", at: now }];
        const hints: SpeakerHint[] = [
            { kind: "absent-speaker", label: "S1", strength: "normal", ranges: [{ fromSec: 0, toSec: 35, lines: 2 }] },
        ];

        expect(assignmentReach({ record, transcript, hints, assigned })).toEqual([
            { label: "S1", fromSec: 0, toSec: 35, lines: 1, why: "hint-range" },
            { label: "S1", fromSec: 60, toSec: 90, lines: 1, why: "present-set" },
        ]);
    });

    /** S1's line at 30 s answered by a person as Lee Example; `by` is who confirmed it. */
    const answeredRange = (by: string) => ({
        id: "i1",
        kind: "speaker-range",
        status: "confirmed",
        label: "S1",
        fromSec: 30,
        toSec: 30,
        speaker: "Lee Example",
        rules: [],
        suggestedAt: now,
        decidedAt: now,
        decision: { token: "t-answer", previous: { status: "suggested" }, actor: { kind: by } },
    });

    async function answeredFixture(by: string) {
        const fx = await fixture([answeredRange(by)]);
        const journal = new DecisionJournal({
            store: fx.store,
            ledger: () => undefined,
            split: { transcript: async () => transcript },
            now: () => new Date(now),
        });
        return { ...fx, journal, record: () => fx.store.read(fx.meeting.id)! };
    }

    test("a 15 s stretch stores one range per label inside it, and the journal names no range outside it", async () => {
        const fx = await answeredFixture("listen");
        const { entry, warnings } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "assign", person: "Dana Example", stretches: [{ fromSec: 8, toSec: 23 }] },
            actor: person,
        });

        expect(fx.record().speakers.assignments?.map((one) => [one.label, one.fromSec, one.toSec])).toEqual([
            ["S1", 8, 23],
            ["S2", 8, 23],
        ]);
        expect(entry?.assignments?.map((change) => [change.after?.fromSec, change.after?.toSec])).toEqual([
            [8, 23],
            [8, 23],
        ]);
        // The answered line at 30 s is outside the stretch: nothing to say.
        expect(warnings).toBeUndefined();
    });

    test("an assignment over a line a person answered says the conflict, in the plan and when it saves", async () => {
        const fx = await answeredFixture("listen");
        const action = {
            kind: "assign",
            person: "Dana Example",
            stretches: [{ label: "S1", fromSec: 5, toSec: 35 }],
        } satisfies DecisionAction;
        const said = ["S1 00:30 is Lee Example by a person's answer (i1): this gives it to Dana Example instead"];
        const planned = await fx.journal.plan({ meeting: fx.meeting.id, action, actor: person });

        expect(planned.warnings).toEqual(said);
        expect(fx.record().speakers.assignments ?? []).toEqual([]);
        expect((await fx.journal.apply({ meeting: fx.meeting.id, action, actor: person })).warnings).toEqual(said);
    });

    /** The lines as every transcript shows them, with the suggestions that a reader applies. */
    const shown = (record: MeetingRecord, lines = transcript) =>
        correctTranscript({
            record,
            transcript: lines,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            withSuggested: true,
        }).entries.map((line) => line.speaker);
    const SEVERAL = expect.stringMatching(/^\[.+: several voices\]$/);
    const range = (id: string, fromSec: number, more: Record<string, unknown> = {}) =>
        speakerRange(id, fromSec, { label: "S1", speaker: "Lee Example", toSec: fromSec, ...more });

    /** S1 speaks at 10, 30 and 70 s. One answer named all three. Each decision is a later act. */
    async function answeredLines(items = [range("i1", 10, { toSec: 70 })]) {
        const fx = await fixture(items);
        let tick = 0;
        const journal = new DecisionJournal({
            store: fx.store,
            ledger: () => undefined,
            split: { transcript: async () => transcript },
            now: () => new Date(Date.parse(now) + 1000 * tick++),
        });
        const record = () => fx.store.read(fx.meeting.id)!;
        const decide = (action: DecisionAction, actor: DecisionActor = person) =>
            journal.apply({ meeting: fx.meeting.id, action, actor });
        await decide({ kind: "confirm", items: ["i1"] });
        const undo = (token: string) => journal.revert({ meeting: fx.meeting.id, token, actor: person });
        return { ...fx, journal, record, decide, undo };
    }

    test("several voices on an answered line: that line alone loses the name, and the Undo gives it back", async () => {
        const fx = await answeredLines();
        expect(shown(fx.record())).toEqual(["Lee Example", "S2", "Lee Example", "Lee Example", "S3"]);

        const said = await fx.decide({ kind: "assign", several: true, lines: [{ atSec: 30, line: 2 }] });

        expect(fx.record().speakers.assignments).toMatchObject([
            { id: "a1", label: "S1", fromSec: 30, toSec: 30, several: true, transcriptLine: 2 },
        ]);
        expect(shown(fx.record())).toEqual(["Lee Example", "S2", SEVERAL, "Lee Example", "S3"]);
        expect(said.entry).toMatchObject({ actor: person, action: { several: true } });
        expect(said.warnings).toEqual([
            "S1 00:10–01:10 is Lee Example by a person's answer (i1): this says that several voices speak there",
        ]);
        const facts = lineSpeakerFacts(fx.record(), { fromSec: 0, toSec: 100 });
        expect(facts({ index: 2, label: "S1", startSec: 30 }).assigned).toMatchObject({ several: true });

        // Said again, it changes nothing.
        expect(
            (await fx.decide({ kind: "assign", several: true, lines: [{ atSec: 30, line: 2 }] })).entry
        ).toBeUndefined();
        await fx.undo(said.entry!.token);
        expect(shown(fx.record())[2]).toBe("Lee Example");
    });

    test("several voices stand against a confirm by an agent and a confirm of many lines, and not against a person's answer about the line", async () => {
        const fx = await answeredLines([
            range("i1", 10),
            range("i2", 30, { rules: ["voice-embedding"], confidence: 0.9 }),
            range("i3", 70),
        ]);
        await fx.decide({ kind: "assign", several: true, stretches: [{ label: "S1", fromSec: 25, toSec: 35 }] });
        expect(shown(fx.record())[2]).toEqual(SEVERAL);

        const agent = { kind: "agent", harness: "fixture", session: null } as const;
        const confirmed = await fx.decide({ kind: "confirm", items: ["i2"] }, agent);
        expect(shown(fx.record())[2]).toEqual(SEVERAL);
        await fx.undo(confirmed.entry!.token);
        const many = await fx.decide({ kind: "confirm", items: ["i2", "i3"] });
        expect(shown(fx.record()).slice(2, 4)).toEqual([SEVERAL, "Lee Example"]);
        await fx.undo(many.entry!.token);

        const own = await fx.decide({ kind: "confirm", items: ["i2"] });
        expect(fx.record().speakers).not.toHaveProperty("assignments");
        expect(shown(fx.record())[2]).toBe("Lee Example");
        await fx.undo(own.entry!.token);
        expect(shown(fx.record())[2]).toEqual(SEVERAL);
        await fx.decide({ kind: "assign", person: "Dana Example", lines: [{ atSec: 30, line: 2 }] });
        expect(shown(fx.record())[2]).toBe("Dana Example");
    });

    test("a person gets one of two lines that start together only when the caller says which one", async () => {
        const lines: TranscriptEntry[] = [
            { startSec: 10, speaker: "S1", text: "We start." },
            { startSec: 10.3, speaker: "S1", text: "With the harbor and all of its boats." },
            { startSec: 20, speaker: "S1", text: "And then?" },
            { startSec: 20, speaker: "S1", text: "Then we stop." },
            { startSec: 40, speaker: "S1", text: "Fine." },
        ];
        const fx = await fixture([]);
        const journal = new DecisionJournal({
            store: fx.store,
            ledger: () => undefined,
            split: { transcript: async () => lines },
            now: () => new Date(now),
        });
        const give = (action: object) =>
            journal.apply({
                meeting: fx.meeting.id,
                action: decisionActionSchema.parse({ kind: "assign", person: "Dana Example", ...action }),
                actor: person,
            });
        const names = () => shown(fx.store.read(fx.meeting.id)!, lines);
        const none = ["S1", "S1", "S1", "S1", "S1"];

        // The address of the line.
        const second = await give({ lines: [{ atSec: 10.3, line: 1 }] });
        expect(names()).toEqual(none.with(1, "Dana Example"));
        expect(second.entry?.assignments).toMatchObject([{ after: { fromSec: 10.3, transcriptLine: 1 } }]);
        await journal.revert({ meeting: fx.meeting.id, token: second.entry!.token, actor: person });

        // A stretch of one moment at the exact start of one of them, as the window sends it.
        const exact = await give({ stretches: [{ label: "S1", fromSec: 10, toSec: 10 }] });
        expect(names()).toEqual(none.with(0, "Dana Example"));
        await journal.revert({ meeting: fx.meeting.id, token: exact.entry!.token, actor: person });

        // A time alone fits both, so nothing is saved and both are named.
        const both =
            '2 lines start within half a second of 00:20, name one of them: 00:20#2 S1 "And then?", 00:20#3 S1 "Then we stop."';
        for (const action of [
            { lines: [{ atSec: 20 }] },
            { stretches: [{ label: "S1", fromSec: 20, toSec: 20 }] },
            { stretches: [{ fromSec: 20, toSec: 20 }] },
        ]) {
            const refused = await give(action);
            expect(refused.entry).toBeUndefined();
            expect(refused.skipped.map((skip) => skip.reason)).toEqual([both]);
        }

        // A line with no neighbour keeps no address, so an older build reads it.
        const alone = await give({ lines: [{ atSec: 40 }] });
        expect(alone.entry?.assignments?.[0]?.after).not.toHaveProperty("transcriptLine");
        expect(parseLineName("0:20#3")).toEqual({ atSec: 20, line: 3 });
        expect([parseLineName("1:02:03"), parseLineName("soon"), parseLineName("0:20#x")]).toEqual([
            { atSec: 3723 },
            undefined,
            undefined,
        ]);
    });

    test("of two lines of one label in one second, only the line that was heard says several voices", async () => {
        const lines: TranscriptEntry[] = [
            { startSec: 10, speaker: "S1", text: "We start." },
            { startSec: 10, speaker: "S1", text: "With the harbor." },
        ];
        const fx = await fixture([range("i1", 10, { status: "confirmed" })]);
        const journal = new DecisionJournal({ store: fx.store, split: { transcript: async () => lines } });
        await journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "assign", several: true, lines: [{ atSec: 10, line: 1 }] },
            actor: person,
        });
        expect(shown(fx.store.read(fx.meeting.id)!, lines)).toEqual(["Lee Example", SEVERAL]);
    });

    test("the parts of a split line take the statement back with the last answer, so one part never names the line", async () => {
        const part = (id: string, fromWord: number, answer?: string) =>
            question(id, {
                about: "speaker",
                heard: undefined,
                fromSec: 30,
                toSec: 31,
                choices: ["Lee Example", "Dana Example"],
                decides: [],
                evidence: { lineTurn: { transcriptLine: 2, fromWord, splitFrom: "i9" } },
                ...(answer ? { answer } : {}),
            });
        const fx = await answeredLines([range("i1", 10), part("i2", 0), part("i3", 1)]);
        await fx.decide({ kind: "assign", several: true, lines: [{ atSec: 30, line: 2 }] });
        await fx.decide({ kind: "answer", question: "i2", answer: "Lee Example" });
        expect(shown(fx.record())[2]).toEqual(SEVERAL);
        await fx.decide({ kind: "answer", question: "i3", answer: "Dana Example" });
        expect(fx.record().speakers).not.toHaveProperty("assignments");
        expect(shown(fx.record()).slice(2, 4)).toEqual(["Lee Example", "Dana Example"]);
    });

    test("an assign names one person or says several voices, never both and never neither", () => {
        const lines = [{ atSec: 30 }];
        const valid = (action: object) => decisionActionSchema.safeParse({ kind: "assign", lines, ...action }).success;
        expect(valid({ several: true })).toBe(true);
        expect(valid({ person: "Lee Example" })).toBe(true);
        expect(valid({})).toBe(false);
        expect(valid({ person: "Lee Example", several: true })).toBe(false);
        expect(valid({ several: true, samples: ["vs_1"] })).toBe(false);
    });

    test("no conflict for the answered person, for an agent's confirmation, or for another label", async () => {
        const fx = await answeredFixture("listen");
        const plan = (who: string, label: string) =>
            fx.journal.plan({
                meeting: fx.meeting.id,
                action: { kind: "assign", person: who, stretches: [{ label, fromSec: 5, toSec: 35 }] },
                actor: person,
            });

        expect((await plan("lee example", "S1")).warnings).toBeUndefined();
        expect((await plan("Dana Example", "S2")).warnings).toBeUndefined();

        const byAgent = await answeredFixture("agent");
        const planned = await byAgent.journal.plan({
            meeting: byAgent.meeting.id,
            action: { kind: "assign", person: "Dana Example", stretches: [{ label: "S1", fromSec: 5, toSec: 35 }] },
            actor: person,
        });
        expect(planned.warnings).toBeUndefined();
    });

    test("a reach stretch counts the lines a person already answered", () => {
        const record = meetingRecordSchema.parse({
            id: "m1",
            title: "Harbor sync",
            start: now,
            createdAt: now,
            createdBy: "new",
            items: [answeredRange("window")],
        });
        const assigned = [{ id: "a1", label: "S1", fromSec: 9, toSec: 11, person: "Dana Example", at: now }];
        const hints: SpeakerHint[] = [
            { kind: "absent-speaker", label: "S1", strength: "normal", ranges: [{ fromSec: 0, toSec: 35, lines: 2 }] },
        ];

        expect(assignmentReach({ record, transcript, hints, assigned })).toEqual([
            { label: "S1", fromSec: 0, toSec: 35, lines: 1, why: "hint-range", answered: 1 },
        ]);
    });
});

/**
 * A word question with a target inside its span (i1) and one outside it (i5), a look-alike over another span (i4,
 * deciding i2) and one over the same span (i6, deciding i7).
 */
const transaction = () => [
    term("i1", 50, { proposed: "ADA" }),
    term("i2", 70, { proposed: "ADA" }),
    term("i5", 120, { proposed: "ADA" }),
    term("i7", 51, { proposed: "ADA" }),
    question("i3", { decides: ["i1", "i5"] }),
    question("i4", { fromSec: 70, toSec: 74, decides: ["i2"] }),
    question("i6", { decides: ["i7"] }),
];

describe("a decision and what it carries are one transaction", () => {
    test("the reach never lists the asked span again, sorts targets from look-alikes, and quotes each item", async () => {
        const fx = await fixture(transaction());
        const record = fx.store.read(fx.meeting.id)!;
        const transcript: TranscriptEntry[] = [
            { speaker: "S1", text: "ada said so", startSec: 50 },
            { speaker: "S2", text: "ada again much later", startSec: 120 },
        ];
        const planned = await fx.journal.plan({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO" },
            actor: person,
        });
        const reach = decisionReach({
            entry: planned.entry!,
            named: ["i3"],
            record,
            rowOf: (item) => reviewRow(record, item, transcript),
            ledger: [],
            repeats: 2,
        });

        expect(reach.items.map((item) => [item.id, item.role])).toEqual([
            ["i6", "same"],
            ["i4", "look-alike"],
            ["i1", "same"],
            ["i5", "sets"],
        ]);
        const outside = reach.items.find((item) => item.id === "i5");
        expect(outside).toMatchObject({ before: "ADA", after: "ADO", row: { id: "i5", target: { id: "i5" } } });
        expect(outside?.row?.parts).toContainEqual({ kind: "said", text: "ada again much later" });
        expect(reach.items.find((item) => item.id === "i4")?.row?.label).toBe("Q2");
    });

    test("a struck target and a struck look-alike stay as they were and leave it: the Undo does not touch them", async () => {
        const fx = await fixture(transaction());
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO", except: ["i5", "i4"] },
            actor: person,
        });

        expect(entry).toMatchObject({ settled: ["i6"] });
        expect(entry?.decided).not.toContain("i5");
        expect(fx.item("i3")).toMatchObject({ status: "confirmed", decides: ["i1"] });
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "ADO" });
        expect(fx.item("i7")).toMatchObject({ status: "confirmed", proposed: "ADO" });
        expect(fx.item("i5")).toMatchObject({ status: "suggested", proposed: "ADA" });
        expect(fx.item("i4")).toMatchObject({ status: "suggested" });

        await fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: person });

        // One Undo takes back the answer and everything it carried, in one step.
        for (const id of ["i1", "i3", "i6", "i7"]) {
            expect(fx.item(id)).toMatchObject({ status: "suggested" });
            expect(fx.item(id)).not.toHaveProperty("decision");
        }

        expect(fx.item("i3")).toMatchObject({ decides: ["i1", "i5"] });
        expect(fx.item("i7")).toMatchObject({ proposed: "ADA" });
        expect(fx.item("i5")).not.toHaveProperty("decision");
    });

    test("a changed answer replaces the earlier one in one entry, keeps the struck items out, and its Undo brings the earlier answer back", async () => {
        const fx = await fixture(transaction());
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO", except: ["i5"] },
            actor: person,
        });
        const change = { kind: "answer", question: "i3", answer: "ADA", replaces: first.entry!.token } as const;
        const planned = await fx.journal.plan({ meeting: fx.meeting.id, action: change, actor: person });
        const reach = decisionReach({
            entry: planned.entry!,
            named: ["i3"],
            record: fx.store.read(fx.meeting.id)!,
            struck: ["i5"],
            ledger: [],
            repeats: 2,
        });

        // The carried items are asked again with the new answer; the one struck before is struck again.
        expect(reach.items.map((item) => [item.id, item.role, item.after, item.struck ?? false])).toEqual([
            ["i6", "same", "ADA", false],
            ["i4", "look-alike", "ADA", false],
            ["i1", "same", "ADA", false],
            ["i5", "sets", "ADA", true],
        ]);

        const second = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { ...change, except: ["i5"] },
            actor: person,
        });

        expect(fx.item("i3")).toMatchObject({ status: "confirmed", answer: "ADA", decides: ["i1"] });
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "ADA" });
        expect(fx.item("i2")).toMatchObject({ status: "confirmed", proposed: "ADA" });
        expect(fx.item("i5")).toMatchObject({ status: "suggested" });
        expect(fx.item("i5")).not.toHaveProperty("decision");
        expect(fx.journal.read(fx.meeting.id).find((one) => one.token === first.entry!.token)?.revertedBy).toBe(
            second.entry!.token
        );

        await fx.journal.revert({ meeting: fx.meeting.id, token: second.entry!.token, actor: person });

        expect(fx.item("i3")).toMatchObject({ status: "confirmed", answer: "ADO", decides: ["i1"] });
        expect(fx.item("i1")).toMatchObject({ status: "confirmed", proposed: "ADO" });
        // The look-alike the earlier answer settled is back on that answer too.
        expect(fx.item("i4")).toMatchObject({ status: "confirmed", answer: "ADO" });
        expect(fx.item("i2")).toMatchObject({ status: "confirmed", proposed: "ADO" });
        expect(fx.item("i5")).toMatchObject({ status: "suggested", proposed: "ADA" });
        const reopened = new DecisionJournal({ store: new MeetingStore(fx.store.storage), ledger: () => {} });
        const history = reopened.read(fx.meeting.id);
        expect(history.find((one) => one.token === first.entry!.token)?.revertedBy).toBeUndefined();
        expect(history.find((one) => one.token === second.entry!.token)?.revertedBy).toBeDefined();
        await reopened.revert({ meeting: fx.meeting.id, token: first.entry!.token, actor: person });
        expect(
            new MeetingStore(fx.store.storage).read(fx.meeting.id)?.items.every((one) => one.status === "suggested")
        ).toBe(true);
    });

    test("undoing an Undo makes the restored decision live in persisted history again", async () => {
        const fx = await fixture(lookAlikes());
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO" },
            actor: person,
        });
        const undo = await fx.journal.revert({ meeting: fx.meeting.id, token: first.entry!.token, actor: person });
        await fx.journal.revert({ meeting: fx.meeting.id, token: undo.entry!.token, actor: person });
        const store = new MeetingStore(fx.store.storage);
        const reopened = new DecisionJournal({ store, ledger: () => {} });
        expect(
            reopened.read(fx.meeting.id).find((entry) => entry.token === first.entry!.token)?.revertedBy
        ).toBeUndefined();
        expect(store.read(fx.meeting.id)?.items.find((item) => item.id === "i3")).toMatchObject({
            answer: "ADO",
            status: "confirmed",
            decision: { token: first.entry!.token },
        });
    });

    for (const { except, preserved } of [
        { except: "i1", preserved: ["i1"] },
        { except: "i4", preserved: ["i4", "i2"] },
    ]) {
        test(`changing an answer leaves the struck ${except} and its effects as they were`, async () => {
            const fx = await fixture(lookAlikes());
            const first = await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i3", answer: "ADO" },
                actor: person,
            });
            const before = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
            const second = await fx.journal.apply({
                meeting: fx.meeting.id,
                action: {
                    kind: "answer",
                    question: "i3",
                    answer: "ADA",
                    replaces: first.entry!.token,
                    except: [except],
                },
                actor: person,
            });
            const store = new MeetingStore(fx.store.storage);
            const after = store.read(fx.meeting.id)!;
            expect(after.items.find((item) => item.id === "i3")).toMatchObject({ answer: "ADA", status: "confirmed" });
            for (const id of preserved) {
                expect(after.items.find((item) => item.id === id)).toEqual(before.items.find((item) => item.id === id));
                expect(second.entry?.changes.some((change) => change.id === id)).toBe(false);
            }
            const reopened = new DecisionJournal({ store, ledger: () => {} });
            expect(
                reopened.read(fx.meeting.id).find((entry) => entry.token === first.entry!.token)?.revertedBy
            ).toBeUndefined();
            await reopened.revert({ meeting: fx.meeting.id, token: second.entry!.token, actor: person });
            expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items).toEqual(before.items);
        });
    }

    for (const changed of ["i1", "i2"]) {
        test(`changing an answer preserves ${changed} decided again and can itself be undone after reopening the store`, async () => {
            const fx = await fixture(lookAlikes());
            const first = await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i3", answer: "ADO" },
                actor: person,
            });
            await fx.journal.revert({
                meeting: fx.meeting.id,
                token: first.entry!.token,
                items: [changed],
                actor: person,
            });
            await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "respell", item: changed, text: "Ado" },
                actor: person,
            });
            const before = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
            const action = { kind: "answer", question: "i3", answer: "ADA", replaces: first.entry!.token } as const;
            const planned = await fx.journal.plan({ meeting: fx.meeting.id, action, actor: person });
            expect(planned.entry?.skipped).toContainEqual(expect.objectContaining({ id: changed }));
            expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)).toEqual(before);
            const second = await fx.journal.apply({ meeting: fx.meeting.id, action, actor: person });
            const store = new MeetingStore(fx.store.storage);
            const after = store.read(fx.meeting.id)!;
            expect(after.items.find((item) => item.id === changed)).toEqual(
                before.items.find((item) => item.id === changed)
            );
            expect(after.items.find((item) => item.id === "i3")).toMatchObject({ answer: "ADA", status: "confirmed" });
            await new DecisionJournal({ store, ledger: () => {} }).revert({
                meeting: fx.meeting.id,
                token: second.entry!.token,
                actor: person,
            });
            expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items).toEqual(before.items);
        });
    }

    for (const { selected, preserved } of [
        { selected: "i3", preserved: ["i4", "i2"] },
        { selected: "i4", preserved: ["i3", "i1"] },
    ]) {
        test(`changing only ${selected} keeps the other earlier answer and its target`, async () => {
            const fx = await fixture(lookAlikes());
            const first = await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i3", answer: "ADO" },
                actor: person,
            });
            const before = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
            const second = await fx.journal.apply({
                meeting: fx.meeting.id,
                action: {
                    kind: "answer",
                    question: selected,
                    answer: "ADA",
                    replaces: first.entry!.token,
                    lookAlikes: "leave",
                },
                actor: person,
            });
            const after = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
            expect(after.items.find((item) => item.id === selected)).toMatchObject({
                answer: "ADA",
                status: "confirmed",
            });
            for (const id of preserved) {
                expect(after.items.find((item) => item.id === id)).toEqual(before.items.find((item) => item.id === id));
                expect(second.entry?.changes.some((change) => change.id === id)).toBe(false);
                expect(second.entry?.corrections.some((line) => line.item === id)).toBe(false);
            }
            await new DecisionJournal({ store: new MeetingStore(fx.store.storage), ledger: () => {} }).revert({
                meeting: fx.meeting.id,
                token: second.entry!.token,
                actor: person,
            });
            expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items).toEqual(before.items);
        });
    }

    for (const initiallyStruck of [false, true]) {
        test(`another replacement preserves an independently decided target (initially struck: ${initiallyStruck})`, async () => {
            const fx = await fixture(lookAlikes());
            const first = await fx.journal.apply({
                meeting: fx.meeting.id,
                action: {
                    kind: "answer",
                    question: "i3",
                    answer: "ADO",
                    ...(initiallyStruck ? { except: ["i1"] } : {}),
                },
                actor: person,
            });
            if (!initiallyStruck) {
                await fx.journal.revert({
                    meeting: fx.meeting.id,
                    token: first.entry!.token,
                    items: ["i1"],
                    actor: person,
                });
            }
            await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "respell", item: "i1", text: "Ado" },
                actor: person,
            });
            const preceding = initiallyStruck
                ? first
                : await fx.journal.apply({
                      meeting: fx.meeting.id,
                      action: { kind: "answer", question: "i3", answer: "ADA", replaces: first.entry!.token },
                      actor: person,
                  });
            const store = new MeetingStore(fx.store.storage);
            const reopened = new DecisionJournal({ store, ledger: (lines) => fx.ledger.push(...lines) });
            const before = store.read(fx.meeting.id)!;
            const history = readFileSync(reopened.path(fx.meeting.id), "utf8");
            const contribution = fx.ledger.filter((line) => line.item === "i1");
            const action = { kind: "answer", question: "i3", answer: "ADP", replaces: preceding.entry!.token } as const;
            const plan = await reopened.plan({ meeting: fx.meeting.id, action, actor: person });
            expect(plan.entry?.skipped).toContainEqual(expect.objectContaining({ id: "i1" }));
            expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)).toEqual(before);
            expect(readFileSync(reopened.path(fx.meeting.id), "utf8")).toBe(history);
            const next = await reopened.apply({ meeting: fx.meeting.id, action, actor: person });
            expect(
                new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items.find((item) => item.id === "i3")
            ).toMatchObject({
                answer: "ADP",
                status: "confirmed",
            });
            expect(
                new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items.find((item) => item.id === "i1")
            ).toEqual(before.items.find((item) => item.id === "i1"));
            expect(next.entry?.changes.some((change) => change.id === "i1")).toBe(false);
            expect(next.entry?.corrections.some((line) => line.item === "i1")).toBe(false);
            expect(fx.ledger.filter((line) => line.item === "i1")).toEqual(contribution);
            await new DecisionJournal({ store: new MeetingStore(fx.store.storage), ledger: () => {} }).revert({
                meeting: fx.meeting.id,
                token: next.entry!.token,
                actor: person,
            });
            expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items).toEqual(before.items);
        });
    }

    test("a replacement can reattach an untouched suggested target", async () => {
        const fx = await fixture(lookAlikes());
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO", except: ["i1"] },
            actor: person,
        });
        await new DecisionJournal({ store: new MeetingStore(fx.store.storage), ledger: () => {} }).apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADA", replaces: first.entry!.token },
            actor: person,
        });
        expect(
            new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items.find((item) => item.id === "i1")
        ).toMatchObject({
            status: "confirmed",
            proposed: "ADA",
        });
    });

    test("a stale replacement refuses the primary question without undoing any of its current targets", async () => {
        const fx = await fixture(lookAlikes());
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO" },
            actor: person,
        });
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADA", replaces: first.entry!.token },
            actor: person,
        });
        const before = new MeetingStore(fx.store.storage).read(fx.meeting.id);
        const journal = readFileSync(fx.journal.path(fx.meeting.id), "utf8");
        for (const method of ["plan", "apply"] as const) {
            await expect(
                fx.journal[method]({
                    meeting: fx.meeting.id,
                    action: { kind: "answer", question: "i3", answer: "ADO", replaces: first.entry!.token },
                    actor: person,
                })
            ).rejects.toThrow("decided again");
            expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)).toEqual(before);
            expect(readFileSync(fx.journal.path(fx.meeting.id), "utf8")).toBe(journal);
        }
    });

    test("an answer and a changed answer leave another question of the same voice alone", async () => {
        const range = (id: string) => ({
            id,
            kind: "speaker-range",
            status: "suggested",
            fromSec: 50,
            toSec: 54,
            label: "voice",
            speaker: "Unclear",
            confidence: 0.7,
            rules: [],
            suggestedAt: now,
        });
        const speakerQuestion = (id: string, target: string) =>
            question(id, {
                about: "speaker",
                signature: "same-voice",
                evidence: { labels: ["voice"] },
                choices: ["Alice", "Bob", "Casey"],
                decides: [target],
            });
        const fx = await fixture([range("i1"), range("i2"), speakerQuestion("i3", "i1"), speakerQuestion("i4", "i2")]);
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "Alice" },
            actor: person,
        });
        expect(first.entry?.settled).toEqual([]);
        expect(fx.item("i4")).toMatchObject({ status: "suggested" });
        expect(fx.item("i2")).toMatchObject({ status: "suggested", speaker: "Unclear", confidence: 0.7 });
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "respell", item: "i2", text: "Bob" },
            actor: person,
        });
        const before = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        const second = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "Casey", replaces: first.entry!.token },
            actor: person,
        });
        const after = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(after.items.find((item) => item.id === "i2")).toEqual(before.items.find((item) => item.id === "i2"));
        expect(after.items.find((item) => item.id === "i1")).toMatchObject({ speaker: "Casey" });
        await new DecisionJournal({ store: new MeetingStore(fx.store.storage), ledger: () => {} }).revert({
            meeting: fx.meeting.id,
            token: second.entry!.token,
            actor: person,
        });
        expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items).toEqual(before.items);
    });

    test("a replacement token must name an answer that decided this question", async () => {
        const fx = await fixture([...lookAlikes(), question("i5", { heard: "Different", choices: ["One", "Two"] })], {
            voice: "Earlier label",
        });
        const rename = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "rename", label: "voice", name: "Current label" },
            actor: person,
        });
        const other = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i5", answer: "One" },
            actor: person,
        });
        const before = new MeetingStore(fx.store.storage).read(fx.meeting.id);
        const history = readFileSync(fx.journal.path(fx.meeting.id), "utf8");
        for (const token of [rename.entry!.token, other.entry!.token, "missing-token"]) {
            for (const method of ["plan", "apply"] as const) {
                await expect(
                    fx.journal[method]({
                        meeting: fx.meeting.id,
                        action: { kind: "answer", question: "i3", answer: "ADO", replaces: token },
                        actor: person,
                    })
                ).rejects.toThrow("earlier answer to this question");
                expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)).toEqual(before);
                expect(readFileSync(fx.journal.path(fx.meeting.id), "utf8")).toBe(history);
            }
        }
    });

    test("an answer may replace the answer that settled it as a look-alike", async () => {
        const fx = await fixture(lookAlikes());
        const first = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO" },
            actor: person,
        });
        const second = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "Q2", answer: "ADA", replaces: first.entry!.token },
            actor: person,
        });
        expect(second.entry?.question).toBe("i4");
        expect(
            new MeetingStore(fx.store.storage).read(fx.meeting.id)?.items.find((one) => one.id === "i4")
        ).toMatchObject({ answer: "ADA", status: "confirmed" });
    });
});

describe("workshop listen contracts", () => {
    test("unmatched prose persists as a comment and never becomes a speaker", async () => {
        const fx = await fixture([
            {
                id: "i1",
                kind: "speaker-range",
                status: "suggested",
                label: "Voice",
                fromSec: 10,
                toSec: 10,
                speaker: "Alice Example",
                rules: [],
                suggestedAt: now,
            },
            question("i2", {
                about: "speaker",
                heard: undefined,
                fromSec: 10,
                toSec: 10,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i1"],
            }),
        ]);
        await fx.journal.apply({
            meeting: fx.meeting.id,
            actor: person,
            action: { kind: "answer", question: "i2", answer: "I cannot hear the second sentence" },
        });
        const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(reopened.items.find((item) => item.id === "i2")).toMatchObject({
            status: "suggested",
            comment: "I cannot hear the second sentence",
        });
        expect(reopened.items.find((item) => item.id === "i1")).toMatchObject({
            status: "suggested",
            speaker: "Alice Example",
        });
    });

    test("an answer stores the matched person's own name and names no other question of the voice", async () => {
        const range = (id: string, fromSec: number) => speakerRange(id, fromSec, { confidence: 0.5 });
        const voiceQuestion = (id: string, fromSec: number, decides: string) =>
            question(id, {
                about: "speaker",
                heard: undefined,
                fromSec,
                toSec: fromSec,
                signature: "voice-1",
                evidence: { labels: ["Voice"] },
                choices: ["Alice Example", "Bob Example"],
                decides: [decides],
            });
        const items = () => [
            range("i1", 10),
            voiceQuestion("i2", 10, "i1"),
            range("i3", 40),
            voiceQuestion("i4", 40, "i3"),
        ];
        const fx = await fixture(items());
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            actor: person,
            action: { kind: "answer", question: "i2", answer: "example alice" },
        });
        expect(entry?.settled).toEqual([]);
        expect(fx.item("i1")).toMatchObject({ speaker: "Alice Example", status: "confirmed" });
        expect(fx.item("i3")).toMatchObject({ status: "suggested", confidence: 0.5 });
        expect(fx.item("i3")).not.toHaveProperty("speaker");

        const pair = await fixture(items());
        const ordered = await pair.journal.apply({
            meeting: pair.meeting.id,
            actor: person,
            action: { kind: "answer", question: "i2", answer: "Alice Example, then Bob Example" },
        });
        expect(ordered.entry?.settled).toEqual([]);
        expect(pair.item("i4")).toMatchObject({ status: "suggested" });
    });

    test("ordered people persist word segments and render separate turns", async () => {
        const fx = await fixture([
            {
                id: "i1",
                kind: "speaker-range",
                status: "suggested",
                label: "Voice",
                fromSec: 10,
                toSec: 10,
                rules: [],
                suggestedAt: now,
            },
            question("i2", {
                about: "speaker",
                heard: undefined,
                fromSec: 10,
                toSec: 10,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i1"],
            }),
        ]);
        const transcript = [{ startSec: 10, speaker: "Voice", text: "First sentence. Second sentence." }];
        const journal = new DecisionJournal({
            store: fx.store,
            split: { transcript: async () => transcript },
            ledger: () => {},
            now: () => new Date(now),
        });
        await journal.apply({
            meeting: fx.meeting.id,
            actor: person,
            action: { kind: "answer", question: "i2", answer: "Alice Example, then Bob Example" },
        });
        const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(reopened.items.find((item) => item.id === "i1")).toMatchObject({
            segments: [
                { fromWord: 0, speaker: "Alice Example" },
                { fromWord: 2, speaker: "Bob Example" },
            ],
        });
        expect(
            correctTranscript({
                record: reopened,
                transcript,
                config: meetingsConfigSchema.parse({}),
                format: "txt",
            }).entries.map((entry) => [entry.speaker, entry.text])
        ).toEqual([
            ["Alice Example", "First sentence."],
            ["Bob Example", "Second sentence."],
        ]);
    });

    test("name matching ignores accents and order, but never turns a comment into an invented identity", () => {
        expect(personKey("Éxample Alice")).toBe(personKey("Alice Example"));
        expect(parsePersonAnswer({ text: "example alice", people: ["Alice Example"] })).toEqual({
            kind: "people",
            people: ["Alice Example"],
        });
        expect(parsePersonAnswer({ text: "this sounded unclear", people: ["Alice Example"] }).kind).toBe("comment");
        expect(
            parsePersonAnswer({
                text: "me, then someone I cannot identify",
                people: ["Alice Example"],
                self: "Alice Example",
            }).kind
        ).toBe("comment");
        expect(
            parsePersonAnswer({
                text: "Alice Example, then Bob Example",
                people: ["Alice Example", "Alice Example (Engineering)", "Bob Example"],
            })
        ).toEqual({ kind: "people", people: ["Alice Example", "Bob Example"] });
    });

    test("roster first seen and identified departure survive persisted roundtrip", async () => {
        const fx = await fixture([]);
        await fx.store.update(fx.meeting.id, { command: "test", change: "roster" }, (record) => {
            record.participants = [
                { name: "Alice Example", self: true, firstSeenSec: 0, from: ["platform-roster"] },
                { name: "Bob Example", firstSeenSec: 600, from: ["platform-roster"] },
            ];
            const derived = personStays({
                record,
                durationSec: 3000,
                departures: [{ name: "Bob Example", atSec: 2400, reason: "sole-remote" }],
            });
            record.participants = record.participants.map((person) => ({
                ...person,
                stays: derived.find((one) => one.name === person.name)!.stays,
            }));
        });
        const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(reopened.participants[1]).toMatchObject({
            firstSeenSec: 600,
            stays: [{ fromSec: 600, toSec: 2400, source: "platform-roster", leaveSource: "goodbye", confidence: 0.8 }],
        });
    });

    test("later attendance replaces roster stays after reopen and preserves manual windows", async () => {
        const fx = await fixture([]);
        await fx.store.update(fx.meeting.id, { command: "test", change: "late attendance" }, (record) => {
            record.participants = [
                {
                    name: "Bob Example",
                    firstSeenSec: 600,
                    from: ["platform-roster"],
                    stays: [{ fromSec: 600, source: "platform-roster", confidence: 1 }],
                },
            ];
            record.attendance = {
                from: "teams",
                people: [{ name: "Bob Example", fromSec: 550, toSec: 2405, joinedAtExact: true, leftAtExact: true }],
            };
        });
        let reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        const derived = personStays({ record: reopened, durationSec: 3000 });
        expect(derived[0]!.stays).toEqual([
            { fromSec: 550, toSec: 2405, source: "attendance", leaveSource: "attendance", confidence: 1 },
        ]);
        await fx.store.update(fx.meeting.id, { command: "test", change: "persist stays" }, (record) => {
            record.participants[0]!.stays = derived[0]!.stays;
        });
        reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(reopened.participants[0]!.firstSeenSec).toBe(600);
        expect(reopened.participants[0]!.stays).toEqual(derived[0]!.stays);
        await fx.store.update(fx.meeting.id, { command: "test", change: "refresh attendance" }, (record) => {
            record.attendance!.people[0]!.toSec = 2500;
        });
        reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(personStays({ record: reopened, durationSec: 3000 })[0]!.stays[0]!.toSec).toBe(2500);
        await fx.store.update(fx.meeting.id, { command: "test", change: "manual window" }, (record) => {
            record.participants[0]!.stays = [{ fromSec: 700, toSec: 2000, source: "hand", confidence: 1 }];
        });
        reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(personStays({ record: reopened, durationSec: 3000 })[0]!.stays).toEqual([
            { fromSec: 700, toSec: 2000, source: "hand", leaveSource: "hand", confidence: 1 },
        ]);
    });

    test("quality rounds skip hand-assigned voices and a word question leaves a speaker stretch reviewable", () => {
        const record = meetingRecord("quality-lines", {
            speakers: {
                labels: {},
                assignments: [{ id: "a1", label: "Voice", fromSec: 0, toSec: 0, person: "Lake Example", at: now }],
            },
            items: [
                {
                    id: "i1",
                    kind: "speaker-range",
                    label: "Voice",
                    fromSec: 0,
                    toSec: 20,
                    speaker: "Sky Example",
                    status: "suggested",
                    confidence: 0.61,
                    rules: [],
                    suggestedAt: now,
                },
                question("i2", { about: "term", group: "words", fromSec: 20, toSec: 20 }),
            ],
        });
        const entries = [0, 20].map((startSec) => ({ startSec, speaker: "Voice", text: "words ".repeat(50) }));
        const ids = addQualityQuestions({ record, entries, spotCheck: 20, longStretchWords: 50 });
        expect(
            record.items.flatMap((item) =>
                item.kind === "question" && ids.includes(item.id) ? [[item.group, item.fromSec]] : []
            )
        ).toEqual([
            ["spot-check", 20],
            ["long-stretch", 20],
        ]);
    });

    test("spot checks keep two sampled transcript lines with the same start distinct on retry", () => {
        const entries = ["First", "Second"].map((speaker) => ({ startSec: 12, speaker, text: "One line." }));
        const record = meetingRecord("overlap", {
            items: entries.map((entry, index) => ({
                id: `i${index + 1}`,
                kind: "speaker-range",
                label: entry.speaker,
                fromSec: 12,
                toSec: 12,
                speaker: index ? "Sky Example" : "Lake Example",
                confidence: 0.6,
                status: "suggested",
                rules: [],
                suggestedAt: now,
            })),
        });
        const prepare = () => new Set(addQualityQuestions({ record, entries, spotCheck: 2 }));
        const first = prepare();
        expect(first.size).toBe(2);
        expect(prepare()).toEqual(first);
    });

    test("quality probe conserves lines, sample has no replacement, alternating features split four parts", () => {
        const record = meetingRecord("quality", {
            items: [0.55, 0.75, 0.95].map((confidence, index) => ({
                id: `i${index + 1}`,
                kind: "speaker-range",
                label: "Voice",
                fromSec: index * 10,
                toSec: index * 10,
                confidence,
                speaker: "Alice Example",
                rules: [],
                status: "suggested",
                suggestedAt: now,
            })),
        });
        const entries = [0, 10, 20].map((startSec) => ({ startSec, speaker: "Voice", text: "one two three" }));
        const lines = qualityLines(record, entries);
        expect(thresholdProbe(lines, [50, 70, 90]).map((row) => [row.applied, row.open])).toEqual([
            [3, 0],
            [2, 1],
            [1, 2],
        ]);
        expect(sampleLines(lines, 20, () => 0.5)).toHaveLength(1);
        expect(addQualityQuestions({ record, entries, spotCheck: 20 })).toHaveLength(1);
        const prepared = record.items.find((item) => item.kind === "question" && item.group === "spot-check");
        expect(prepared).toMatchObject({ priority: 1, confidence: 0.55 });
        if (prepared?.kind !== "question") {
            throw new Error("The quality question was not prepared");
        }
        delete prepared.priority;
        delete prepared.confidence;
        expect(addQualityQuestions({ record, entries, spotCheck: 20 })).toEqual([prepared.id]);
        expect(prepared).toMatchObject({ priority: 1, confidence: 0.55 });
        prepared.priority = 2.5;
        prepared.confidence = 0.6;
        expect(addQualityQuestions({ record, entries, spotCheck: 20 })).toEqual([prepared.id]);
        expect(prepared).toMatchObject({ priority: 2.5, confidence: 0.6 });
        const speakers = new LineSpeakers({
            record,
            meeting: {
                sourceMeetingId: "quality",
                title: "Quality",
                start: now,
                participants: [],
                speakers: [],
                folders: [],
                transcript: [],
            },
            lines: [],
        });
        spyOn(speakers, "choices").mockReturnValue(["Bob Example"]);
        expect(addQualityQuestions({ record, entries, spotCheck: 20, speakers })).toEqual([prepared.id]);
        expect(prepared.choices).not.toContain("Alice Example");
        // A later pass whose line evidence no longer rules the person out offers the name again.
        expect(addQualityQuestions({ record, entries, spotCheck: 20 })).toEqual([prepared.id]);
        expect(prepared.choices).toContain("Alice Example");
        const parts = splitVoiceStretch(
            Array.from({ length: 12 }, (_, index) => ({ pitchHz: Math.floor(index / 3) % 2 ? 210 : 120 }))
        );
        expect(parts.map((part) => part.length)).toEqual([3, 3, 3, 3]);
    });

    test("remote enrolment excludes mixed windows and held-out scoring uses canonical model gate", () => {
        const record = meetingRecord("voice", {});
        const channel = (fromSec: number, embedding: number[]) => ({
            quality: "ready" as const,
            track: "isolated-call" as const,
            source: { audioPath: "/fixture.wav", size: 42, mtimeMs: 1 },
            channel: 1 as const,
            model: "fixture-model",
            fromSec,
            toSec: fromSec + 3,
            embedding,
        });
        const embeddings = [
            { index: 0, channels: [channel(0, [1, 0])] },
            { index: 1, channels: [channel(10, [0, 1])] },
            { index: 2, channels: [channel(20, [0, 1])] },
        ];
        const samples = enrolRemoteVoices({
            record,
            embeddings,
            remote: [
                { name: "Alice Example", fromSec: 0, toSec: 5 },
                { name: "Bob Example", fromSec: 10, toSec: 30 },
            ],
        });
        expect(samples).toHaveLength(3);
        expect(scoreRemoteLines({ embeddings, samples }).find((line) => line.index === 2)?.match.person).toBe(
            "Bob Example"
        );
    });

    test("remote enrolment skips confirmed multi-voice windows and windows a second stay touches", () => {
        const channel = (fromSec: number) => ({
            quality: "ready" as const,
            track: "isolated-call" as const,
            source: { audioPath: "/fixture.wav", size: 42, mtimeMs: 1 },
            channel: 1 as const,
            model: "fixture-model",
            fromSec,
            toSec: fromSec + 10,
            embedding: [1, 0],
        });
        const embeddings = [
            { index: 0, channels: [channel(10)] },
            { index: 1, channels: [channel(40)] },
        ];
        const record = (items: unknown[]) => meetingRecord("voice", { items });
        const alice = { name: "Alice Example", fromSec: 0, toSec: 100 };
        const enrolled = (items: unknown[], remote: Array<{ name: string; fromSec: number; toSec: number }>) =>
            enrolRemoteVoices({ record: record(items), embeddings, remote }).map((sample) => sample.fromSec);

        expect(enrolled([], [alice])).toEqual([10, 40]);
        expect(enrolled([], [alice, { name: "Bob Example", fromSec: 15, toSec: 30 }])).toEqual([40]);
        expect(
            enrolled(
                [
                    {
                        id: "i1",
                        kind: "speaker-range",
                        label: "Voice",
                        fromSec: 40,
                        toSec: 40,
                        status: "confirmed",
                        speaker: "Alice Example + Bob Example",
                        voices: ["Alice Example", "Bob Example"],
                        rules: [],
                        suggestedAt: now,
                    },
                ],
                [alice]
            )
        ).toEqual([10]);
    });

    test("a remote seat is cut to its person's stays, so a departure and a rejoin stay apart", () => {
        const record = meetingRecord("voice", {
            seats: { remote: ["Alice Example", { name: "Bob Example", fromSec: 50 }] },
        });
        const presence = [
            { name: "Alice Example", fromSec: 0, toSec: 100 },
            { name: "Alice Example", fromSec: 200, toSec: 300 },
        ];

        expect(remoteStays({ record, presence, endSec: 400 })).toEqual([
            { name: "Alice Example", fromSec: 0, toSec: 100 },
            { name: "Alice Example", fromSec: 200, toSec: 300 },
            { name: "Bob Example", fromSec: 50, toSec: 400 },
        ]);
        expect(remoteStays({ record, presence: undefined, endSec: 400 })).toEqual([
            { name: "Alice Example", fromSec: 0, toSec: 400 },
            { name: "Bob Example", fromSec: 50, toSec: 400 },
        ]);
    });
});

test("an answer changes no other range, also when label, signature and choices are the same", async () => {
    const range = (id: string, fromSec: number, signature = "group-a") =>
        speakerRange(id, fromSec, {
            speaker: "Bob Example",
            confidence: 0.55,
            evidence: { signature, choices: ["Alice Example", "Bob Example"] },
        });
    const fx = await fixture([
        range("i1", 10),
        range("i2", 20),
        range("i3", 30, "other-group"),
        question("i4", {
            about: "speaker",
            heard: undefined,
            fromSec: 10,
            toSec: 10,
            signature: "group-a",
            evidence: { labels: ["Voice"] },
            choices: ["Alice Example", "Bob Example"],
            decides: ["i1"],
        }),
    ]);
    const before = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
    const result = await fx.journal.apply({
        meeting: fx.meeting.id,
        actor: person,
        action: { kind: "answer", question: "i4", answer: "Alice Example" },
    });
    const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
    expect(reopened.items.find((item) => item.id === "i1")).toMatchObject({ speaker: "Alice Example" });
    for (const id of ["i2", "i3"]) {
        expect(reopened.items.find((item) => item.id === id)).toEqual(before.items.find((item) => item.id === id));
    }
    await fx.journal.revert({ meeting: fx.meeting.id, actor: person, token: result.entry!.token });
    expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items).toEqual(before.items);
});

test.each(["goodbye", "silence"] as const)(
    "old-shape %s stays keep their read and re-derivation behavior",
    async (source) => {
        const stay = { fromSec: 10, toSec: 40, source, confidence: 0.5 };
        const fx = await fixture([], {}, { participants: [{ name: "Bob Example", from: [], stays: [stay] }] });
        const before = readFileSync(fx.store.path(fx.meeting.id), "utf8");
        const record = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        const saved = record.participants[0]!.stays![0]!;
        expect(saved.leaveSource).toBeUndefined();
        expect(stayLeaveSource(saved)).toBe(source);
        expect(personStays({ record, durationSec: 900 })[0]!.stays).toEqual([stay]);
        expect(rosterPresence(record, 900)).toEqual([{ name: "Bob Example", self: undefined, fromSec: 10, toSec: 40 }]);
        expect(personStays({ record, durationSec: 900, lines: [] })[0]!.stays).toEqual([
            { fromSec: 10, source: "platform-roster", confidence: 1 },
        ]);
        expect(readFileSync(fx.store.path(fx.meeting.id), "utf8")).toBe(before);
    }
);

test("leave source prefers the explicit field and only falls back for closed legacy inferred stays", () => {
    for (const source of [
        "attendance",
        "indicator",
        "platform-roster",
        "greeting",
        "goodbye",
        "silence",
        "phone",
        "hand",
    ] as const) {
        expect(stayLeaveSource({ fromSec: 0, toSec: 40, source: "goodbye", leaveSource: source })).toBe(source);
        expect(stayLeaveSource({ fromSec: 0, source })).toBeUndefined();
        expect(stayLeaveSource({ fromSec: 0, toSec: 0, source })).toBe(
            source === "goodbye" || source === "silence" ? source : undefined
        );
    }
});

test.each(["goodbye", "silence"] as const)(
    "a %s leave preserves its join source through persistence and a second pass",
    async (leaveSource) => {
        const source = leaveSource === "goodbye" ? "greeting" : "indicator";
        const fx = await fixture(
            [],
            {},
            {
                participants: [{ name: "Bob Example", from: [], stays: [{ fromSec: 0, source, confidence: 1 }] }],
            }
        );
        const lines = lineEvidence([{ speaker: "Voice", startSec: 10, text: "Hello" }], {
            segments: [],
            speaking: [{ tSec: 10, speaking: ["Bob Example"], validUntilSec: 20 }],
        });
        const options = {
            durationSec: 900,
            lines,
            ...(leaveSource === "goodbye"
                ? { departures: [{ name: "Bob Example", atSec: 40, reason: "indicator" as const }] }
                : { silenceMinutes: 10, callSilent: [{ fromSec: 15, toSec: 900 }] }),
        };
        const first = personStays({ record: fx.meeting, ...options })[0]!.stays;
        expect(first).toEqual([
            {
                fromSec: 0,
                toSec: leaveSource === "goodbye" ? 40 : 15,
                source,
                leaveSource,
                confidence: leaveSource === "goodbye" ? 0.8 : 0.5,
            },
        ]);
        await fx.store.update(fx.meeting.id, { command: "test", change: "derived stay" }, (record) => {
            record.participants[0]!.stays = first;
        });
        const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        expect(reopened.participants[0]!.stays).toEqual(first);
        const serviceRecord = meetingsMethod("meeting.show").result.parse(reopened);
        expect(serviceRecord.participants[0]!.stays).toEqual(first);
        const before = readFileSync(fx.store.path(fx.meeting.id), "utf8");
        expect(personStays({ record: reopened, ...options })[0]!.stays).toEqual(first);
        expect(readFileSync(fx.store.path(fx.meeting.id), "utf8")).toBe(before);
        expect(personStays({ record: reopened, durationSec: 900, lines: [] })[0]!.stays).toEqual([
            { fromSec: 0, source, confidence: 1 },
        ]);
    }
);

test("a resolved attendance leave records attendance separately from the join", () => {
    const record = meetingRecord("attendance-leave", {
        participants: [{ name: "Bob Example", stays: [{ fromSec: 0, source: "phone" }], from: [] }],
    });
    expect(
        personStays({
            record,
            durationSec: 900,
            departures: [{ name: "Bob Example", atSec: 40, reason: "attendance" }],
        })[0]!.stays
    ).toEqual([{ fromSec: 0, toSec: 40, source: "phone", leaveSource: "attendance", confidence: 1 }]);
});

test("a resolved departure is vetoed by later valid speech, and silence needs observed quiet call coverage", () => {
    const record = meetingRecord("stays", {
        participants: [{ name: "Bob Example", firstSeenSec: 0, from: ["platform-roster"] }],
    });
    const lines = lineEvidence(
        [
            { speaker: "Voice", startSec: 5, text: "Hello" },
            { speaker: "Voice", startSec: 90, text: "I am still here" },
        ],
        {
            segments: [],
            speaking: [
                { tSec: 5, speaking: ["Bob Example"], validUntilSec: 15 },
                { tSec: 90, speaking: ["Bob Example"], validUntilSec: 100 },
            ],
        }
    );
    expect(
        personStays({
            record,
            durationSec: 900,
            lines,
            departures: [{ name: "Bob Example", atSec: 40, reason: "indicator" }],
        })[0]!.stays[0]!.toSec
    ).toBeUndefined();
    expect(personStays({ record, durationSec: 900, lines, silenceMinutes: 10 })[0]!.stays[0]!.toSec).toBeUndefined();
    const quiet = personStays({
        record,
        durationSec: 900,
        lines,
        silenceMinutes: 10,
        callSilent: [{ fromSec: 94, toSec: 900 }],
    })[0]!.stays[0]!;
    expect(quiet).toMatchObject({ toSec: 95, source: "platform-roster", leaveSource: "silence", confidence: 0.5 });
    record.participants[0]!.stays = [{ fromSec: 0, toSec: 40, source: "hand", confidence: 1 }];
    expect(personPresent(record, "Bob Example", 39.9)).toBe(true);
    expect(personPresent(record, "Bob Example", 40)).toBe(false);
    // Imported attendance does not override a hand-corrected stay, as it does not in personStays.
    record.attendance = { from: "teams", people: [{ name: "Bob Example", fromSec: 0, toSec: 900 }] };
    expect(personPresent(record, "Bob Example", 100)).toBe(false);
    // A question about a whole voice offers a person who came after the first line of that voice, and nobody who was
    // away at each of its lines and at its clip.
    const later = meetingRecord("later", {
        participants: [
            { name: "Bob Example", from: ["user"], stays: [{ fromSec: 200, toSec: 400, source: "hand" }] },
            { name: "Carol Example", from: ["user"], stays: [{ fromSec: 500, source: "hand" }] },
        ],
        items: [speakerRange("i1", 10), speakerRange("i2", 300)],
    });
    const asked = (more: object = {}) => {
        const question = meetingItemSchema.parse({
            id: "i3",
            kind: "question",
            status: "suggested",
            about: "speaker",
            question: "Who is this voice?",
            choices: ["Bob Example", "Carol Example"],
            fromSec: 10,
            toSec: 310,
            decides: ["i1", "i2"],
            rules: [],
            suggestedAt: now,
            ...more,
        });
        if (question.kind !== "question") {
            throw new Error("The fixture is a question");
        }
        const row = reviewRow(later, question).choices.flatMap(({ value }) =>
            question.choices.includes(value) ? [value] : []
        );
        return { present: question.choices.filter(presentInQuestion(later, question)), row };
    };
    expect(asked()).toEqual({ present: ["Bob Example"], row: ["Bob Example"] });
    expect(asked({ decides: ["i1"] }).present).toEqual([]);
    expect(asked({ decides: ["i1"], clip: { fromSec: 600, toSec: 605 } }).present).toEqual(["Carol Example"]);
    expect(personStays({ record, durationSec: 900 })[0]!.stays).toEqual([
        { fromSec: 0, toSec: 40, source: "hand", leaveSource: "hand", confidence: 1 },
    ]);
});

test("a silent call ends at the last good indicator time inside a transcript line", async () => {
    const fx = await fixture(
        [],
        {},
        {
            participants: [
                { name: "River Example", firstSeenSec: 0, from: ["platform-roster"] },
                { name: "Sky Example", from: [], stays: [{ fromSec: 0, toSec: 180, source: "hand" }] },
            ],
        }
    );
    const speaking = [
        { tSec: 27, speaking: ["River Example"] },
        { tSec: 40, speaking: [], speakingUnknown: true },
    ];
    const lines = lineEvidence(
        [
            { startSec: 0, speaker: "Voice", text: "We should start now." },
            { startSec: 180, speaker: "Room", text: "Any questions?" },
        ],
        { segments: [], speaking }
    );
    await fx.store.update(fx.meeting.id, { command: "test", change: "derive stays" }, (record) => {
        const derived = personStays({
            record,
            durationSec: 900,
            lines,
            speaking,
            departures: [{ name: "River Example", atSec: 15, reason: "indicator" }],
            silenceMinutes: 10,
            callSilent: [{ fromSec: 27, toSec: 900 }],
        });
        record.participants.forEach((person, index) => {
            person.stays = derived[index]!.stays;
        });
    });
    const reopened = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
    expect(reopened.participants.map((person) => person.stays?.[0])).toEqual([
        { fromSec: 0, toSec: 27, source: "platform-roster", leaveSource: "silence", confidence: 0.5 },
        { fromSec: 0, toSec: 180, source: "hand", leaveSource: "hand", confidence: 1 },
    ]);
});

test("a later matched voice vetoes a silence departure, as it vetoes an explicit one", () => {
    const transcript = [
        { speaker: "Voice", startSec: 5, text: "Hello" },
        { speaker: "Voice", startSec: 90, text: "I am still here" },
        { speaker: "Voice", startSec: 800, text: "Someone else" },
        { speaker: "Voice", startSec: 1000, text: "One more thing" },
    ];
    // Bob's last indicator line runs to the next line (800); his voice is matched again at 1000.
    const lines = lineEvidence(transcript, {
        segments: [],
        speaking: [
            { tSec: 5, speaking: ["Bob Example"], validUntilSec: 15 },
            { tSec: 90, speaking: ["Bob Example"], validUntilSec: 100 },
            { tSec: 800, speaking: [], validUntilSec: 810 },
            { tSec: 1000, speaking: [], validUntilSec: 1010 },
        ],
    });
    const record = meetingRecord("stays-voice", {
        participants: [{ name: "Bob Example", firstSeenSec: 0, from: ["platform-roster"] }],
    });
    const quiet = () =>
        personStays({
            record,
            durationSec: 2000,
            lines,
            silenceMinutes: 10,
            callSilent: [{ fromSec: 94, toSec: 2000 }],
        })[0]!.stays[0]!.toSec;

    expect(quiet()).toBeDefined();
    record.evidence = {
        voice: {
            version: 1,
            source: "fixture",
            enrolment: "fixture",
            lines: {
                "3": { candidates: [], person: "Bob Example", quality: "matched", reason: "fixture", model: "m" },
            },
        },
    };
    expect(quiet()).toBeUndefined();
});

test("an identified goodbye ends an attendance stay whose leave the platform did not record exactly", () => {
    const lines = lineEvidence([{ speaker: "Voice", startSec: 5, text: "Hello" }], {
        segments: [],
        speaking: [{ tSec: 5, speaking: ["Bob Example"], validUntilSec: 15 }],
    });
    const stays = (leftAtExact?: boolean) =>
        personStays({
            record: meetingRecord("stays-inexact", {
                participants: [
                    { name: "Bob Example", stays: [{ fromSec: 0, toSec: 300, source: "goodbye" }], from: [] },
                ],
                attendance: {
                    from: "teams",
                    people: [
                        {
                            name: "Bob Example",
                            fromSec: 0,
                            toSec: 600,
                            ...(leftAtExact === undefined ? {} : { leftAtExact }),
                        },
                    ],
                },
            }),
            durationSec: 900,
            lines,
            departures: [{ name: "Bob Example", atSec: 300, reason: "indicator" }],
        })[0]!.stays;

    // A roster stay with no end runs to the transcript's end, a bound a departure resolver must not read as a leave.
    const roster = meetingRecord("roster-bound", {
        participants: [{ name: "Bob Example", firstSeenSec: 60, from: ["platform-roster"] }],
    });
    expect(rosterPresence(roster, 900)).toEqual([
        { name: "Bob Example", self: undefined, fromSec: 60, toSec: 900, leftAtExact: false },
    ]);
    expect(stays(false)).toEqual([
        { fromSec: 0, toSec: 300, source: "attendance", leaveSource: "goodbye", confidence: 0.8 },
    ]);
    expect(stays(undefined)).toEqual([
        { fromSec: 0, toSec: 600, source: "attendance", leaveSource: "attendance", confidence: 1 },
    ]);
    expect(stays(true)).toEqual([
        { fromSec: 0, toSec: 600, source: "attendance", leaveSource: "attendance", confidence: 1 },
    ]);
});

test("presence keeps an attendance leave the platform did not record exactly as a bound, and a recorded one exact", () => {
    const presence = (leftAtExact: boolean, departureSec?: number) => {
        const record = meetingRecord("presence-inexact", {
            participants: [{ name: "Bob Example", from: [] }],
            attendance: { from: "teams", people: [{ name: "Bob Example", fromSec: 0, toSec: 600, leftAtExact }] },
        });
        const departures =
            departureSec === undefined
                ? []
                : [{ name: "Bob Example", atSec: departureSec, reason: "indicator" as const }];
        const derived = personStays({ record, durationSec: 900, departures }).flatMap((person) =>
            person.stays.map((stay) => presenceOf(person, stay, 900))
        );

        if (departureSec === undefined) {
            expect(rosterPresence(record, 900)).toEqual(derived);
        }

        return derived;
    };

    expect(presence(false)).toEqual([
        { name: "Bob Example", self: undefined, fromSec: 0, toSec: 600, leftAtExact: false },
    ]);
    expect(presence(true)).toEqual([{ name: "Bob Example", self: undefined, fromSec: 0, toSec: 600 }]);
    // An inferred departure before the bound ends the stay there, as every other inferred leave does.
    expect(presence(false, 300)).toEqual([{ name: "Bob Example", self: undefined, fromSec: 0, toSec: 300 }]);
});

test("a name in prose that does not identify the speaker stays a comment", () => {
    const people = ["Alice Example", "Bob Example"];

    for (const text of [
        "not Alice Example",
        "I cannot tell whether this is Alice Example",
        "Alice Example or Bob Example",
    ]) {
        expect(parsePersonAnswer({ text, people })).toEqual({ kind: "comment", text });
    }

    expect(parsePersonAnswer({ text: "it's Alice Example", people })).toEqual({
        kind: "people",
        people: ["Alice Example"],
    });
    expect(parsePersonAnswer({ text: "Alice Example and Bob Example", people })).toEqual({
        kind: "people",
        people: ["Alice Example", "Bob Example"],
    });
    expect(parsePersonAnswer({ text: "me and Bob Example", people, self: "Alice Example" })).toEqual({
        kind: "people",
        people: ["Alice Example", "Bob Example"],
    });
    expect(parsePersonAnswer({ text: "me and Bob Example", people }).kind).toBe("comment");
});

test("a typed answer that names a stranger, several people or nobody is told apart from prose", () => {
    const known = (name: string) => ["Alice Example", "Bob Example"].find((one) => personKey(one) === personKey(name));
    const said = (text: string) => statedAnswer(text, known);

    for (const name of ["Zita Exámplová", "J. R. Example", "Ludwig van Example", "Anne-Marie O’Example"]) {
        expect(said(name)).toEqual({ kind: "people", people: [name] });
    }
    expect(said("example alice, then Zita Example")).toEqual({
        kind: "people",
        people: ["Alice Example", "Zita Example"],
    });

    for (const text of ["several people", "Several voices.", "there are more than one person", "více lidí"]) {
        expect(said(text)).toEqual({ kind: "several" });
    }

    for (const text of ["I cannot tell", "can't tell", "cannot-tell", "I don't know!", "nevím"]) {
        expect(said(text)).toEqual({ kind: "cannot-tell" });
    }

    for (const text of [
        "Music",
        "Not Zita Example",
        "Maybe Zita Example",
        "Somebody Else",
        "Zita Example or Bob Example",
        "Zita Example, but quiet",
        "I cannot tell whether this is Zita Example",
        "several people laugh here",
        "zita example",
        "It sounds like Zita Example here",
    ]) {
        expect(said(text)).toBeUndefined();
    }
});

test("the threshold probe never counts a range an open speaker question decides as applied", () => {
    const record = meetingRecord("probe-owned", {
        items: [
            speakerRange("i1", 0, { confidence: 0.95, speaker: "Alice Example" }),
            {
                id: "i2",
                kind: "question",
                status: "suggested",
                about: "speaker",
                fromSec: 30,
                toSec: 40,
                question: "Who?",
                choices: ["Alice Example"],
                decides: ["i1"],
                rules: [],
                suggestedAt: now,
            },
        ],
    });
    const lines = qualityLines(record, [{ startSec: 0, speaker: "Voice", text: "one two three" }]);

    expect(thresholdProbe(lines, [70]).map((row) => [row.applied, row.guesses, row.open])).toEqual([[0, 1, 1]]);
});

test("remote held-out fixture attributes at least ninety percent and unavailable extraction stays explicit", () => {
    const source = { audioPath: "/fixture.wav", size: 42, mtimeMs: 1 };
    const samples = ["Alice Example", "Bob Example"].map((person, index) => ({
        person,
        source: source.audioPath,
        model: "fixture-model",
        channel: 1 as const,
        fromSec: index * 5,
        toSec: index * 5 + 3,
        embedding: index ? [0, 1] : [1, 0],
        confirmed: true as const,
    }));
    const held = Array.from({ length: 20 }, (_, index) => ({
        index,
        channels: [
            {
                quality: "ready" as const,
                track: "isolated-call" as const,
                source,
                channel: 1 as const,
                model: "fixture-model",
                fromSec: 100 + index * 5,
                toSec: 103 + index * 5,
                embedding: index % 2 ? [0.01, 1] : [1, 0.01],
            },
        ],
    }));
    const matches = scoreRemoteLines({ embeddings: held, samples });
    expect(
        matches.filter((line) => line.match.person === samples[line.index % 2]!.person).length / held.length
    ).toBeGreaterThanOrEqual(0.9);
    expect(
        scoreRemoteLines({
            embeddings: [
                {
                    index: 21,
                    channels: [
                        {
                            quality: "unknown",
                            reason: "too quiet",
                            track: "isolated-call",
                            source,
                            channel: 1,
                            fromSec: 210,
                            toSec: 213,
                        },
                    ],
                },
            ],
            samples,
        })[0]!.match
    ).toMatchObject({ quality: "unknown", reason: "too quiet", candidates: [] });
});

test("items-add accepts a shared evidence group and an answer names only the range it asks about", async () => {
    const fx = await fixture([]);
    const transcript = [
        { startSec: 10, speaker: "Voice", text: "This is the first substantial stretch with many words." },
        { startSec: 20, speaker: "Voice", text: "A shorter related stretch." },
    ];
    const journal = new DecisionJournal({
        store: fx.store,
        split: { transcript: async () => transcript },
        ledger: () => {},
    });
    await journal.apply({
        meeting: fx.meeting.id,
        actor: person,
        action: {
            kind: "add",
            findings: [
                {
                    ref: "first",
                    kind: "speaker-range",
                    from: 10,
                    to: 10,
                    label: "Voice",
                    speaker: "Bob Example",
                    candidates: ["Alice Example", "Bob Example"],
                    signature: "pair",
                    confidence: 0.55,
                    reason: "shared channel fixture",
                },
                {
                    kind: "speaker-range",
                    from: 20,
                    to: 20,
                    label: "Voice",
                    speaker: "Bob Example",
                    candidates: ["Alice Example", "Bob Example"],
                    signature: "pair",
                    confidence: 0.55,
                    reason: "shared channel fixture",
                },
                {
                    kind: "question",
                    about: "speaker",
                    from: 10,
                    to: 10,
                    question: "Who speaks?",
                    choices: ["Alice Example", "Bob Example"],
                    signature: "pair",
                    decides: ["first"],
                },
            ],
        },
    });
    await journal.apply({
        meeting: fx.meeting.id,
        actor: person,
        action: { kind: "answer", question: "i3", answer: "Alice Example" },
    });
    expect(fx.item("i1")).toMatchObject({ status: "confirmed", speaker: "Alice Example" });
    expect(fx.item("i2")).toMatchObject({ status: "suggested", speaker: "Bob Example", confidence: 0.55 });
});

const sharedMeeting: SourceMeeting = {
    sourceMeetingId: "shared-eligibility",
    title: "Shared",
    start: now,
    participants: [],
    speakers: [],
    folders: [],
    transcript: [],
};

test("shared-call unknown ranges retain remote candidates only inside their stays and never name a person", () => {
    const record = meetingRecord("shared", {
        participants: [
            { name: "Bob Example", from: ["user"] },
            {
                name: "Carol Example",
                firstSeenSec: 600,
                stays: [{ fromSec: 600, toSec: 2500, source: "hand", confidence: 1 }],
                from: ["user"],
            },
        ],
        seats: { room: [], remote: [{ name: "Bob Example" }, { name: "Carol Example", fromSec: 600, toSec: 2500 }] },
    });
    const lines = lineEvidence(
        [
            { startSec: 700, speaker: "Bob Example", text: "An uncertain call turn with unreadable indicator." },
            { startSec: 2500, speaker: "Bob Example", text: "The other person has left." },
        ],
        { speaking: [], segments: [{ startSec: 0, endSec: 3000, channel: "system", liveName: "Bob Example" }] }
    );
    const ranges = uncertainSharedCallRanges({
        record,
        lines,
        speakers: new LineSpeakers({ record, meeting: sharedMeeting, lines }),
    });
    expect(ranges).toHaveLength(1);
    expect(ranges[0]).toMatchObject({
        fromSec: 700,
        toSec: 700,
        candidates: ["Bob Example", "Carol Example"],
        evidence: { sharedCallUnknown: true },
    });
    expect(ranges[0]!.speaker).toBeUndefined();
});

test("shared-call unknown ranges judge the call side from the line's eligibility when it is given", () => {
    const record = meetingRecord("shared-eligibility", {
        participants: [
            { name: "Bob Example", from: ["user"] },
            { name: "Carol Example", from: ["user"] },
        ],
        seats: { room: [], remote: [{ name: "Bob Example" }, { name: "Carol Example" }] },
    });
    const lines = lineEvidence([{ startSec: 700, speaker: "Bob Example", text: "An uncertain call turn." }], {
        speaking: [],
        segments: [{ startSec: 0, endSec: 3000, channel: "system", liveName: "Bob Example" }],
    });
    const meeting = sharedMeeting;
    expect(
        uncertainSharedCallRanges({ record, lines, speakers: new LineSpeakers({ record, meeting, lines }) })
    ).toHaveLength(1);
    // The eligibility read the same line as a microphone line, so the strong call check fails on its channel.
    const speakers = new LineSpeakers({ record, meeting, lines: lines.map((line) => ({ ...line, micShare: 0.9 })) });
    expect(uncertainSharedCallRanges({ record, lines, speakers })).toEqual([]);

    // Two remote seats that a people-book merge joins are one candidate: beside one other person the question keeps
    // two candidates, and with nobody else there is no question.
    const merges: PeopleMerge[] = [
        {
            token: "t1",
            name: "Bob Example",
            people: [{ name: "Bob Example" }, { name: "Bob Example Guest" }],
            at: now,
        },
    ];
    const twin = (remote: string[]) =>
        meetingRecord(`shared-twin-${remote.length}`, {
            participants: remote.map((name) => ({ name, from: ["user"] })),
            seats: { room: [], remote: remote.map((name) => ({ name })) },
        });
    const three = twin(["Bob Example", "Bob Example Guest", "Carol Example"]);
    expect(
        uncertainSharedCallRanges({
            record: three,
            lines,
            speakers: new LineSpeakers({ record: three, meeting, lines }),
        })[0]?.candidates
    ).toHaveLength(3);
    expect(
        uncertainSharedCallRanges({
            record: three,
            lines,
            speakers: new LineSpeakers({ record: three, meeting, lines, merges }),
        })[0]?.candidates
    ).toEqual(["Bob Example", "Carol Example"]);
    const two = twin(["Bob Example", "Bob Example Guest"]);
    expect(
        uncertainSharedCallRanges({
            record: two,
            lines,
            speakers: new LineSpeakers({ record: two, meeting, lines, merges }),
        })
    ).toEqual([]);
});

test("the terminal clip bar keeps the asked forty-to-sixty percent span as its play head moves", () => {
    const plan = { duration: 10, askedFrom: 4, askedTo: 6, tone: 1, width: 50 };
    const first = clipProgress({ ...plan, position: 2.5 });
    const later = clipProgress({ ...plan, position: 7.5 });
    expect(first.length).toBeLessThanOrEqual(80);
    expect(first.slice(20, 31)).toBe("━".repeat(11));
    expect(later.slice(20, 31)).toBe(first.slice(20, 31));
    expect(first.indexOf("┃")).toBe(12);
    expect(later.indexOf("┃")).toBe(37);
    expect(first.indexOf("♪")).toBe(5);
});

test("voice source indices survive an earlier multi-voice transcript expansion", () => {
    const record = meetingRecord("voice-indices", {
        items: [
            speakerRange("i1", 10, {
                status: "confirmed",
                voices: ["Alice Example", "Bob Example"],
                segments: [
                    { fromWord: 0, speaker: "Alice Example" },
                    { fromWord: 2, speaker: "Bob Example" },
                ],
            }),
        ],
        evidence: {
            voice: {
                version: 1,
                source: "/fixture.wav",
                enrolment: "/fixture.json",
                lines: { "1": { model: "fixture", quality: "unknown", candidates: [], reason: "short" } },
            },
        },
    });
    const rendered = correctTranscript({
        record,
        transcript: [
            { startSec: 10, speaker: "Voice", text: "First sentence. Second sentence." },
            { startSec: 20, speaker: "Voice", text: "Another sentence." },
        ],
        config: meetingsConfigSchema.parse({}),
        format: "json",
    });
    expect(rendered.entries).toHaveLength(3);
    expect(rendered.entries[2]).toMatchObject({ startSec: 20, sourceIndex: 1 });
});

test("a forty-line question leads, and its answer names the part that plays and no other stretch of the voice", async () => {
    const { suggestItems } = await import("./suggest");
    const { openQuestions } = await import("./questions");
    const ranges = [
        { id: "i1", fromSec: 0, toSec: 39, label: "Voice", speaker: "Alice Example" },
        { id: "i2", fromSec: 100, toSec: 104, label: "Voice", speaker: "Alice Example" },
        { id: "i3", fromSec: 200, toSec: 200, label: "Other", speaker: "Dan Example" },
    ];
    const entries = [
        ...Array.from({ length: 40 }, (_, index) => ({ startSec: index, speaker: "Voice" })),
        ...Array.from({ length: 5 }, (_, index) => ({ startSec: index + 100, speaker: "Voice" })),
        { startSec: 200, speaker: "Other" },
    ].map((entry) => ({ ...entry, text: "We will prepare the design document for the next meeting." }));
    const fx = await fixture(
        ranges.map((range) => ({
            ...range,
            kind: "speaker-range",
            status: "suggested",
            confidence: 0.5,
            rules: [],
            suggestedAt: now,
        }))
    );
    await fx.store.update(fx.meeting.id, { command: "test", change: "rank the unasked ranges" }, (record) => {
        record.participants = [
            { name: "Alice Example", from: ["hand"] },
            { name: "Bob Example", from: ["hand"] },
        ];
        record.items.push(
            ...suggestItems({
                record,
                meeting: {
                    sourceMeetingId: "fixture",
                    title: "Harbor sync",
                    start: record.start,
                    folders: [],
                    speakers: [],
                    participants: record.participants,
                    transcript: entries,
                },
                rules: [],
                dictionary: { entries: [], abbrExpansion: "every" },
                sourceWords: [],
                listenBelow: 0.6,
                questionBudget: 1,
                minPriority: 0,
                now,
            })
        );
    });
    const before = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
    const first = openQuestions(before)[0]!;
    expect(first.decides).toEqual(["i1"]);
    const answer = { kind: "answer", question: first.id, answer: "Bob Example" } as const;
    // Without the transcript nobody can say which 30 of the 40 seconds were heard.
    const unread = await fx.journal.apply({ meeting: fx.meeting.id, actor: person, action: answer });
    expect(unread.skipped[0]?.reason).toContain("no readable transcript");
    expect(new MeetingStore(fx.store.storage).read(fx.meeting.id)!.items).toEqual(before.items);

    // The last of the forty lines is the longest one, 0:39 to 1:40, so the clip plays its first 30 seconds.
    const journal = new DecisionJournal({
        store: fx.store,
        split: { transcript: async () => entries },
        ledger: () => {},
    });
    await journal.apply({ meeting: fx.meeting.id, actor: person, action: answer });
    const after = new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
    expect(after.items.find((item) => item.id === "i1")).toMatchObject({
        speaker: "Bob Example",
        status: "confirmed",
        fromSec: 39,
        toSec: 39,
    });
    for (const id of ["i2", "i3"]) {
        expect(after.items.find((item) => item.id === id)).toEqual(before.items.find((item) => item.id === id));
    }
    expect(after.items.at(-1)).toMatchObject({
        speaker: "Alice Example",
        status: "suggested",
        fromSec: 0,
        toSec: 38,
        evidence: { notPlayedBy: first.id },
    });
});

test("somebody else on a line takes off every name that the line shows or would show next, and Undo gives them back", async () => {
    const { lineRefusals } = await import("./refused-names");
    const transcript = ["Voice", "Voice", "Voice", "Bob Example", "Voice", "Voice"].map((speaker, index) => ({
        startSec: index * 10,
        speaker,
        text: "We will prepare the design document.",
    }));
    const fx = await fixture(
        [
            speakerRange("i1", 0, { toSec: 20, speaker: "Alice Example", confidence: 0.5 }),
            speakerRange("i2", 10, { speaker: "Alice Example", confidence: 0.95 }),
            speakerRange("i3", 10, { speaker: "Bob Example", confidence: 0.4 }),
            speakerRange("i4", 40, { speaker: "Alice Example", confidence: 0.9 }),
            speakerRange("i5", 50, { speaker: "Alice Example", status: "confirmed", rules: [MeetingRule.User] }),
        ],
        {},
        { participants: ["Alice Example", "Bob Example"].map((name) => ({ name, from: ["hand"] })) }
    );
    const decide = async (question: string) => {
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            actor: person,
            action: { kind: "confirm", items: [question] },
        });
        return entry;
    };
    await fx.store.update(fx.meeting.id, { command: "test", change: "open" }, (record) => {
        record.items.find((item) => item.id === "i5")!.status = "suggested";
    });
    await decide("i5");
    const read = () => fx.store.read(fx.meeting.id)!;
    const shown = () =>
        correctTranscript({
            record: read(),
            transcript,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            withSuggested: true,
        }).entries.map((entry) => entry.suggestedSpeaker ?? entry.speaker);
    const before = shown();
    expect(before.map((name) => name.split(" ")[0])).toEqual(["Alice", "Alice", "Alice", "Bob", "Alice", "Alice"]);

    // Line 0 has only the wide range, line 1 three guesses, line 3 the source's own name; a person decided line 5.
    const plan = lineRefusals(read(), transcript, [0, 1, 3, 5]);
    expect(plan.items).toEqual(["i2", "i3"]);
    expect(
        plan.findings.map((finding) => [
            finding.kind === "speaker-range" && finding.speaker,
            "line" in finding && finding.line,
        ])
    ).toEqual([
        ["Alice Example", 0],
        ["Bob Example", 3],
    ]);
    expect(plan.decided).toEqual([{ line: 5, name: "Alice Example" }]);

    const apply = (action: DecisionAction) => fx.journal.apply({ meeting: fx.meeting.id, actor: person, action });
    const added = await apply({ kind: "add", findings: plan.findings, allowDuplicates: true });
    const ids = added.entry!.changes.map((change) => change.id);
    const refusal = await apply({ kind: "reject", items: [...plan.items, ...ids] });
    expect(refusal.skipped).toEqual([]);
    expect(shown()).toEqual(["Voice", "Voice", before[2]!, "[nejasné: not Bob Example]", before[4]!, before[5]!]);
    expect(lineRefusals(read(), transcript, [0, 1, 3])).toEqual({ items: [], findings: [], decided: [] });

    for (const { entry } of [refusal, added]) {
        await fx.journal.revert({ meeting: fx.meeting.id, actor: person, token: entry!.token });
    }
    expect(shown()).toEqual(before);
});

test("somebody else on one of two lines of one second leaves the range that covers both", async () => {
    const { lineRefusals } = await import("./refused-names");
    const transcript = [10, 10].map((startSec) => ({ startSec, speaker: "Voice", text: "Yes." }));
    const fx = await fixture(
        [speakerRange("i1", 10, { speaker: "Alice Example", confidence: 0.9 })],
        {},
        { participants: [{ name: "Alice Example", from: ["hand"] }] }
    );
    const plan = lineRefusals(fx.store.read(fx.meeting.id)!, transcript, [0]);

    expect(plan.items).toEqual([]);
    expect(plan.findings).toMatchObject([{ line: 0, speaker: "Alice Example" }]);
});

describe("an answer names the lines that its clip plays", () => {
    const voice = Array.from({ length: 9 }, (_, index) => ({
        startSec: index * 10,
        speaker: "Voice",
        text: "We will prepare the design document for the next meeting.",
    }));
    /** One range of 80 seconds, the last line on its own, and a clip in the middle of the range. */
    const long = async (extra: Record<string, unknown> = {}) => {
        const fx = await fixture([
            speakerRange("i1", 0, {
                toSec: 70,
                speaker: "Bob Example",
                confidence: 0.45,
                evidence: { signature: "pair", endSec: 80 },
            }),
            speakerRange("i2", 80, { speaker: "Bob Example", confidence: 0.4 }),
            question("i3", {
                about: "speaker",
                heard: undefined,
                fromSec: 0,
                toSec: 80,
                clip: { fromSec: 20, toSec: 30 },
                choices: ["Alice Example", "Bob Example"],
                decides: ["i1", "i2"],
                ...extra,
            }),
        ]);
        const journal = (longestClipSec?: number) =>
            new DecisionJournal({
                store: fx.store,
                split: { transcript: async () => voice },
                ledger: () => {},
                ...(longestClipSec === undefined ? {} : { longestClipSec }),
            });
        const answer = (text: string, longestClipSec?: number) =>
            journal(longestClipSec).apply({
                meeting: fx.meeting.id,
                actor: person,
                action: { kind: "answer", question: "i3", answer: text },
            });
        const read = () => new MeetingStore(fx.store.storage).read(fx.meeting.id)!;
        const ranges = () =>
            read().items.flatMap((item) =>
                item.kind === "speaker-range" ? [[item.fromSec, item.toSec, item.status, item.speaker]] : []
            );
        return { fx, journal, answer, read, ranges };
    };

    test("the played lines take the name, the others keep their guess, and Undo joins the range again", async () => {
        const { fx, journal, answer, read, ranges } = await long();
        const before = read();
        const { fromSec, toSec } = planMoment({
            record: before,
            transcript: voice,
            listen: meetingsConfigSchema.parse({}).global.playback.listen,
            target: { kind: "item", id: "i3" },
        });
        expect([fromSec, toSec]).toEqual([20, 50]);
        const { entry } = await answer("Alice Example");
        expect(ranges()).toEqual([
            [20, 40, "confirmed", "Alice Example"],
            [80, 80, "suggested", "Bob Example"],
            [0, 10, "suggested", "Bob Example"],
            [50, 70, "suggested", "Bob Example"],
        ]);
        expect(read().items.find((item) => item.id === "i3")).toMatchObject({ status: "confirmed", decides: ["i1"] });
        expect(read().items.at(-1)).toMatchObject({
            confidence: 0.45,
            evidence: { signature: "pair", endSec: 80, notPlayedBy: "i3" },
        });
        await journal().revert({ meeting: fx.meeting.id, actor: person, token: entry!.token });
        expect(read().items).toEqual(before.items);
    });

    test("Undo takes back the whole guess that an answer lent a line, also after a run changed what it rests on", async () => {
        const { fx, journal, answer, read } = await long({
            evidence: { reason: "voice-names", witnesses: { state: "voice-only", people: "voices" } },
        });
        const before = read();
        const { entry } = await answer("Alice Example");
        expect(read().items.find((item) => item.id === "i2")).toMatchObject({ speaker: "Alice Example" });

        // The run after the answer finds a second reason for the lent name, and writes every open range again.
        await fx.store.update(fx.meeting.id, { command: "test", change: "a run of the engine" }, (record) => {
            for (const item of record.items) {
                if (item.kind === "speaker-range" && item.status === "suggested") {
                    item.confidence = 0.95;
                    item.rules = ["voice-embedding", "E1"];
                    item.evidence = { reason: "named", labeler: "voice" };
                }
            }
        });
        await journal().revert({ meeting: fx.meeting.id, actor: person, token: entry!.token });
        expect(read().items.find((item) => item.id === "i2")).toEqual(before.items.find((item) => item.id === "i2"));
    });

    test("an answer that agrees with a guess under the person's older name does not lower it", async () => {
        const { answerQuestion } = await import("./question-answers");
        const { read } = await long({
            evidence: { reason: "voice-names", witnesses: { state: "voice-only", people: "voices" } },
        });
        const record = read();
        for (const item of record.items) {
            if (item.kind === "speaker-range") {
                item.confidence = 0.96;
            }
        }
        answerQuestion(record, "i3", {
            answer: "Rob Novak",
            transcript: voice,
            now,
            name: (name) => (name === "Bob Example" ? "Rob Novak" : name),
        });
        const guesses = record.items.filter((item) => item.kind === "speaker-range" && item.status === "suggested");
        expect(guesses.map((item) => item.confidence)).toEqual([0.96, 0.96, 0.96]);
    });

    test("none of these refuses only what was played, and a longer clip names more", async () => {
        const refused = await long();
        await refused.answer("none of these");
        expect(refused.ranges().map(([from, to, status]) => [from, to, status])).toEqual([
            [20, 40, "rejected"],
            [80, 80, "suggested"],
            [0, 10, "suggested"],
            [50, 70, "suggested"],
        ]);

        const whole = await long();
        await whole.answer("Alice Example", 120);
        expect(whole.ranges()).toEqual([
            [0, 70, "confirmed", "Alice Example"],
            [80, 80, "confirmed", "Alice Example"],
        ]);
    });

    test("a stranger's full name, several people and I cannot tell each do what they say, and Undo asks again", async () => {
        const question = (fx: Awaited<ReturnType<typeof long>>) => fx.read().items.find((item) => item.id === "i3");
        const shown = (fx: Awaited<ReturnType<typeof long>>) =>
            correctTranscript({
                record: fx.read(),
                transcript: voice,
                config: meetingsConfigSchema.parse({}),
                format: "json",
                withSuggested: true,
            }).entries.map((entry) => (entry.several ? "several" : (entry.suggestedSpeaker ?? entry.speaker)));
        const bob = "Bob Example";

        const stranger = await long();
        await stranger.answer("Zita Example");
        expect(question(stranger)).toMatchObject({ status: "confirmed", answer: "Zita Example" });
        expect(shown(stranger).slice(1, 6)).toEqual([bob, "Zita Example", "Zita Example", "Zita Example", bob]);

        const several = await long();
        const before = several.read();
        const { entry } = await several.answer("several people");
        expect(question(several)).toMatchObject({ status: "rejected" });
        expect(shown(several)).toEqual([bob, bob, "several", "several", "several", bob, bob, bob, bob]);
        await several.journal().revert({ meeting: several.fx.meeting.id, actor: person, token: entry!.token });
        expect(several.read().items).toEqual(before.items);
        expect(several.read().speakers.assignments).toBeUndefined();

        // Replacing that answer with this one only takes its assignment away, which is a skip in the log.
        const replaced = await long();
        const first = await replaced.answer("several people");
        await replaced.journal().apply({
            meeting: replaced.fx.meeting.id,
            actor: person,
            action: { kind: "answer", question: "i3", answer: "I cannot tell", replaces: first.entry!.token },
        });
        expect(replaced.read().speakers.assignments).toBeUndefined();
        expect(replaced.fx.events().at(-1)).toMatchObject({ event: "skipped", item: "i3" });

        const unsure = await long();
        const skipped = await unsure.answer("I cannot tell");
        expect(skipped.entry?.changes.map((change) => change.id)).toEqual(["i3"]);
        expect(question(unsure)).toMatchObject({ status: "rejected" });
        expect(unsure.fx.events().at(-1)).toMatchObject({ event: "skipped", item: "i3" });

        // Without lines of its own the question is about the ones that its clip plays.
        const free = await long({ decides: [], fromSec: 20, toSec: 40 });
        await free.answer("several people");
        expect(shown(free).map((name) => name === "several")).toEqual(voice.map((_, index) => [2, 3].includes(index)));

        // One voice of a line that was cut into its parts cannot be several people.
        const part = await long({ evidence: { lineTurn: { transcriptLine: 2, fromWord: 4, splitFrom: "i9" } } });
        expect((await part.answer("several people")).skipped[0]?.reason).toContain("asks about one voice");

        // Prose stays a comment, and the question stays open.
        const prose = await long();
        await prose.answer("not Zita Example, it is a recording");
        expect(question(prose)).toMatchObject({ status: "suggested", comment: "not Zita Example, it is a recording" });
    });

    test("several people says nothing of a target that was struck from the answer", async () => {
        const { answerQuestion } = await import("./question-answers");
        const { read } = await long();
        const record = read();
        const question = record.items.find((item) => item.id === "i3");
        const struck = question?.kind === "question" ? [...question.decides] : [];
        expect(struck.length).toBeGreaterThan(0);
        const before = structuredClone(record.items.filter((item) => struck.includes(item.id)));

        answerQuestion(record, "i3", { answer: "several people", except: struck, transcript: voice, now });

        expect(record.speakers.assignments).toBeUndefined();
        expect(record.items.filter((item) => struck.includes(item.id))).toEqual(before);
    });

    test("a question that plays one voice offers no new person for an answer that names two", async () => {
        const turn = { lineTurn: { transcriptLine: 2, fromWord: 4, splitFrom: "i9" } };
        const fx = await long({ evidence: turn });
        const { check } = await fx.journal().apply({
            meeting: fx.fx.meeting.id,
            actor: person,
            action: { kind: "answer", question: "i3", answer: "Bob Example, then Zita" },
        });
        expect(check).toBeUndefined();
    });

    test("a one-word name of nobody known is offered as a new person, or as the known people of that name", async () => {
        const question = (fx: Awaited<ReturnType<typeof long>>) => fx.read().items.find((item) => item.id === "i3");
        const send = async (fx: Awaited<ReturnType<typeof long>>, action: DecisionAction) =>
            fx.journal().apply({ meeting: fx.fx.meeting.id, actor: person, action });
        const asked = async (answer: string) => {
            const fx = await long();
            const { check, entry } = await send(fx, { kind: "answer", question: "i3", answer });
            return { fx, check, entry };
        };

        const zita = await asked("Zita");
        expect(question(zita.fx)).toMatchObject({ status: "suggested", comment: "Zita" });
        expect(zita.check).toMatchObject({ kind: "new-person", message: expect.stringContaining("Add Zita") });
        expect(zita.check?.choices.map((choice) => [choice.label, choice.action !== undefined])).toEqual([
            ["Add Zita as a new person", true],
            ["Keep it as a comment", false],
        ]);
        const { check: again, entry } = await send(zita.fx, zita.check!.choices[0]!.action!);
        expect(again).toBeUndefined();
        expect(question(zita.fx)).toMatchObject({ status: "confirmed", answer: "Zita" });
        // The name is the answer now, so it is no comment any more.
        expect(question(zita.fx)).not.toHaveProperty("comment");
        await zita.fx.journal().revert({ meeting: zita.fx.fx.meeting.id, actor: person, token: entry!.token });
        expect(question(zita.fx)).toMatchObject({ status: "suggested", comment: "Zita" });

        // One word that is part of a known name asks which one it is.
        const alice = await asked("Alice");
        expect(alice.check?.choices.map((choice) => choice.label)).toEqual([
            "Alice Example",
            "Add Alice as a new person",
            "Keep it as a comment",
        ]);
        await send(alice.fx, alice.check!.choices[0]!.action!);
        expect(question(alice.fx)).toMatchObject({ status: "confirmed", answer: "Alice Example" });

        const both = await asked("Bob Example, then Zita");
        await send(both.fx, both.check!.choices[0]!.action!);
        expect(question(both.fx)).toMatchObject({ status: "confirmed", answer: "Bob Example + Zita" });

        for (const text of [
            "Zita Example",
            "unclear",
            "Unclear",
            "Me",
            "several people",
            "zita maybe",
            "Bob Example",
        ]) {
            expect([text, (await asked(text)).check]).toEqual([text, undefined]);
        }
    });

    test('a comment that says "as suggested" with another answer asks once which one is meant', async () => {
        const question = (fx: Awaited<ReturnType<typeof long>>) => fx.read().items.find((item) => item.id === "i3");
        const send = async (fx: Awaited<ReturnType<typeof long>>, action: DecisionAction) =>
            fx.journal().apply({ meeting: fx.fx.meeting.id, actor: person, action });
        const answer = (text: string, comment?: string): DecisionAction => ({
            kind: "answer",
            question: "i3",
            answer: text,
            ...(comment ? { comment } : {}),
        });
        const proposed = { proposed: { answer: "Alice Example" } };

        // The comment came first, on its own: it decided nothing, and the next answer picks somebody else.
        const fx = await long(proposed);
        expect((await send(fx, answer("", "exactly as you suggested"))).check).toBeUndefined();
        const { check, entry } = await send(fx, answer("Bob Example"));
        expect(question(fx)).toMatchObject({ status: "confirmed", answer: "Bob Example" });
        expect(check).toMatchObject({ kind: "as-suggested" });
        expect(check?.choices.map((choice) => choice.label)).toEqual([
            "Alice Example (the suggestion)",
            "Bob Example (the answer)",
        ]);
        expect(check?.choices[0]?.action).toMatchObject({ answer: "Alice Example", replaces: entry!.token });
        expect(check?.choices[1]?.action).toBeUndefined();
        const meant = await send(fx, check!.choices[0]!.action!);
        expect(meant.check).toBeUndefined();
        expect(question(fx)).toMatchObject({ status: "confirmed", answer: "Alice Example" });
        // A later change of the answer is a decision of its own, so the old comment asks nothing again.
        const later = { ...answer("Bob Example"), replaces: meant.entry!.token } as DecisionAction;
        expect((await send(fx, later)).check).toBeUndefined();

        // Without a proposal of an agent the suggestion is the engine's own: Bob Example, 45 %.
        const engine = await long();
        expect((await send(engine, answer("Alice Example", "přesně jak navrhuješ"))).check?.choices[0]?.label).toBe(
            "Bob Example (the suggestion)"
        );

        for (const [text, comment] of [
            ["Alice Example", "as suggested"],
            ["Bob Example", "not as suggested"],
            ["Bob Example", "sure"],
        ] as const) {
            expect((await send(await long(proposed), answer(text, comment))).check).toBeUndefined();
        }
    });

    test("a clip outside the decided lines decides nothing", async () => {
        const { answer, read } = await long({ decides: ["i2"] });
        const before = read();
        const { entry, skipped } = await answer("Alice Example");
        expect(entry).toBeUndefined();
        expect(skipped[0]?.reason).toContain("none of the lines it decides");
        expect(read().items).toEqual(before.items);
    });

    test("a contradicted answer changes only on the lines that play", async () => {
        const line = (index: number) => ({
            index,
            item: "i1",
            label: "Voice",
            fromSec: index * 10,
            endSec: index * 10 + 10,
            whole: true,
        });
        const { fx, answer, read } = await long({
            decides: ["i1"],
            suggestedAt: "2099-01-01T00:00:00.000Z",
            evidence: {
                reason: CONTRADICTED_ANSWER,
                contradiction: {
                    voice: "Alice Example",
                    answer: "Bob Example",
                    source: "voice",
                    lines: voice.slice(0, 8).map((_, index) => line(index)),
                },
            },
        });
        await fx.store.update(fx.meeting.id, { command: "test", change: "an earlier answer" }, (record) => {
            record.items[0]!.status = "confirmed";
        });
        await answer("Alice Example");
        const names = (at: number) =>
            strongestRange(
                read().items.flatMap((item) =>
                    item.kind === "speaker-range" && item.fromSec <= at && item.toSec >= at ? [item] : []
                )
            )?.speaker;
        expect([0, 10, 20, 30, 40, 50].map(names)).toEqual([
            "Bob Example",
            "Bob Example",
            "Alice Example",
            "Alice Example",
            "Alice Example",
            "Bob Example",
        ]);
    });
});

describe("the recheck of answers that named lines outside their clip", () => {
    const text = "We will prepare the design document for the next meeting.";
    const transcript = [
        ...Array.from({ length: 9 }, (_, index) => ({ startSec: index * 10, speaker: "Voice", text })),
        ...[100, 110, 120].map((startSec) => ({ startSec, speaker: "Guest", text })),
    ];
    const speakerQuestion = (id: string, extra: Record<string, unknown>) =>
        question(id, { about: "speaker", heard: undefined, choices: ["Alice", "Bob"], ...extra });
    /** The clip of i3 plays 20 to 50 of the nine lines that it decides. */
    const asked = (extra: Record<string, unknown> = {}) => [
        speakerRange("i1", 0, {
            toSec: 70,
            speaker: "Bob",
            confidence: 0.45,
            evidence: { signature: "a", endSec: 80 },
        }),
        speakerRange("i2", 80, { speaker: "Bob", confidence: 0.4 }),
        speakerQuestion("i3", {
            fromSec: 0,
            toSec: 80,
            clip: { fromSec: 20, toSec: 30 },
            decides: ["i1", "i2"],
            ...extra,
        }),
    ];

    /** The clip became shorter after the answers: what they left is heard, whatever the length is now. */
    const shorter = async () =>
        meetingsConfigSchema.parse({ global: { playback: { listen: { longestClipSec: 10 } } } });

    async function past(items: Record<string, unknown>[], read = async () => transcript) {
        const fx = await fixture(items, {}, { project: `recheck-${stores}` });
        const id = fx.meeting.id;
        const source = Object.assign(Object.create(wisprflowSource), {
            load: async (): Promise<SourceMeeting> => ({
                sourceMeetingId: "wf",
                title: "Harbor sync",
                start: now,
                participants: [],
                speakers: [],
                folders: [],
                transcript: await read(),
            }),
        });
        const access = {
            store: fx.store,
            config: async () => meetingsConfigSchema.parse({}),
            linkedSource: () => ({ source, sourceMeetingId: "wf" }),
            actor: { kind: "agent", harness: "claude", session: null } as const,
        };
        const journal = new DecisionJournal({
            store: fx.store,
            split: { transcript: async () => transcript },
            ledger: () => {},
        });
        const readItems = () => new MeetingStore(fx.store.storage).read(id)!.items;
        const append = (entry: Record<string, unknown>) =>
            appendFileSync(journal.path(id), `${SafeJSON.stringify({ meeting: id, ...entry }, { jsonl: true })}\n`);
        let answers = 0;
        /** An answer as the old rule wrote it: every decided range has the name, and `also` is what it did elsewhere. */
        const oldAnswer = async (options: {
            answer: string;
            question?: string;
            replaces?: string;
            settled?: string[];
            also?: (items: MeetingItem[]) => void;
        }) => {
            answers += 1;
            const { answer, question: named = "i3", replaces, settled = [] } = options;
            const token = `old-${answers}`;
            const at = `2026-11-10T0${answers}:00:00.000Z`;
            let changes: ReturnType<typeof itemChanges> = [];
            await fx.store.update(id, { command: "listen", change: "an old answer" }, (record) => {
                const before = structuredClone(record.items);
                const target = record.items.find((item) => item.id === named) as QuestionItem;
                const decide = (item: MeetingItem) =>
                    Object.assign(item, {
                        status: "confirmed",
                        decidedAt: at,
                        decision: {
                            token,
                            actor: person,
                            previous: { status: "suggested" },
                            entry: { action: "answer" },
                        },
                    });
                Object.assign(decide(target), { answer });
                for (const item of record.items) {
                    if (item.kind === "speaker-range" && target.decides.includes(item.id)) {
                        Object.assign(decide(item), { speaker: answer });
                    }
                }
                options.also?.(record.items);
                changes = itemChanges(before, record.items);
            });
            const action = { kind: "answer", question: named, answer, ...(replaces ? { replaces } : {}) };
            append({ token, at, actor: person, action, question: named, decided: [named], settled, changes });
            return token;
        };
        const ranges = () =>
            readItems().flatMap((item) =>
                item.kind === "speaker-range"
                    ? [[item.fromSec, item.toSec, item.status, item.speaker, item.confidence]]
                    : []
            );
        const byId = (item: string) => readItems().find((one) => one.id === item);
        return { fx, id, access, journal, append, oldAnswer, ranges, items: readItems, byId };
    }

    test("an old answer keeps the lines that its clip plays, as a new answer does", async () => {
        for (const extra of [{}, { evidence: { microphoneVoice: { voice: "unknown" } } }]) {
            const fresh = await past(asked(extra));
            await fresh.journal.apply({
                meeting: fresh.id,
                actor: person,
                action: { kind: "answer", question: "i3", answer: "Alice" },
            });
            const old = await past(asked(extra));
            const token = await old.oldAnswer({ answer: "Alice" });
            // The answer teaches the voice of its clip, so it stays a person's own answer when its lines get fewer.
            const { authorityAt } = await import("./engine/learning/authority");
            const authority = () =>
                authorityAt({ journal: old.journal.read(old.id), asOf: new Date().toISOString() }).find(
                    (claim) => claim.item === "i3"
                );
            expect(authority()).toMatchObject({ origin: "direct", disposition: "confirmed" });
            const before = old.items();
            expect(await recheckAnswers(old.access)).toMatchObject({
                status: "preview",
                total: { lines: 6, raised: 0, questions: 0, meetings: 1, skipped: 0 },
            });
            expect(old.items()).toEqual(before);

            await recheckAnswers({ ...old.access, apply: true });
            expect(old.ranges()).toEqual(fresh.ranges());
            expect(old.byId("i1")).toMatchObject({ fromSec: 20, toSec: 40, decision: { token } });
            expect(old.byId("i3")).toMatchObject({ status: "confirmed", decides: ["i1"] });
            expect(authority()).toMatchObject({ origin: "direct", disposition: "confirmed" });
            expect(old.items().at(-1)).toMatchObject({ status: "suggested", evidence: { notPlayedBy: "i3" } });
        }
    });

    test("an answer whose clip plays none of its lines opens its question again, as a new answer is refused", async () => {
        const old = await past(asked({ decides: ["i2"] }));
        await old.oldAnswer({ answer: "Alice" });
        const result = await recheckAnswers({ ...old.access, apply: true });
        expect(result.total).toMatchObject({ lines: 1, questions: 1 });
        expect(old.items()).toEqual(old.fx.meeting.items);
        expect((await recheckAnswers(old.access)).items).toEqual([]);
        await undoAnswerRecheck({ store: old.fx.store, token: result.token! });
        expect(old.byId("i3")).toMatchObject({ status: "confirmed", answer: "Alice" });
    });

    test("an answer that replaced another one gives back the guess from before both", async () => {
        const old = await past(asked());
        const first = await old.oldAnswer({ answer: "Cyril" });
        await old.oldAnswer({ answer: "Alice", replaces: first });
        await recheckAnswers({ ...old.access, apply: true });
        expect(old.ranges()).toEqual([
            [20, 40, "confirmed", "Alice", 0.45],
            [80, 80, "suggested", "Bob", 0.4],
            [0, 10, "suggested", "Bob", 0.45],
            [50, 70, "suggested", "Bob", 0.45],
        ]);
    });

    test("an answer by the new rule, an undone one and a copied one stay as they are", async () => {
        const fresh = await past(asked());
        const answer = { kind: "answer", question: "i3", answer: "Alice" } as const;
        const { entry } = await fresh.journal.apply({ meeting: fresh.id, actor: person, action: answer });
        expect((await recheckAnswers({ ...fresh.access, config: shorter })).items).toEqual([]);
        await fresh.journal.revert({ meeting: fresh.id, actor: person, token: entry!.token });
        expect((await recheckAnswers(fresh.access)).items).toEqual([]);

        const copied = await past(asked());
        await copied.oldAnswer({ answer: "Alice" });
        const path = copied.journal.path(copied.id);
        writeFileSync(path, readFileSync(path, "utf8").replace('"meeting":', '"copiedFrom":"elsewhere","meeting":'));
        expect((await recheckAnswers(copied.access)).items).toEqual([]);
    });

    test("a guess that the answer raised falls back, unless somebody changed it since", async () => {
        const raise = (ids: string[]) => (items: MeetingItem[]) => {
            for (const item of items) {
                if (ids.includes(item.id)) {
                    const evidence = { ...item.evidence, propagatedFrom: "i3" };
                    Object.assign(item, { speaker: "Alice", confidence: 0.8, evidence });
                }
            }
        };
        const guest = (id: string, fromSec: number) =>
            speakerRange(id, fromSec, { label: "Guest", speaker: "Bob", confidence: 0.3 });
        const old = await past([...asked(), guest("i4", 100), guest("i5", 110)]);
        await old.oldAnswer({ answer: "Alice", also: raise(["i4", "i5"]) });
        await old.journal.apply({ meeting: old.id, actor: person, action: { kind: "confirm", items: ["i5"] } });
        const kept = old.byId("i5");
        expect((await recheckAnswers({ ...old.access, apply: true })).total).toMatchObject({ lines: 6, raised: 1 });
        expect(old.byId("i4")).toEqual(old.fx.meeting.items.find(({ id }) => id === "i4"));
        expect(old.byId("i5")).toEqual(kept);
    });

    test("a question that the answer settled is open again while nobody decided its lines", async () => {
        const settle = (items: MeetingItem[]) => {
            for (const item of items) {
                if (item.id === "i6" || item.id === "i7") {
                    Object.assign(item, { status: "rejected", comment: "settled by the answer to i3" });
                }
            }
        };
        const old = await past([
            ...asked(),
            speakerRange("i4", 100, { label: "Guest", speaker: "Bob" }),
            speakerRange("i5", 110, { label: "Guest", speaker: "Bob" }),
            speakerQuestion("i6", { fromSec: 100, toSec: 110, decides: ["i4"] }),
            speakerQuestion("i7", { fromSec: 110, toSec: 120, decides: ["i5"] }),
        ]);
        await old.oldAnswer({ answer: "Alice", settled: ["i6", "i7"], also: settle });
        await old.journal.apply({ meeting: old.id, actor: person, action: { kind: "confirm", items: ["i5"] } });
        expect((await recheckAnswers({ ...old.access, apply: true })).total).toMatchObject({ questions: 1 });
        expect(old.byId("i6")).toEqual(old.fx.meeting.items.find(({ id }) => id === "i6"));
        expect(old.byId("i7")).toMatchObject({ status: "rejected" });
    });

    test("a line that a person decided in another way stays: an assignment, a later answer, a heard sample", async () => {
        const old = await past([...asked(), speakerRange("i4", 60, { speaker: "Bob" })]);
        await old.oldAnswer({ answer: "Alice" });
        const assign = (fromSec: number, actor: DecisionActor) =>
            old.journal.apply({
                meeting: old.id,
                actor,
                action: { kind: "assign", several: true, stretches: [{ label: "Voice", fromSec, toSec: fromSec }] },
            });
        await assign(0, person);
        await assign(10, old.access.actor);
        await old.journal.apply({
            meeting: old.id,
            actor: person,
            action: { kind: "confirm", items: ["i4"], speaker: "Dana" },
        });
        const print: VoicePrint = {
            meeting: old.id,
            embedding: [1, 0],
            sourceSha: "sound",
            seat: "mic",
            track: "source-mic",
            fromSec: 71,
            toSec: 74,
            confirmedAt: now,
        };
        const sample = insertVoiceSample({
            project: "recheck",
            owner: { name: "Alice" },
            model: readVoiceLibrary().library.model || "fixture-model",
            print,
            source: sourceForVoicePrint(print),
            origin: "enrol",
            acquiredBy: "manual",
        });
        if (sample.status !== "added") {
            throw new Error("the sample of this test was not added");
        }

        // The entry alone: its assignment was taken out of the record since, and what the person heard stands.
        old.append({
            token: "heard",
            at: now,
            actor: person,
            action: { kind: "assign", person: "Alice", stretches: [], samples: [sample.id] },
        });
        await recheckAnswers({ ...old.access, apply: true });
        expect(old.ranges().map(([from, to, status, name]) => [from, to, status, name])).toEqual([
            [0, 0, "confirmed", "Alice"],
            [80, 80, "suggested", "Bob"],
            [60, 60, "confirmed", "Dana"],
            [10, 10, "suggested", "Bob"],
            [20, 40, "confirmed", "Alice"],
            [50, 50, "suggested", "Bob"],
            [60, 70, "confirmed", "Alice"],
        ]);
    });

    test("a meeting whose transcript does not read is skipped with the reason, and is not nothing to do", async () => {
        const old = await past(asked(), async () => {
            throw new Error("the source has no such meeting");
        });
        await old.oldAnswer({ answer: "Alice" });
        const before = old.items();
        const result = await recheckAnswers({ ...old.access, apply: true });
        expect(result).toMatchObject({ items: [], total: { meetings: 0, skipped: 1 } });
        expect(result.skipped).toEqual([
            { meeting: old.id, reason: expect.stringContaining("the source has no such meeting") },
        ]);
        expect(result.token).toBeUndefined();
        expect(old.items()).toEqual(before);
    });

    test("a second run finds nothing, and the Undo gives back every item, except where one was decided since", async () => {
        const old = await past(asked());
        await old.oldAnswer({ answer: "Alice" });
        const before = old.items();
        const preview = await recheckAnswers(old.access);
        await expect(recheckAnswers({ ...old.access, apply: true, planToken: "stale" })).rejects.toThrow("Stale");
        const applied = await recheckAnswers({ ...old.access, apply: true, planToken: preview.planToken });
        expect(SafeJSON.parse(readFileSync(join(applied.backup!, old.id, "meeting.json"), "utf8")).items).toEqual(
            before
        );
        expect(old.journal.read(old.id)[0]).toMatchObject({
            token: applied.token,
            actor: { kind: "agent" },
            action: { kind: "answer-recheck", opened: ["i1", "i2"], lowered: [], asked: [] },
        });
        const once = old.items();
        for (const config of [old.access.config, shorter]) {
            expect((await recheckAnswers({ ...old.access, config, apply: true })).items).toEqual([]);
        }
        expect(old.items()).toEqual(once);

        const undo = { store: old.fx.store, token: applied.token!, actor: old.access.actor };
        expect(await undoAnswerRecheck(undo)).toMatchObject({ restored: [old.id], refused: [] });
        expect(old.items()).toEqual(before);
        expect(await undoAnswerRecheck(undo)).toMatchObject({ restored: [], refused: [] });
        await expect(undoAnswerRecheck({ ...undo, token: "none" })).rejects.toThrow("No recheck");

        const again = await recheckAnswers({ ...old.access, apply: true });
        await old.journal.apply({ meeting: old.id, actor: person, action: { kind: "confirm", items: ["i2"] } });
        const refused = await undoAnswerRecheck({ ...undo, token: again.token! });
        expect(refused.refused).toEqual([{ meeting: old.id, reason: expect.stringContaining("i2") }]);
    });
});

test("the service's set adapter forwards a seating change with the other fields, so a native seats save is not refused as empty", () => {
    const seats = { room: ["Alice Example"], remote: [{ name: "Bob Example", fromSec: 60, toSec: 600 }] };
    const action = { kind: "set" as const, seats, title: "Planning", labels: ["weekly"] };
    expect(meetingFieldsChange(action)).toEqual({ seats, title: "Planning", labels: ["weekly"] });
    expect(meetingFieldsChange({ seats })).toEqual({ seats });
    expect(meetingFieldsChange({})).toEqual({});
});

describe("relayed answers: the user confirms what an agent relayed (D443)", () => {
    const relayer = {
        kind: "agent" as const,
        harness: "codex",
        session: "relay-1",
        caller: { harness: "codex", session: "relay-1", model: "gpt-6.1-sol" },
    };

    /**
     * A client over the fixture's journal; `decision.apply` names the user only through `relayedActor` over the request
     * the call names in the request journal, as the service does.
     */
    function relayClient(fx: Awaited<ReturnType<typeof fixture>>, requests: Pick<RequestJournal, "get">) {
        const applied: unknown[] = [];
        const call = async (method: string, params: Record<string, unknown>) => {
            if (method === "journal.read") {
                return { meeting: fx.meeting.id, entries: fx.journal.read(fx.meeting.id) };
            }

            applied.push(params);
            const record = fx.store.read(fx.meeting.id)!;
            const action = decisionActionSchema.parse(params.action);
            const replaces = "replaces" in action ? action.replaces : undefined;
            const earlier = fx.journal.read(fx.meeting.id).find((entry) => entry.token === replaces);
            const items =
                action.kind === "answer"
                    ? [itemIdOf(record, action.question)]
                    : "items" in action
                      ? action.items.map((ref) => itemIdOf(record, ref))
                      : [];
            const confirmedBy = params.confirmedBy as { request: string } | undefined;
            const view = confirmedBy ? requests.get(confirmedBy.request) : null;
            const request = view
                ? {
                      id: view.id,
                      rows: view.request.rows,
                      status: view.outcome.status,
                      picked: view.outcome.picked,
                      via: view.outcome.via,
                  }
                : null;
            const actor = relayedActor({ request, meeting: fx.meeting.id, items, earlier, action });
            return fx.journal.apply({ meeting: fx.meeting.id, action, actor, reason: params.reason as string });
        };
        return { client: { call } as unknown as Pick<MeetingsClient, "call">, applied };
    }

    /** A scratch request journal whose posts are dated by `clock.at`, so a test can post a request minutes ago. */
    function requestJournal() {
        const clock = { at: Date.now() };
        const journal = createRequestJournal({
            dir: mkdtempSync(join(tmpdir(), "relayed-requests-")),
            now: () => new Date(clock.at),
        });
        return { journal, clock };
    }

    /**
     * The person area over that journal: `confirm` posts the request and leaves it waiting (a detached worker shows
     * it), or settles it at once with `answer` (a window answered in the same run).
     */
    function personDoor(
        journal: RequestJournal,
        answer?: { status: "done" | "declined" | "obsolete"; picked?: string[] }
    ) {
        const posted: NoticeInput[] = [];
        const confirm = async (input: NoticeInput) => {
            posted.push(input);
            const { view } = await journal.postOnce({ input });
            const value = answer
                ? await journal.settle(view.id, answer.status, null, { via: "native", picked: answer.picked })
                : view.outcome;
            return { status: "ran" as const, via: "native", skipped: [], value };
        };
        return { gt: { person: { confirm } } as unknown as RelayedConfirmDoor, posted };
    }

    /** One confirmation run over the fixture: the door that posts and the journal it reads. */
    function confirmRun(
        fx: Awaited<ReturnType<typeof fixture>>,
        items: string[],
        door: { gt: RelayedConfirmDoor },
        requests: RelayedRequests,
        extra: { askAgain?: boolean; lines?: TranscriptEntry[]; fresh?: boolean } = {}
    ) {
        return confirmRelayed({
            groups: relayedGroups(fx.meeting.id, items),
            store: fx.store,
            client: relayClient(fx, requests).client,
            rerun: "again",
            rerunAskingAgain: "again --ask-again",
            gt: door.gt,
            requests,
            // A fixture keeps no source: the test hands the meeting's lines in, or none.
            transcript: async () => extra.lines,
            fresh: extra.fresh,
            ...(extra.askAgain ? { askAgain: true } : {}),
        });
    }

    async function relayQuestions() {
        const fx = await fixture([question("i1"), question("i2", { heard: "Bob" }), question("i3", { heard: "Carl" })]);
        for (const id of ["i1", "i2", "i3"]) {
            await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: id, answer: "ADA" },
                actor: relayer,
                reason: 'In chat: "ADA"',
            });
        }
        return fx;
    }

    test("a pasted period is harmless and a bad reference stops the entire request before any effect", async () => {
        const fx = await relayQuestions();
        const { journal } = requestJournal();
        const door = personDoor(journal);
        const invalid = await confirmRun(fx, ["Q1", "Q99."], door, journal);
        expect(invalid.instructions?.text).toContain('"Q99"');
        expect(invalid.instructions?.stop).toBe(true);
        expect(door.posted).toHaveLength(0);
        const valid = await confirmRun(fx, ["Q1,", "Q2;", "Q3:", "Q3."], door, journal);
        expect(valid.skipped).toEqual([]);
        expect(door.posted[0]?.rows).toHaveLength(3);
    });

    test("an answer no row can show whole is not offered for confirmation", async () => {
        const fx = await fixture([question("i1")]);
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i1", answer: "A".repeat(600) },
            actor: relayer,
        });
        const { journal } = requestJournal();
        const door = personDoor(journal);
        const result = await confirmRun(fx, ["Q1"], door, journal);
        expect(result.skipped.map((row) => row.reason).join()).toContain("too long to show whole");
        expect(door.posted).toHaveLength(0);
    });

    test("a list recovers each accepted row and asks only for what the person has never seen", async () => {
        const fx = await relayQuestions();
        const { journal } = requestJournal();
        const door = personDoor(journal);
        for (const ref of ["Q1", "Q2"]) {
            const single = await confirmRun(fx, [ref], door, journal);
            await journal.settle(single.request!, "done", null, {
                via: "app-window",
                method: "click",
                picked: journal.get(single.request!)!.request.rows!.map((row) => row.id),
            });
        }
        const partial = await confirmRun(fx, ["Q1", "Q2", "Q3"], door, journal);
        expect(partial.adopted.flatMap((row) => row.items)).toEqual(["Q1", "Q2"]);
        expect(door.posted[2]?.rows?.map((row) => row.title)).toEqual(["Q3 · ADA"]);
        await journal.settle(partial.request!, "done", null, {
            via: "app-window",
            method: "click",
            picked: [door.posted[2]!.rows![0]!.id],
        });
        for (let i = 0; i < 2; i++) {
            const result = await confirmRun(fx, ["Q3", "Q2", "Q1"], door, journal);
            expect(result.adopted.flatMap((row) => row.items).sort()).toEqual(["Q1", "Q2", "Q3"]);
            expect(result.skipped).toEqual([]);
        }
        expect(door.posted).toHaveLength(3);
        expect(fx.journal.read(fx.meeting.id).filter((e) => e.actor.kind === "request")).toHaveLength(3);
        await fx.journal.revert({ meeting: fx.meeting.id, token: partial.adopted[0]!.token, actor: person });
        const undo = await confirmRun(fx, ["Q1"], door, journal);
        expect(undo.adopted).toEqual([]);
        expect(fx.item("i1")?.decision?.actor?.kind).toBe("agent");
        expect(door.posted).toHaveLength(3);
    });

    test("checking off a notification in the generic waiting list never grants permission to use a voice", async () => {
        const { fx, family } = await relayedRange();
        const { journal } = requestJournal();
        const door = personDoor(journal);
        await confirmRun(fx, ["i7"], door, journal);
        await journal.settle(family, "done", null, { via: "request-list", method: "click" });
        const result = await confirmRun(fx, ["i7"], door, journal);
        expect(result.adopted).toEqual([]);
        expect(fx.item("i7")?.decision?.actor?.kind).toBe("agent");
    });

    test("a dedicated window click reaches the service without a second command, even when a sibling row changed", async () => {
        const fx = await relayQuestions();
        const { journal } = requestJournal();
        const door = personDoor(journal);
        const first = await confirmRun(fx, ["Q1", "Q2", "Q3"], door, journal);
        const id = first.request!;
        const posted = journal.get(id)!.request.rows!;
        const client = new InProcessMeetingsClient({ deps: { store: () => fx.store, requests: () => journal } });
        const { recordRelayedClick } = await import("./relayed");
        const receive = () => recordRelayedClick({ id, requests: journal, client, store: fx.store });
        try {
            expect(await receive()).toBeUndefined();
            const replaces = fx.item("i2")!.decision!.token;
            await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i2", answer: "ADO", replaces },
                actor: relayer,
            });
            await journal.settle(id, "done", null, {
                via: "app-window",
                method: "click",
                picked: [posted[0]!.id, posted[1]!.id],
            });
            const result = await receive();
            expect(result?.adopted.flatMap((row) => row.items)).toEqual(["Q1"]);
            expect(fx.item("i1")?.decision?.actor).toMatchObject({
                kind: "request",
                request: id,
                via: "app-window",
                relayedBy: relayer,
            });
            expect(fx.item("i2")).toMatchObject({ answer: "ADO", decision: { actor: relayer } });
            expect(fx.item("i3")?.decision?.actor).toEqual(relayer);
            await receive();
            const receipt = await confirmRun(fx, ["Q1", "Q3"], door, journal);
            expect(receipt.adopted).toEqual(result!.adopted);
            expect(receipt.left).toEqual([{ meeting: fx.meeting.id, item: "Q3" }]);
            expect(door.posted).toHaveLength(1);
            expect(fx.journal.read(fx.meeting.id).filter((e) => e.actor.kind === "request")).toHaveLength(1);
        } finally {
            client.close();
        }
    });

    test("neither Not now nor a forged title nor an unrelated notification can confirm a relayed row", async () => {
        for (const variant of ["decline", "tamper", "notice", "no-pick"]) {
            const { fx, family } = await relayedRange();
            const { journal } = requestJournal();
            const door = personDoor(journal);
            const { recordRelayedClick } = await import("./relayed");
            if (variant === "tamper") {
                const { journal: scratch } = requestJournal();
                const original = personDoor(scratch);
                await confirmRun(fx, ["i7"], original, scratch);
                const input = original.posted[0]!;
                input.rows![0]!.title = "i7 · A different person";
                await journal.post({ input });
            } else {
                await confirmRun(fx, ["i7"], door, journal);
            }
            await journal.settle(family, variant === "decline" ? "declined" : "done", null, {
                via: variant === "notice" ? "request-list" : "app-window",
                method: "click",
                picked: variant === "no-pick" ? undefined : journal.get(family)!.request.rows!.map((row) => row.id),
            });
            await recordRelayedClick({
                id: family,
                requests: journal,
                client: relayClient(fx, journal).client,
                store: fx.store,
            });
            expect(fx.item("i7")?.decision?.actor).toEqual(relayer);
        }
    });

    test("the detached request command writes the clicked row before it exits and reopening does not undo an Undo", async () => {
        const { Command } = await import("commander");
        const service = await import("@genesiscz/utils/genesis-tools/service/clients");
        const { registerRequestCommand } = await import("@app/genesis-tools/commands/request");
        const { sandboxInstalled } = await import("@genesiscz/utils/storage/real-home-guard");
        expect(sandboxInstalled()).toBe(true);
        const fx = await fixture([speakerRange("i9", 90, { toSec: 96 })], {}, {}, new MeetingStore());
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i9"], speaker: "Alice Example" },
            actor: relayer,
            reason: 'In chat: "Alice"',
        });
        const journal = createRequestJournal();
        const door = personDoor(journal);
        const first = await confirmRun(fx, ["i9"], door, journal);
        const id = first.request!;
        let clicks = 0;
        const client = {
            call: async (method: string, params: { id: string }) => {
                if (method === "config.get") {
                    return { relay: { batchSeconds: 0 } };
                }
                expect(params.id).toBe(id);
                const view = journal.get(id)!;
                if (method === "requests.get") {
                    return view;
                }
                expect(method).toBe("requests.present");
                clicks++;
                return journal.settle(id, "done", null, {
                    via: "app-window",
                    method: "click",
                    picked: [view.request.rows![0]!.id],
                });
            },
            close: () => {},
        };
        const rpc = spyOn(service, "ensureGenesisToolsService").mockResolvedValue(
            client as unknown as Awaited<ReturnType<typeof service.ensureGenesisToolsService>>
        );
        const run = async () => {
            const command = new Command();
            registerRequestCommand(command);
            await command.parseAsync(["request", "run", "--", id], { from: "user" });
        };
        try {
            await run();
            const latest = fx.journal.read(fx.meeting.id)[0]!;
            expect(latest.actor).toMatchObject({ kind: "request", request: id, via: "app-window", relayedBy: relayer });
            await fx.journal.revert({ meeting: fx.meeting.id, token: latest.token, actor: person });
            await run();
            expect(clicks).toBe(1);
            expect(fx.item("i9")?.decision?.actor).toEqual(relayer);
        } finally {
            rpc.mockRestore();
        }
    });

    test("concurrent relays from one session leave one request with only the final answer per question", async () => {
        const fx = await relayQuestions();
        const { journal } = requestJournal();
        const door = personDoor(journal);
        const post = (ref: string) => confirmRun(fx, [ref], door, journal, { fresh: true });
        await Promise.all(["Q1", "Q2", "Q3"].map(post));
        expect(journal.pending()).toHaveLength(1);
        const original = journal.pending()[0]!;
        expect(original.request.rows).toHaveLength(3);
        const before = fx.item("i1")!.decision!.token;
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i1", answer: "ADO", replaces: before },
            actor: relayer,
        });
        await post("Q1");
        expect(journal.pending()).toHaveLength(1);
        const current = journal.pending()[0]!;
        expect(current.request.rows?.map((row) => row.title).sort()).toEqual(["Q1 · ADO", "Q2 · ADA", "Q3 · ADA"]);
        expect(journal.get(original.id)?.state).toBe("withdrawn");
        await journal.settle(original.id, "done", null, {
            via: "app-window",
            method: "click",
            picked: original.request.rows!.map((row) => row.id),
        });
        expect(journal.get(original.id)?.state).toBe("withdrawn");
        // A fast burst can share one post timestamp. Even if the withdrawn batch sorts last, it has no authority.
        const tied = { ...journal, list: () => [journal.get(current.id)!, journal.get(original.id)!] };
        const query = await confirmRun(fx, ["Q2"], door, tied);
        expect(query.request).toBe(current.id);
        expect(journal.pending()).toHaveLength(1);
        expect(fx.item("i1")?.decision?.actor).toEqual(relayer);
    });

    test("an already visible request is left alone until its answer is replaced", async () => {
        const fx = await relayQuestions();
        const { journal } = requestJournal();
        const door = personDoor(journal);
        const post = (ref: string) => confirmRun(fx, [ref], door, journal, { fresh: true });
        const first = await post("Q1");
        await journal.claim(first.request!, async () => {
            await post("Q2");
            expect(journal.pending()).toHaveLength(2);
            const replaces = fx.item("i1")!.decision!.token;
            await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question: "i1", answer: "ADO", replaces },
                actor: relayer,
            });
            await post("Q1");
            expect(journal.get(first.request!)?.state).toBe("withdrawn");
            expect(
                journal
                    .pending()
                    .flatMap((view) => view.request.rows?.map((row) => row.title))
                    .sort()
            ).toEqual(["Q1 · ADO", "Q2 · ADA"]);
        });
    });

    test("waiting rows from a different agent session or an old request stay separate", async () => {
        const fx = await relayQuestions();
        const { journal, clock } = requestJournal();
        const door = personDoor(journal);
        const post = (ref: string) => confirmRun(fx, [ref], door, journal, { fresh: true });
        clock.at -= 2 * RELAYED_WINDOW_START_MS;
        await post("Q1");
        clock.at = Date.now();
        await post("Q2");
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADO", replaces: fx.item("i3")!.decision!.token },
            actor: { ...relayer, session: "different" },
        });
        await post("Q3");
        expect(journal.pending().map((view) => view.request.rows?.length)).toEqual([1, 1, 1]);
    });

    test("one window lists each agent decision with its quote and Play; the ticked ones become the user's, in one entry each", async () => {
        const fx = await fixture([
            question("i3", { decides: ["i1"] }),
            term("i1", 50, { proposed: "ADA" }),
            speakerRange("i7", 90, { toSec: 96 }),
        ]);
        const answered = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i3", answer: "ADA" },
            actor: relayer,
            reason: 'Alice in chat 2026-11-24: "it is ADA"',
        });
        const confirmed = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i7"], speaker: "Bob Example" },
            actor: relayer,
            reason: 'Alice in chat: "that is Bob"',
        });
        const { journal } = requestJournal();

        // First run: the window is posted, nothing changes, and the agent is told to stop.
        const pending = personDoor(journal);
        const first = await confirmRun(fx, ["i3", "i7", "i1"], pending, journal);
        expect(first.instructions?.stop).toBe(true);
        expect(first.instructions?.text).toContain("A confirmation window asks the user now");
        // i1 is decided by the answer to i3, so it is the same row as i3, never a second one.
        expect(first.skipped).toEqual([]);
        const [request] = pending.posted;
        expect(request?.rows).toHaveLength(2);
        expect(request?.rows?.[0]?.title).toMatch(/^Q\d+ · ADA$/);
        expect(request?.rows?.[1]?.title).toBe("i7 · Bob Example");
        expect(request?.rows?.map((row) => row.quote)).toEqual(["it is ADA", "that is Bob"]);
        expect(request?.rows?.[1]?.action).toEqual({
            kind: "play-meeting",
            label: "Play clip",
            meeting: fx.meeting.id,
            fromSec: 90,
            toSec: 96,
        });
        expect(request?.rows?.[0]?.detail).toContain("relayed by codex, session relay-1 · gpt-6.1-sol");
        expect(noticeInputSchema.parse(request)).toBeTruthy();
        expect(fx.item("i7")?.decision?.actor).toEqual(relayer);

        // The user ticked only the speaker range in that window: the rerun reads that answer from the request journal
        // and posts nothing, and the ticked row becomes the user's decision, replacing the agent's.
        const picked = [relayedRowId(fx.meeting.id, "i7", confirmed.entry!.token)];
        await journal.settle(request!.id, "done", null, { via: "native", picked });
        const second = await confirmRun(fx, ["i3", "i7", "i1"], pending, journal);
        expect(pending.posted).toHaveLength(1);
        expect(second.request).toBe(request!.id);
        expect(second.adopted).toEqual([{ meeting: fx.meeting.id, items: ["i7"], token: expect.any(String) }]);
        expect(second.left.map((row) => row.meeting)).toEqual([fx.meeting.id]);
        expect(second.instructions?.stop).toBe(false);
        expect(fx.item("i7")).toMatchObject({ status: "confirmed", speaker: "Bob Example" });
        expect(fx.item("i7")?.decision?.actor).toEqual({
            kind: "request",
            request: request!.id,
            via: "native",
            relayedBy: relayer,
        });
        expect(fx.item("i3")?.decision?.actor).toEqual(relayer);
        const adoption = fx.journal.read(fx.meeting.id)[0]!;
        expect(adoption.action).toMatchObject({ kind: "confirm", items: ["i7"], replaces: confirmed.entry!.token });
        expect(adoption.reason).toBe('Alice in chat: "that is Bob"');
        expect(isPersonActor(adoption.actor.kind)).toBe(true);
        expect(answered.entry).toBeDefined();

        // Undo of the user's entry brings the agent's decision back.
        await fx.journal.revert({ meeting: fx.meeting.id, token: adoption.token, actor: person });
        expect(fx.item("i7")?.decision?.actor).toEqual(relayer);
    });

    test("a finding the user named in chat is added, then confirmed as relayed: the tick makes the confirm the user's, and the add stays the agent's suggestion", async () => {
        const fx = await fixture([]);
        const finding = {
            kind: "term" as const,
            at: 20,
            heard: "harbour",
            proposed: "Harbor",
            confidence: 0.9,
            reason: "the user named the spelling",
        };
        const added = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "add", findings: [finding] },
            actor: relayer,
        });
        const id = added.entry!.changes[0]!.id;
        const confirmed = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: [id] },
            actor: relayer,
            reason: 'Alice in chat: "it is Harbor"',
        });
        const { journal } = requestJournal();
        const door = personDoor(journal);

        const first = await confirmRun(fx, [id], door, journal);
        expect(first.instructions?.stop).toBe(true);
        const [request] = door.posted;
        expect(request?.rows?.map((row) => row.quote)).toEqual(["it is Harbor"]);

        const picked = [relayedRowId(fx.meeting.id, id, confirmed.entry!.token)];
        await journal.settle(request!.id, "done", null, { via: "native", picked });
        const second = await confirmRun(fx, [id], door, journal);
        expect(second.adopted).toEqual([{ meeting: fx.meeting.id, items: [id], token: expect.any(String) }]);
        expect(fx.item(id)).toMatchObject({ status: "confirmed", proposed: "Harbor" });
        expect(fx.item(id)?.decision?.actor).toMatchObject({ kind: "request", relayedBy: relayer });
        // Only a decision becomes the user's; the add that made the item stays the agent's suggestion in the journal.
        const addEntry = fx.journal.read(fx.meeting.id).find((entry) => entry.token === added.entry!.token);
        expect(addEntry?.actor).toEqual(relayer);
    });

    test("a row at one instant plays the line that starts there: a one-line speaker range and a question asked at one second", async () => {
        const lines: TranscriptEntry[] = [
            { speaker: "Voice", startSec: 30, text: "We ship the Ada build on Friday." },
            { speaker: "Other", startSec: 36, text: "Fine by me." },
            { speaker: "Voice", startSec: 50, text: "Then Ada goes to the review." },
            { speaker: "Other", startSec: 58, text: "Agreed." },
        ];
        const fx = await fixture([
            speakerRange("i5", 30),
            question("i6", { fromSec: 50, toSec: 50, decides: ["i1"] }),
            term("i1", 50, { proposed: "ADA" }),
        ]);
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i5"], speaker: "Bob Example" },
            actor: relayer,
            reason: 'Alice in chat: "that one is Bob"',
        });
        // The agent passed the reason through a shell twice, so each inner quote mark carries three backslashes.
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "answer", question: "i6", answer: "ADA" },
            actor: relayer,
            reason: 'Alice in chat: "she said \\\\\\"Ada\\\\\\" there"',
        });
        const { journal } = requestJournal();
        const pending = personDoor(journal);
        await confirmRun(fx, ["i5", "i6"], pending, journal, { lines });
        const rows = pending.posted[0]?.rows ?? [];

        expect(rows.map((row) => row.title)).toEqual(["i5 · Bob Example", expect.stringMatching(/^Q\d+ · ADA$/)]);
        expect(rows.map((row) => row.quote)).toEqual(["that one is Bob", 'she said "Ada" there']);
        // The speaker range hears its one line; the question hears the line of the word its answer decides.
        expect(rows.map((row) => row.action)).toEqual([
            { kind: "play-meeting", label: "Play clip", meeting: fx.meeting.id, fromSec: 30, toSec: 36 },
            { kind: "play-meeting", label: "Play clip", meeting: fx.meeting.id, fromSec: 50, toSec: 58 },
        ]);
        expect(noticeInputSchema.parse(pending.posted[0])).toBeTruthy();
    });

    test("each row plays the lines its decision is about, at most 30 s: one-instant ranges side by side, and questions whose context spans minutes", async () => {
        const lines: TranscriptEntry[] = [
            { speaker: "Voice", startSec: 20.3, text: "We start with the Ada budget." },
            { speaker: "Other", startSec: 24.3, text: "Fine." },
            { speaker: "Voice", startSec: 60.3, text: "Ada again, the second part." },
            { speaker: "Other", startSec: 100.3, text: "Ada is late." },
            { speaker: "Voice", startSec: 150.3, text: "So Ada ships in March." },
            { speaker: "Other", startSec: 671.3, text: "Back to the plan." },
            { speaker: "Voice", startSec: 1500.273, text: "That was my decision." },
            { speaker: "Other", startSec: 1504.273, text: "Noted." },
            { speaker: "Voice", startSec: 3248.273, text: "Yes." },
            { speaker: "Other", startSec: 3249.273, text: "Right, and then we go on." },
            { speaker: "Voice", startSec: 3252.273, text: "Next topic." },
        ];
        const fx = await fixture([
            // Two one-instant ranges a second apart, each on its own line (the times are rounded, the lines are not).
            speakerRange("i1", 3248),
            speakerRange("i2", 3249, { label: "Other" }),
            // A speaker question whose context spans 43 minutes decides one range at one instant.
            speakerRange("i4", 1500),
            question("i3", {
                about: "speaker",
                fromSec: 671,
                toSec: 3231,
                choices: ["Alice Example", "Bob Example"],
                decides: ["i4"],
            }),
            // A word question over two minutes that decides nothing else: its own lines, cut to 30 s.
            question("i6", { fromSec: 20, toSec: 154 }),
        ]);
        for (const [items, speaker] of [
            [["i1"], "Bob Example"],
            [["i2"], "Alice Example"],
        ] as const) {
            await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "confirm", items: [...items], speaker },
                actor: relayer,
                reason: `Alice in chat: "that is ${speaker}"`,
            });
        }
        for (const [question, answer] of [
            ["i3", "Bob Example"],
            ["i6", "ADA"],
        ] as const) {
            await fx.journal.apply({
                meeting: fx.meeting.id,
                action: { kind: "answer", question, answer },
                actor: relayer,
                reason: `Alice in chat: "${answer}"`,
            });
        }
        const { journal } = requestJournal();
        const pending = personDoor(journal);

        await confirmRun(fx, ["i1", "i2", "i3", "i6"], pending, journal, { lines });

        const plays = new Map(
            (pending.posted[0]?.rows ?? []).map((row) => [
                row.id.split("/")[1],
                row.action?.kind === "play-meeting" ? { from: row.action.fromSec, to: row.action.toSec } : undefined,
            ])
        );
        expect(plays.get("i1")).toEqual({ from: 3248.273, to: 3249.273 });
        expect(plays.get("i2")).toEqual({ from: 3249.273, to: 3252.273 });
        expect(plays.get("i3")).toEqual({ from: 1500.273, to: 1504.273 });
        expect(plays.get("i6")?.from).toBe(20.3);
        expect(plays.get("i6")?.to).toBeCloseTo(20.3 + RELAYED_CLIP_MAX_SEC, 6);
        expect(
            [...plays.values()].every((play) => play !== undefined && play.to - play.from <= RELAYED_CLIP_MAX_SEC)
        ).toBe(true);

        // `meetings play --at --to` pads the line as a Moment of a range is padded, so a one-second line is heard with
        // what is around it.
        const record = fx.store.read(fx.meeting.id)!;
        const listen = meetingsConfigSchema.parse({}).global.playback.listen;
        const heard = planMoment({
            record,
            transcript: lines,
            listen,
            target: { kind: "range", fromSec: 3248.273, toSec: 3249.273 },
        });
        expect(heard.endSec - heard.startSec).toBeGreaterThan(5);
    });

    test("a quote keeps the user's words: a shell's backslashes before quote marks and backslashes go, once or several times", () => {
        const quote = (reason: string) => relayedQuote({ reason, action: { kind: "confirm", items: ["i1"] } });

        expect(quote('Alice in chat: "she said \\"Ada\\" twice"')).toBe('she said "Ada" twice');
        expect(quote('Alice in chat: "she said \\\\\\"Ada\\\\\\" twice"')).toBe('she said "Ada" twice');
        expect(quote('Alice in chat: "the folder is C:\\\\temp"')).toBe("the folder is C:\\temp");
        expect(quote('Alice said \\"keep it\\"')).toBe("keep it");
        // Outside quoted words nothing is unescaped: a reason without quote marks is shown as written.
        expect(quote("Alice said C:\\\\temp")).toBe("Alice said C:\\\\temp");
    });

    /** A meeting with one speaker range an agent confirmed from the user's words in chat, and its request family. */
    async function relayedRange() {
        const fx = await fixture([speakerRange("i7", 90, { toSec: 96 })]);
        await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i7"], speaker: "Bob Example" },
            actor: relayer,
            reason: 'Alice in chat: "that is \\"Bob\\""',
        });
        const entry = fx.journal.read(fx.meeting.id)[0]!;
        const family = relayedRequestId([{ meeting: fx.meeting, item: "i7", entry }]);
        return { fx, family, row: relayedRowId(fx.meeting.id, "i7", entry.token) };
    }

    /** The window an older build posted for that row: the shell's backslashes left in the quote, and no Play button. */
    function olderWindow(family: string, row: string): NoticeInput {
        return {
            kind: "notice",
            id: family,
            title: "Confirm the answer you gave: i7",
            reason: "An agent recorded this answer from what you said in chat.",
            rows: [{ id: row, title: "i7 · Bob Example", quote: 'that is \\"Bob\\"' }],
            buttons: { confirm: "Confirm as mine", decline: "Not now" },
        };
    }

    test("a rerun after the window timed out posts a new attempt with the rows this code renders", async () => {
        const { fx, family, row } = await relayedRange();
        const { journal, clock } = requestJournal();
        // An older build posted the window ten minutes ago. It timed out on screen, so the request still waits and no
        // worker shows it.
        clock.at = Date.now() - 10 * 60_000;
        await journal.postOnce({ input: olderWindow(family, row) });
        clock.at = Date.now();
        const door = personDoor(journal);

        const result = await confirmRun(fx, ["i7"], door, journal);

        const second = relayedAttemptId(family, 2);
        expect(door.posted.map((input) => input.id)).toEqual([second]);
        expect(journal.get(family)?.state).toBe("withdrawn");
        expect(journal.get(second)?.state).toBe("waiting");
        const shown = door.posted[0]?.rows?.[0];
        expect(shown?.quote).toBe('that is "Bob"');
        expect(shown?.action).toMatchObject({ kind: "play-meeting", fromSec: 90, toSec: 96 });
        expect(result.request).toBe(second);
        expect(result.instructions).toMatchObject({ stop: true, severity: "info" });
        expect(result.instructions?.text).toContain(
            `Request ${family} was still waiting, but no window showed it any more (its window timed out or never opened), so it was withdrawn.`
        );
        expect(result.instructions?.text).toContain(
            `A new confirmation window asks the user now whether this answer is theirs (request ${second}).`
        );
        expect(result.instructions?.text).not.toContain("Do not ask again");
        expect(fx.item("i7")?.decision?.actor).toEqual(relayer);
    });

    test("a request that ended without the user's answer does not block: the rerun posts the next attempt, and the run after reads that one", async () => {
        const { fx, family } = await relayedRange();
        const second = relayedAttemptId(family, 2);
        const ends: { name: string; end: (journal: RequestJournal) => Promise<unknown>; says: string }[] = [
            {
                name: "withdrawn by its caller",
                end: (journal) => journal.withdraw(family),
                says: `Request ${family} was withdrawn before the user answered it (Withdrawn by its caller.).`,
            },
            {
                name: "obsolete",
                end: (journal) => journal.settle(family, "obsolete", "The meeting was reopened."),
                says: `Request ${family} ended obsolete before the user answered it (The meeting was reopened.).`,
            },
            {
                name: "unreachable",
                end: (journal) => journal.settle(family, "unreachable", "no display"),
                says: `Request ${family} ended without the user's answer, because no window reached the user (no display).`,
            },
        ];

        for (const { name, end, says } of ends) {
            const { journal } = requestJournal();
            const door = personDoor(journal);
            await confirmRun(fx, ["i7"], door, journal);
            await end(journal);

            const again = await confirmRun(fx, ["i7"], door, journal);
            const after = await confirmRun(fx, ["i7"], door, journal);

            expect({ name, posted: door.posted.map((input) => input.id) }).toEqual({ name, posted: [family, second] });
            expect(again.instructions?.text).toContain(says);
            expect(again.instructions?.text).toContain(
                `A new confirmation window asks the user now whether this answer is theirs (request ${second}).`
            );
            expect(again.instructions?.text).not.toContain("Do not ask again");
            expect(after.request).toBe(second);
            expect(after.instructions?.text).toContain(
                `A confirmation window still asks the user whether this answer is theirs (request ${second}).`
            );
        }
    });

    test("after the user's Not now a rerun posts nothing, and asks again only when askAgain says the user asked for it", async () => {
        const { fx, family } = await relayedRange();
        const { journal } = requestJournal();
        const door = personDoor(journal);
        await confirmRun(fx, ["i7"], door, journal);
        await journal.settle(family, "declined", null, { via: "native" });

        const declined = await confirmRun(fx, ["i7"], door, journal);

        expect(door.posted).toHaveLength(1);
        expect(declined.request).toBe(family);
        expect(declined.instructions).toMatchObject({ stop: true, severity: "error" });
        expect(declined.instructions?.text).toContain(`The user answered Not now (request ${family}).`);
        expect(declined.instructions?.text).toContain(
            "Do not ask again for these answers unless the user tells you to."
        );
        expect(declined.instructions?.text).toContain(
            "When the user asks for the window again, run: again --ask-again"
        );

        const asked = await confirmRun(fx, ["i7"], door, journal, { askAgain: true });

        expect(door.posted.map((input) => input.id)).toEqual([family, relayedAttemptId(family, 2)]);
        expect(asked.instructions?.text).toContain(
            `The user answered Not now to request ${family} and then asked for the window again.`
        );
        // The rerun after this answer never repeats askAgain, so a second Not now stops the agent again.
        expect(asked.instructions?.text).not.toContain("--ask-again");
        expect(fx.item("i7")?.decision?.actor).toEqual(relayer);
    });

    test("a request waiting in a live window is not posted twice, unless it shows an older rendering: then it is withdrawn and posted again", async () => {
        const { fx, family, row } = await relayedRange();
        // A worker shows each window: it holds the request's claim, so a probe of the claim finds it presented.
        const presented = (journal: RequestJournal): RelayedRequests => ({
            ...journal,
            claim: async (id) => ({ claimed: false, view: journal.get(id)! }),
        });

        const current = requestJournal();
        current.clock.at = Date.now() - 5 * 60_000;
        const door = personDoor(current.journal);
        await confirmRun(fx, ["i7"], door, presented(current.journal));
        current.clock.at = Date.now();
        const same = await confirmRun(fx, ["i7"], door, presented(current.journal));

        expect(door.posted).toHaveLength(1);
        expect(current.journal.get(family)?.state).toBe("waiting");
        expect(same.instructions?.text).toContain(
            `A confirmation window still asks the user whether this answer is theirs (request ${family}).`
        );

        const older = requestJournal();
        older.clock.at = Date.now() - 5 * 60_000;
        await older.journal.postOnce({ input: olderWindow(family, row) });
        older.clock.at = Date.now();
        const replacing = personDoor(older.journal);
        const replaced = await confirmRun(fx, ["i7"], replacing, presented(older.journal));

        expect(replacing.posted.map((input) => input.id)).toEqual([relayedAttemptId(family, 2)]);
        expect(older.journal.get(family)?.state).toBe("withdrawn");
        expect(replacing.posted[0]?.rows?.[0]?.quote).toBe('that is "Bob"');
        expect(replaced.instructions?.text).toContain(
            `Request ${family} showed these answers as an older version of this command rendered them, so it was withdrawn.`
        );
        expect(RELAYED_WINDOW_START_MS).toBeLessThan(5 * 60_000);
    });

    test("the service names the user only for a done request with the row ticked and the agent's decision unchanged", async () => {
        const fx = await fixture([speakerRange("i7", 90, { toSec: 96 })]);
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i7"], speaker: "Bob Example" },
            actor: relayer,
        });
        const earlier = fx.journal.read(fx.meeting.id)[0];
        const row = relayedRowId(fx.meeting.id, "i7", entry!.token);
        const action = adoptionAction(earlier!, ["i7"]);
        const request = { id: "relayed:x", rows: [{ id: row, title: "i7" }], status: "done", picked: [row] };
        const ask = (overrides: Partial<Parameters<typeof relayedActor>[0]>) => () =>
            relayedActor({ request, meeting: fx.meeting.id, items: ["i7"], earlier, action, ...overrides });

        expect(ask({})()).toEqual({ kind: "request", request: "relayed:x", via: null, relayedBy: relayer });
        expect(ask({ request: { ...request, status: "pending" } })).toThrow("has not confirmed");
        expect(ask({ request: { ...request, picked: [] } })).toThrow("did not confirm i7");
        expect(ask({ action: { ...action, speaker: "Mallory" } as DecisionAction })).toThrow(
            "exactly what the agent decided"
        );
        expect(ask({ earlier: { ...earlier!, actor: person } })).toThrow("the agent's own entry");
        // A request of another family, or one whose row shows other words, never proves the user saw the decision.
        expect(ask({ request: { ...request, id: "custom:x" } })).toThrow("not a relay confirmation");
        expect(ask({ request: { ...request, rows: [{ id: row, title: "i7", quote: "something else" }] } })).toThrow(
            "did not show the relayed decision"
        );
    });

    test("PR 890 review: a relayed answer counts as shown only when its row shows the whole answer", async () => {
        const fx = await fixture([speakerRange("i7", 90, { toSec: 96 })]);
        const { entry } = await fx.journal.apply({
            meeting: fx.meeting.id,
            action: { kind: "confirm", items: ["i7"], speaker: "Bob Example" },
            actor: relayer,
        });
        const confirmed = fx.journal.read(fx.meeting.id)[0]!;
        const row = relayedRowId(fx.meeting.id, "i7", entry!.token);
        const ask = (answer: string, shown: { title: string; detail?: string }) => () => {
            const earlier = { ...confirmed, action: { kind: "answer" as const, question: "i7", answer } };
            const request = { id: "relayed:x", rows: [{ id: row, ...shown }], status: "done", picked: [row] };
            return relayedActor({
                request,
                meeting: fx.meeting.id,
                items: ["i7"],
                earlier,
                action: adoptionAction(earlier, ["i7"]),
            });
        };

        // A title at the length limit that leaves the answer out does not show it.
        expect(ask("Bob Example", { title: "x".repeat(200) })).toThrow("did not show the relayed decision");
        // A long label is cut, so the answer stays whole at the end of the title.
        const cut = relayedTitle("x".repeat(300), "Bob Example");
        expect(cut.length).toBeLessThanOrEqual(200);
        expect(ask("Bob Example", { title: cut })()).toMatchObject({ kind: "request" });
        // An answer longer than a title shows whole first in the detail line.
        const long = "Bob Example ".repeat(20).trim();
        expect(ask(long, { title: relayedTitle("Q1", long) })).toThrow("did not show the relayed decision");
        expect(ask(long, { title: relayedTitle("Q1", long), detail: `Answer: ${long} · Weekly sync` })()).toMatchObject(
            { kind: "request" }
        );
    });
});

describe("w_ze1rnjjm: a question whose lines got a confirmed name since it was asked", () => {
    const asked = "2026-11-09T16:00:00.000Z";
    const speakerQuestion = (id: string, extra: Record<string, unknown> = {}) =>
        question(id, {
            about: "speaker",
            heard: undefined,
            choices: ["Alice Example", "Bob Example"],
            decides: ["i1", "i2"],
            suggestedAt: asked,
            ...extra,
        });
    const cli = { kind: "cli" } as const;
    const setup = (extra: Record<string, unknown> = {}) =>
        fixture([speakerRange("i1", 50), speakerRange("i2", 52), speakerQuestion("i3", extra)]);
    const open = async (fx: Awaited<ReturnType<typeof setup>>) => {
        const { openQuestions } = await import("./questions");
        return openQuestions(fx.store.read(fx.meeting.id)!).map((item) => item.id);
    };
    const confirm = (fx: Awaited<ReturnType<typeof setup>>, items: string[], speaker = "Bob Example") =>
        fx.journal.apply({ meeting: fx.meeting.id, actor: cli, action: { kind: "confirm", items, speaker } });

    test("it is left out once every line is named, takes no answer, and an undo brings it back", async () => {
        const fx = await setup();
        await confirm(fx, ["i1"]);
        expect(await open(fx)).toEqual(["i3"]);
        const { entry } = await confirm(fx, ["i2"]);
        expect(await open(fx)).toEqual([]);
        const { reviewRows } = await import("./review-rows");
        const rows = () => reviewRows(fx.store.read(fx.meeting.id)!, { minPriority: 0 }).rows.map((row) => row.id);
        expect(rows()).not.toContain("i3");

        const answer = await fx.journal.apply({
            meeting: fx.meeting.id,
            actor: cli,
            action: { kind: "answer", question: "i3", answer: "Alice Example" },
        });
        expect(answer.skipped).toEqual([
            { id: "i3", reason: "the lines of Q1 already have a confirmed name: Bob Example", needs: "nothing" },
        ]);
        expect(fx.item("i1")).toMatchObject({ speaker: "Bob Example" });
        // Nothing is stored on the question.
        expect(fx.item("i3")).toMatchObject({ status: "suggested" });

        await fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: cli });
        expect(await open(fx)).toEqual(["i3"]);
        expect(rows()).toContain("i3");
    });

    test("a confirmed range of the same label over the line names it; another label at that second does not", async () => {
        const named = { status: "confirmed", decidedAt: now, speaker: "Bob Example" };
        const wide = await fixture([
            speakerRange("i1", 50),
            speakerRange("i2", 40, { ...named, toSec: 60 }),
            speakerQuestion("i3", { decides: ["i1"] }),
        ]);
        expect(await open(wide)).toEqual([]);
        const overlap = await fixture([
            speakerRange("i1", 50),
            speakerRange("i2", 40, { ...named, toSec: 60, label: "Other" }),
            speakerQuestion("i3", { decides: ["i1"] }),
        ]);
        expect(await open(overlap)).toEqual(["i3"]);
    });

    test("a doubt about the named person, a question asked after the name and one without lines stay open", async () => {
        for (const extra of [
            { evidence: { reason: "not-the-seat-person", seatPerson: "Bob Example" } },
            { suggestedAt: "2026-11-09T19:00:00.000Z" },
            { decides: [] },
        ]) {
            const fx = await setup(extra);
            await confirm(fx, ["i1", "i2"]);
            expect(await open(fx)).toEqual(["i3"]);
        }
    });

    test("an answer can still be replaced after its lines were named", async () => {
        const fx = await setup();
        const answer = (text: string, replaces?: string) =>
            fx.journal.apply({
                meeting: fx.meeting.id,
                actor: cli,
                action: { kind: "answer", question: "i3", answer: text, ...(replaces ? { replaces } : {}) },
            });
        const first = await answer("Bob Example");
        const second = await answer("Alice Example", first.entry!.token);
        expect(second.skipped).toEqual([]);
        expect(fx.item("i1")).toMatchObject({ speaker: "Alice Example", status: "confirmed" });
    });

    test("suggest asks no new question for a line with a confirmed name, except a doubt about that person", async () => {
        const { suggestItems } = await import("./suggest");
        const guess = { speaker: "Alice Example", confidence: 0.3, evidence: { reviewOnly: true } };
        const run = (named: boolean, evidence: Record<string, unknown>) => {
            const record = meetingRecord("2026-11-09_1700_x", {
                participants: [
                    { name: "Alice Example", from: ["hand"] },
                    { name: "Bob Example", from: ["hand"] },
                ],
                items: [
                    ...(named
                        ? [speakerRange("i1", 50, { status: "confirmed", decidedAt: now, speaker: "Bob Example" })]
                        : []),
                    speakerRange("i2", 50, { ...guess, evidence }),
                ],
            });
            return suggestItems({
                record,
                meeting: {
                    sourceMeetingId: "fixture",
                    title: "",
                    start: now,
                    folders: [],
                    speakers: [],
                    participants: record.participants,
                    transcript: [{ startSec: 50, speaker: "Voice", text: "We will prepare the design document." }],
                },
                rules: [],
                dictionary: { entries: [], abbrExpansion: "every" },
                sourceWords: [],
                minPriority: 0,
                now,
            }).flatMap((item) => (item.kind === "question" ? [item.decides] : []));
        };
        const doubt = { reason: "not-the-seat-person", seatPerson: "Bob Example", strangerStretch: 1 };
        expect(run(false, { reviewOnly: true })).toEqual([["i2"]]);
        expect(run(true, { reviewOnly: true })).toEqual([]);
        expect(run(true, doubt)).toEqual([["i2"]]);
    });
});

test("several voices in one line cut it where the recorder's channels change over", async () => {
    const [call, room] = [
        "ano přesně takhle jsme to chtěli.",
        "dobře tak já to potom pošlu všem kolegům do konce týdne",
    ];
    const fx = await fixture([question("i1", { about: "speaker", heard: undefined, fromSec: 0, toSec: 16 })]);
    await new DecisionJournal({
        store: fx.store,
        now: () => new Date(now),
        split: {
            transcript: async () => [{ speaker: "Voice", startSec: 0, text: `${call} ${room}` }],
            micShare: async () => (fromSec) => (fromSec >= 11 ? 0.95 : 0.05),
            segments: async () => [
                { channel: "system", startSec: 0, endSec: 10, text: call },
                { channel: "mic", startSec: 11, endSec: 16, text: room },
            ],
        },
    }).apply({ meeting: fx.meeting.id, actor: { kind: "cli" }, action: { kind: "split", question: "i1" } });

    const parts = fx.store.read(fx.meeting.id)!.items.filter((item) => item.kind === "question" && item.id !== "i1");
    expect(parts.map((part) => part.evidence?.lineTurn)).toMatchObject([{ fromWord: 0 }, { fromWord: 6 }]);
});

describe("w_3cqkmbbf: an answer to a speaker question without a line names what the person heard", () => {
    const lines: TranscriptEntry[] = [
        { speaker: "Voice", startSec: 0, text: "A long opening line." },
        { speaker: "Voice", startSec: 20, text: "First." },
        { speaker: "Other", startSec: 24, text: "Second." },
        { speaker: "Voice", startSec: 30, text: "After the stretch." },
    ];
    const setup = async (extra: Record<string, unknown>, transcript: TranscriptEntry[] = lines) => {
        const fx = await fixture([
            question("i1", { about: "speaker", heard: undefined, choices: ["Alice Example", "Bob Example"], ...extra }),
        ]);
        const journal = new DecisionJournal({
            store: fx.store,
            now: () => new Date(now),
            split: {
                transcript: async () => transcript,
            },
        });
        const answer = (text = "Bob Example") =>
            journal.apply({
                meeting: fx.meeting.id,
                actor: { kind: "cli" },
                action: { kind: "answer", question: "i1", answer: text },
            });
        const named = () =>
            fx.store
                .read(fx.meeting.id)!
                .items.flatMap((item) =>
                    item.kind === "speaker-range" ? [[item.label, item.fromSec, item.speaker, item.status]] : []
                );
        return { ...fx, journal, answer, named };
    };

    test("the lines that start in its stretch get the name, and Undo removes them", async () => {
        const fx = await setup({ fromSec: 20, toSec: 30 });
        const { entry } = await fx.answer();
        // The line at 30 s begins where the stretch ends, so nobody heard it.
        expect(fx.named()).toEqual([
            ["Voice", 20, "Bob Example", "confirmed"],
            ["Other", 24, "Bob Example", "confirmed"],
        ]);
        await fx.journal.revert({ meeting: fx.meeting.id, token: entry!.token, actor: { kind: "cli" } });
        expect(fx.named()).toEqual([]);
        expect(fx.item("i1")).toMatchObject({ status: "suggested", decides: [] });
    });

    test("a stretch inside a line names the running line, and one that begins just after a line starts keeps it", async () => {
        const inside = await setup({ fromSec: 8, toSec: 12 });
        await inside.answer();
        expect(inside.named()).toEqual([["Voice", 0, "Bob Example", "confirmed"]]);
        const near = await setup({ fromSec: 20.4, toSec: 26 });
        await near.answer();
        expect(near.named().map(([, fromSec]) => fromSec)).toEqual([20, 24]);
    });

    test("spot-check and long-stretch questions still name only the line running at their start", async () => {
        for (const group of ["spot-check", "long-stretch"]) {
            const fx = await setup({ group, fromSec: 20, toSec: 30 });
            await fx.answer();
            expect(fx.named()).toEqual([["Voice", 20, "Bob Example", "confirmed"]]);
        }
    });

    test("without a transcript, a line there, or one line at that moment the answer is refused and the question stays open", async () => {
        const cases = [
            { fx: await setup({ fromSec: 90, toSec: 95 }), says: "no transcript line is spoken from 01:30 to 01:35" },
            { fx: await setup({ fromSec: 20, toSec: 30 }, []), says: "no transcript line is spoken" },
            {
                fx: await setup({ fromSec: 20, toSec: 20 }, [...lines, { ...lines[1]!, speaker: "Other" }]),
                says: "2 lines start at 00:20",
            },
        ];

        for (const { fx, says } of cases) {
            const { entry, skipped } = await fx.answer();
            expect(entry).toBeUndefined();
            expect(skipped).toEqual([{ id: "i1", reason: expect.stringContaining(says), needs: "listen" }]);
            expect(fx.item("i1")).toMatchObject({ status: "suggested", decides: [] });
            expect(fx.named()).toEqual([]);
        }

        const plain = await fixture([question("i1", { about: "speaker", heard: undefined })]);
        const { skipped } = await plain.journal.apply({
            meeting: plain.meeting.id,
            actor: { kind: "cli" },
            action: { kind: "answer", question: "i1", answer: "ADA" },
        });
        expect(skipped[0]?.reason).toContain("no readable transcript");
    });

    test("none of these names nobody, so it needs no line", async () => {
        const fx = await setup({ fromSec: 90, toSec: 95 });
        await fx.answer("none of these");
        expect(fx.item("i1")).toMatchObject({ status: "confirmed" });
        expect(fx.named()).toEqual([]);
    });
});

describe("one question for a voice of several meetings", () => {
    /** One store with a meeting for each voice. Voices with the same vector are one person. */
    async function setup(
        voices: Array<{ title: string; minutes: number; vector?: number[]; clean?: boolean; project?: string }>
    ) {
        const { KeptDetections } = await import("./engine/diarization/KeptDetections");
        const { settleSharedVoices } = await import("./shared-voices/settle");
        const { requestAfterDecision } = await import("./engine-jobs/request");
        const { EngineJobStore } = await import("./engine-jobs/store");
        const storage = new Storage(`meetings-shared-${process.pid}-${++stores}`);
        const store = new MeetingStore(storage);
        const config = new MeetingsConfigStore(storage);
        const jobs = new EngineJobStore({ dir: join(store.root, "jobs") });
        const kept = new Map<string, { vector: number[]; seconds: number }>();
        const ids: string[] = [];
        for (const { title, minutes, vector = [1, 0], clean = false, project } of voices) {
            const evidence = {
                voiceGroup: `voice-of-${title}`,
                seat: "call",
                witnesses: { state: "neither", people: "seats", shownAs: "Person 1" },
            };
            const { meeting } = await fixture(
                [
                    speakerRange("i1", 0, { evidence: { ...evidence, endSec: minutes * 60 } }),
                    question("i2", {
                        about: "speaker",
                        heard: undefined,
                        fromSec: 0,
                        toSec: 5,
                        question: "Who is Person 1?",
                        choices: ["Alice Example", "Bob Example"],
                        decides: ["i1"],
                        evidence: { ...evidence, ...(clean ? { cleanWindow: true } : {}) },
                    }),
                ],
                {},
                { title, ...(project ? { project } : {}) },
                store
            );
            kept.set(store.folder(meeting.id), { vector, seconds: minutes * 60 });
            ids.push(meeting.id);
        }

        const spy = spyOn(KeptDetections, "of").mockImplementation((folder) => {
            const voice = kept.get(folder);
            const heard = {
                encoder: "fixture-model",
                seat: "call" as const,
                turns: voice ? [{ group: "g1", fromSec: 0, toSec: voice.seconds }] : [],
                voices: voice ? [{ group: "g1", ...voice }] : [],
            };
            return Object.assign(Object.create(KeptDetections.prototype), { heard: async () => [heard] });
        });
        openRestores.push(() => spy.mockRestore());
        const journal = new DecisionJournal({
            store,
            now: () => new Date(now),
            split: { transcript: async () => [{ speaker: "Voice", startSec: 0, text: "A fixture line." }] },
        });
        const asked = (id: string) => store.read(id)!.items.find((item) => item.id === "i2") as QuestionItem;
        return {
            store,
            config,
            jobs,
            ids,
            asked,
            settle: async (inUse = false) =>
                settleSharedVoices({ store, config: await config.read(), inUse: () => inUse }),
            states: () => ids.map((id) => asked(id).status),
            queued: () => jobs.list({ active: true }).filter((job) => job.trigger === "voices"),
            decide: async (meeting: string, action: DecisionAction) => {
                const { entry } = await journal.apply({ meeting, actor: { kind: "window" }, action });
                await requestAfterDecision(store, entry, { config, jobs, launch: false });
                return entry!;
            },
            revert: async (meeting: string, token: string) => {
                const { entry } = await journal.revert({ meeting, token, actor: { kind: "window" } });
                await requestAfterDecision(store, entry, { config, jobs, launch: false });
            },
        };
    }

    test("the meeting with the most speech asks for all, the others wait and say where, and a second look changes nothing", async () => {
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
            { title: "Wed", minutes: 8 },
            { title: "Thu", minutes: 9, vector: [0, 1] },
        ]);
        const [mon, tue, wed, thu] = fx.ids as [string, string, string, string];
        const before = fx.store.read(thu)!;
        expect((await fx.settle()).sort()).toEqual([mon, tue, wed].sort());
        expect(fx.states()).toEqual(["rejected", "suggested", "rejected", "suggested"]);
        expect(fx.asked(tue).question).toBe("This voice speaks in 3 meetings, 42 minutes in all. Who is Person 1?");
        expect(fx.asked(mon).evidence).toMatchObject({
            retired: "asked-in-another-meeting",
            sharedVoice: { askedIn: { meeting: tue, question: "i2" } },
        });
        expect(fx.store.read(thu)).toEqual(before);
        const { voiceReports } = await import("./engine/words/report");
        expect(voiceReports(fx.store.read(mon)!)[0]).toMatchObject({
            shownAs: "Person 1",
            askedIn: { meeting: tue, question: "i2" },
        });
        expect(await fx.settle()).toEqual([]);
        // Speech that comes later does not move the question.
        await fx.store.update(tue, { command: "test", change: "shorter" }, (draft) => {
            const range = draft.items.find((item) => item.id === "i1")!;
            range.evidence = { ...range.evidence, endSec: 1700 };
        });
        await fx.settle();
        expect(fx.states()).toEqual(["rejected", "suggested", "rejected", "suggested"]);
    });

    test("a clean clip asks before a longer voice, because its answer can teach a sample", async () => {
        const fx = await setup([
            { title: "Mon", minutes: 30 },
            { title: "Tue", minutes: 4, clean: true },
        ]);
        await fx.settle();
        expect(fx.states()).toEqual(["rejected", "suggested"]);
    });

    test("a question that somebody may be looking at stays open, and the setting `each` gives every meeting its own back", async () => {
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
        ]);
        await fx.settle(true);
        expect(fx.states()).toEqual(["suggested", "suggested"]);
        await fx.settle();
        expect(fx.states()).toEqual(["rejected", "suggested"]);
        await fx.config.update((raw) => {
            raw.meetings = { voices: { unknown: "each" } };
        });
        await fx.settle();
        expect(fx.states()).toEqual(["suggested", "suggested"]);
        for (const id of fx.ids) {
            expect(fx.asked(id).question).toBe("Who is Person 1?");
            expect(fx.asked(id).evidence?.sharedVoice).toBeUndefined();
        }
    });

    test("a skip and `none of these` both let the next meeting ask", async () => {
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
            { title: "Wed", minutes: 8 },
        ]);
        const [mon, tue, wed] = fx.ids as [string, string, string];
        await fx.settle();
        await fx.decide(tue, { kind: "skip", question: "i2" });
        expect([fx.asked(mon).status, fx.asked(wed).status]).toEqual(["rejected", "suggested"]);
        await fx.decide(wed, { kind: "answer", question: "i2", answer: "none of these" });
        expect(fx.asked(mon)).toMatchObject({
            status: "suggested",
            question: "This voice speaks in 3 meetings, 42 minutes in all. Who is Person 1?",
        });
        expect(fx.queued()).toEqual([]);
        await fx.settle();
        expect(fx.asked(mon).status).toBe("suggested");
    });

    describe("the queue of every meeting", () => {
        const voices = [
            { title: "Mon", minutes: 4, project: "Harbour" },
            { title: "Tue", minutes: 30 },
            { title: "Wed", minutes: 8 },
            { title: "Thu", minutes: 9, vector: [0, 1], project: "Harbour" },
        ];

        test("a voice of three meetings is one question that counts the lines of all three, a copy is left out, and nothing is written", async () => {
            const { store, ids, settle } = await setup([...voices, { title: "Copy", minutes: 40 }]);
            const [mon, tue, wed, thu, copy] = ids as [string, string, string, string, string];
            await store.update(copy, { command: "test", change: "a copy" }, (draft) => {
                draft.voiceRootMeeting = tue;
            });
            const before = ids.map((id) => store.read(id));
            const queue = await questionQueue({ store });
            expect(ids.map((id) => store.read(id))).toEqual(before);
            expect(queue.total).toEqual({ questions: 2, settles: 4, meetings: 4 });
            expect(queue.questions.map((one) => [one.key, one.settles, one.meetings.map((at) => at.meeting)])).toEqual([
                [`${tue}/i2`, 3, [tue, mon, wed]],
                [`${thu}/i2`, 1, [thu]],
            ]);
            expect(questionQueueSchema.parse(queue)).toEqual(queue);
            // Two meetings of one title differ by their day.
            expect(queue.questions[0]!.meetings.map((at) => at.start)).toEqual(
                [tue, mon, wed].map((id) => store.read(id)!.start)
            );
            expect(queue.questions[0]!.start).toBe(store.read(tue)!.start);
            // The same queue after the look that lets one meeting ask for all.
            await settle();
            const settled = await questionQueue({ store });
            expect(settled.questions.map(({ key, settles }) => [key, settles])).toEqual([
                [`${tue}/i2`, 3],
                [`${thu}/i2`, 1],
            ]);
        });

        test("a project gets each question whose answer reaches one of its meetings, and an unknown project is named", async () => {
            const { store, ids } = await setup(voices);
            const queue = await questionQueue({ store, project: "Harbour", limit: 1 });
            // The question is asked in a meeting without a project, and its answer reaches one of Harbour.
            expect(queue.questions.map(({ meeting }) => meeting)).toEqual([ids[1]!]);
            expect(queue.total.questions).toBe(2);
            await expect(questionQueue({ store, project: "Quay" })).rejects.toMatchObject({
                code: "no-project-meetings",
                message: 'No meeting has the project "Quay". Projects with meetings: Harbour.',
            });
        });

        /** A decider that says what the script says, and keeps what it was asked and told. */
        async function run(
            fx: { store: MeetingStore; config: MeetingsConfigStore },
            script: ListenOutcome[],
            options: { authority?: QuestionDecider["authority"]; caller?: DecisionActor } = {}
        ) {
            const asked: string[] = [];
            const told: string[] = [];
            const waits: string[] = [];
            const authority = options.authority ?? "agent";
            const decider: QuestionDecider = {
                id: "fake",
                authority,
                answers: async ({ meeting }) => ({
                    ask: async ({ label, position, total }) => {
                        asked.push(`${meeting.title} ${label} ${position}/${total}`);
                        return script.shift() ?? "stop";
                    },
                    confirmLeave: async () => true,
                    note: (note) => {
                        told.push(`${meeting.title} ${note.kind}`);
                    },
                }),
            };
            const client = new InProcessMeetingsClient({
                hello: { role: authority === "person" ? "listen" : "agent", protocol: MEETINGS_PROTOCOL },
                deps: { store: () => fx.store, config: () => fx.config.read(), ledger: () => {} },
            });
            const result = await answerQueue({
                store: fx.store,
                settings: await fx.config.read(),
                decider,
                client,
                caller: options.caller ?? { kind: "cli" },
                endWait: async (meeting) => {
                    waits.push(meeting);
                },
            });
            return { result, asked, told, waits };
        }

        test("a fake decider empties the queue, and each of its answers is an agent's, also when a person started it", async () => {
            const fx = await setup(voices);
            const [mon, tue, , thu] = fx.ids as [string, string, string, string];
            const { result, asked, waits } = await run(fx, [{ answer: "Alice Example" }, { answer: "Bob Example" }]);
            expect(asked).toEqual(["Tue Q1 1/2", "Thu Q1 2/2"]);
            expect(result).toMatchObject({ reason: "done", decided: 2, skipped: 0, meetings: [tue, thu] });
            expect(waits).toEqual([tue, thu]);
            expect([fx.asked(tue), fx.asked(thu)].map(({ status, answer }) => [status, answer])).toEqual([
                ["confirmed", "Alice Example"],
                ["confirmed", "Bob Example"],
            ]);
            expect([tue, thu].map((id) => isPersonActor(actorOf(fx.asked(id)).kind))).toEqual([false, false]);
            // The other meetings of the voice keep their question until the engine compared the voice again.
            expect(fx.asked(mon).status).toBe("suggested");
        });

        test("back on a question undoes the answer before it in the other meeting and asks that one again", async () => {
            const fx = await setup(voices);
            const [, tue, , thu] = fx.ids as [string, string, string, string];
            const { result, asked, told } = await run(fx, [
                { answer: "Alice Example" },
                "back",
                { answer: "Bob Example" },
                "stop",
            ]);
            expect(asked).toEqual(["Tue Q1 1/2", "Thu Q1 2/2", "Tue Q1 1/2", "Thu Q1 2/2"]);
            expect(told).toEqual(["Tue decided", "Tue undone", "Tue decided"]);
            expect(result).toMatchObject({ reason: "stopped", decided: 1, meetings: [tue] });
            expect(fx.asked(tue).answer).toBe("Bob Example");
            expect(fx.asked(thu).status).toBe("suggested");
        });

        test("an answer that someone decided again since stays, and the next back goes past it", async () => {
            const fx = await setup(voices);
            const [, tue] = fx.ids as [string, string];
            const steps: ListenOutcome[] = [{ answer: "Alice Example" }];
            const read = steps.shift.bind(steps);
            let turn = 0;
            steps.shift = () => {
                turn += 1;
                return turn === 1 ? read() : "back";
            };
            const answered = spyOn(DecisionJournal.prototype, "revert").mockImplementation(() =>
                Promise.reject(new MeetingsConflictError("item-changed", "decided again"))
            );
            openRestores.push(() => answered.mockRestore());
            const { result, told } = await run(fx, steps);
            expect(told).toEqual(["Tue decided", "Tue not-undone"]);
            expect(result).toMatchObject({ reason: "stopped", decided: 1, meetings: [tue] });
            expect(fx.asked(tue).answer).toBe("Alice Example");
        });

        test("back past an answer that stays keeps that answer in the run's result", async () => {
            const fx = await setup([...voices, { title: "Fri", minutes: 10, vector: [-1, 0] }]);
            const ids = fx.ids;
            const thu = ids[3]!;
            const revert = DecisionJournal.prototype.revert;
            const refused = spyOn(DecisionJournal.prototype, "revert").mockImplementation(function (
                this: DecisionJournal,
                options
            ) {
                return options.meeting === thu
                    ? Promise.reject(new MeetingsConflictError("item-changed", "decided again"))
                    : revert.call(this, options);
            });
            openRestores.push(() => refused.mockRestore());
            const { result, told } = await run(fx, [
                { answer: "Alice Example" },
                { answer: "Bob Example" },
                "back",
                "back",
                "stop",
            ]);
            expect(told.filter((note) => !note.endsWith("decided"))).toEqual(["Thu not-undone", "Tue undone"]);
            expect(result).toMatchObject({ decided: 1, meetings: [thu] });
        });

        test("a range of many lines settles that many, read from the record's copy of its source", async () => {
            const { store, ids } = await setup([{ title: "Tue", minutes: 30 }]);
            const [tue] = ids as [string];
            await store.update(tue, { command: "test", change: "three lines" }, (draft) => {
                const range = draft.items.find((item) => item.id === "i1");
                if (range?.kind === "speaker-range") {
                    range.toSec = 20;
                }
                draft.sources.fixture = { meetingId: "planning" };
            });
            const ref = { sourceId: "fixture", sourceMeetingId: "planning" };
            saveSourceCopy(store.folder(tue), "meeting", ref, {
                sourceMeetingId: "planning",
                title: "Tue",
                start: now,
                participants: [],
                speakers: [],
                folders: [],
                transcript: [0, 10, 20].map((startSec) => ({ startSec, speaker: "Voice", text: "A line." })),
            });
            const queue = await questionQueue({ store });
            expect(queue.total.settles).toBe(3);
            expect(queue.questions[0]!.meetings[0]!.items).toBe(3);
        });

        test("an agent cannot answer as the person: nothing is asked and nothing is saved", async () => {
            const fx = await setup(voices);
            const before = fx.ids.map((id) => fx.store.read(id));
            const script: ListenOutcome[] = [{ answer: "Alice Example" }];
            const agent: DecisionActor = { kind: "agent", harness: "fixture", session: "one" };
            await expect(run(fx, script, { authority: "person", caller: agent })).rejects.toThrow(
                "Only a person can say what they heard"
            );
            expect(script).toHaveLength(1);
            expect(fx.ids.map((id) => fx.store.read(id))).toEqual(before);
            await run(fx, script, { authority: "person" });
            expect(actorOf(fx.asked(fx.ids[1]!))).toEqual({ kind: "listen" });
        });
    });

    test("an answer sends the other meetings to compare the voice again, and Undo takes it back", async () => {
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
        ]);
        const [mon, tue] = fx.ids as [string, string];
        await fx.settle();
        const { token } = await fx.decide(tue, { kind: "answer", question: "i2", answer: "Alice Example" });
        const answer = () => sharedVoiceOf(fx.asked(mon))?.askedIn?.answer;
        expect(fx.asked(mon).status).toBe("rejected");
        expect(answer()).toBe("Alice Example");
        expect(fx.queued()).toMatchObject([
            { meeting: mon, reason: "The question about a voice of this meeting was answered in another one." },
        ]);
        // The end of another run does not open it: the run of this meeting decides.
        await fx.settle();
        expect(answer()).toBe("Alice Example");

        const [job] = fx.queued();
        await fx.jobs.change(job!.id, { set: { state: "done", endedAt: now } });
        await fx.revert(tue, token);
        expect(fx.states()).toEqual(["rejected", "suggested"]);
        expect(answer()).toBeUndefined();
        expect(fx.queued()).toMatchObject([{ meeting: mon }]);
    });

    test("a new recording whose facts name a voice sends the older meetings with that voice to compare it again", async () => {
        const { keepHeardVoices, longVoicesOf } = await import("./engine/learning/whole-voices");
        const { requestForNamedVoices } = await import("./engine-jobs/request");
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 9, vector: [0, 1] },
            { title: "Wed", minutes: 8 },
            { title: "Thu", minutes: 10 },
        ]);
        const [mon, , wed, thu] = fx.ids as [string, string, string, string];
        // Wednesday shows the name already, so a run would change nothing there.
        await fx.store.update(wed, { command: "test", change: "a guess" }, (draft) => {
            Object.assign(draft.items.find((item) => item.id === "i1")!, { speaker: "Alice Example" });
        });
        const options = { config: fx.config, jobs: fx.jobs, launch: false } as const;
        await requestForNamedVoices(fx.store, thu, options);
        expect(fx.queued()).toEqual([]);

        const record = fx.store.read(thu)!;
        keepHeardVoices({
            store: fx.store,
            record,
            config: await fx.config.read(),
            heard: longVoicesOf({
                voices: [
                    {
                        group: "voice-a",
                        vector: [1, 0],
                        seconds: 600,
                        seat: "call",
                        track: "source-call",
                        model: "encoder:fixture-model",
                        sourceSha: "c".repeat(64),
                    },
                ],
                hearings: [{ index: 0, fromSec: 0, toSec: 5, main: { group: "voice-a", share: 0.8, seconds: 4 } }],
                transcript: [{ speaker: "Voice", startSec: 0 }],
                witnessed: {
                    record,
                    voices: [{ voice: "voice-a", person: "Alice Example", witnesses: ["one-speaker"] }],
                },
            }),
        });
        await requestForNamedVoices(fx.store, thu, options);
        expect(fx.queued()).toMatchObject([
            { meeting: mon, reason: "Another meeting shows who a voice of this meeting is." },
        ]);

        // The run after a recording asks for it. No other run does, so two meetings never start each other in turn.
        const { runGuess } = await import("./engine-jobs/guess");
        const { EngineJobStore } = await import("./engine-jobs/store");
        const run = (trigger: "recording-end" | "agent") =>
            runGuess({
                store: fx.store,
                meeting: thu,
                trigger,
                signal: new AbortController().signal,
                tell: () => undefined,
                own: async () => ({ lines: true, notes: [] }),
                suggest: async () => ({
                    fresh: [],
                    retired: [],
                    warnings: [],
                    deviceOffers: [],
                    mode: { command: "finish", mode: "automatic", from: "default" },
                }),
            });
        const asked = () => new EngineJobStore().list({ meeting: mon, active: true });
        await run("agent");
        expect(asked()).toEqual([]);
        await run("recording-end");
        expect(asked()).toMatchObject([{ trigger: "voices" }]);
    });

    test("a comparison whose job could not be added is owed until a later decision queues it", async () => {
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
            { title: "Wed", minutes: 8, vector: [0, 1] },
        ]);
        const [mon, tue, wed] = fx.ids as [string, string, string];
        await fx.settle();
        const request = spyOn(fx.jobs, "request").mockRejectedValueOnce(new Error("the disk is full"));
        openRestores.push(() => request.mockRestore());
        await fx.decide(tue, { kind: "answer", question: "i2", answer: "Alice Example" });
        expect(fx.queued()).toEqual([]);
        await fx.decide(wed, { kind: "skip", question: "i2" });
        expect(fx.queued()).toMatchObject([{ meeting: mon }]);
    });

    test("a meeting is owed its comparison before a later record can fail", async () => {
        const { VoiceRounds } = await import("./engine-jobs/voice-round");
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
            { title: "Wed", minutes: 8 },
        ]);
        const [mon, tue, wed] = fx.ids as [string, string, string];
        await fx.settle();
        const update = fx.store.update.bind(fx.store);
        const full = spyOn(fx.store, "update").mockImplementation((id, meta, change) =>
            id === mon && meta.change === "one question for a voice of several meetings"
                ? Promise.reject(new Error("the disk is full"))
                : update(id, meta, change)
        );
        openRestores.push(() => full.mockRestore());
        await fx.decide(tue, { kind: "answer", question: "i2", answer: "Alice Example" });
        expect(new VoiceRounds().owed()).toContain(wed);
    });

    test("a pair that is told apart while a settlement writes gets no waiting link", async () => {
        const { VoicesApart } = await import("./shared-voices/apart");
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
        ]);
        const [mon, tue] = fx.ids as [string, string];
        const update = fx.store.update.bind(fx.store);
        const told = spyOn(fx.store, "update").mockImplementation(async (id, meta, change) => {
            if (id === tue) {
                await new VoicesApart(fx.store.root).set(
                    { meeting: mon, voice: "voice-of-Mon", atSec: 0 },
                    [{ meeting: tue, voice: "voice-of-Tue", atSec: 0 }],
                    true
                );
            }

            return update(id, meta, change);
        });
        openRestores.push(() => told.mockRestore());
        await fx.settle();
        expect(fx.asked(mon).status).toBe("suggested");
    });

    test("a question that was skipped after the plan was made gets nobody to wait for it", async () => {
        const { KeptDetections } = await import("./engine/diarization/KeptDetections");
        const { settleSharedVoices } = await import("./shared-voices/settle");
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
        ]);
        const [mon, tue] = fx.ids as [string, string];
        let skipped = false;
        await settleSharedVoices({
            store: fx.store,
            config: await fx.config.read(),
            kept: async (record) => {
                if (!skipped) {
                    skipped = true;
                    await fx.decide(tue, { kind: "skip", question: "i2" });
                }

                return KeptDetections.of(fx.store.folder(record.id)).heard();
            },
        });
        expect(fx.asked(mon).status).toBe("suggested");
    });

    test("where no run comes by itself, the next meeting asks after an answer", async () => {
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
        ]);
        await fx.config.update((raw) => {
            raw.global = { engine: { otherMeetings: "off" } };
        });
        const [mon, tue] = fx.ids as [string, string];
        await fx.settle();
        await fx.decide(tue, { kind: "answer", question: "i2", answer: "Alice Example" });
        expect(fx.asked(mon).status).toBe("suggested");
        expect(fx.queued()).toEqual([]);
    });

    /** Two or three meetings where Tue asked and was answered, and it keeps a line that nobody named. */
    async function answeredAsker(titles: Array<"Mon" | "Wed"> = ["Mon"]) {
        const minutes = { Mon: 4, Wed: 8 };
        const fx = await setup([
            { title: "Tue", minutes: 30 },
            ...titles.map((title) => ({ title, minutes: minutes[title], project: title })),
        ]);
        const [tue] = fx.ids as [string];
        await fx.store.update(tue, { command: "test", change: "a second line" }, (draft) => {
            const range = draft.items.find((item) => item.id === "i1")!;
            draft.items.push({ ...structuredClone(range), id: "i3" });
        });
        await fx.settle();
        await fx.decide(tue, { kind: "answer", question: "i2", answer: "Alice Example" });
        for (const job of fx.queued()) {
            await fx.jobs.change(job.id, { set: { state: "done", endedAt: now } });
        }

        const { tellApart } = await import("./shared-voices/report");
        const apart = async (options: { from?: string[]; undo?: boolean } = {}) =>
            tellApart({
                store: fx.store,
                config: await fx.config.read(),
                jobs: fx.jobs,
                voice: "voice-of-Mon",
                ...options,
            });
        const queued = () => fx.queued().map(({ meeting, reason }) => ({ meeting, reason }));
        return { ...fx, apart, queued };
    }

    const TOLD_APART = "A person said that a voice of this meeting is not the one of another meeting.";

    test("a voice told apart from the answered asker runs again, alone as it is, and stays owed until a job holds it", async () => {
        const { VoiceRounds } = await import("./engine-jobs/voice-round");
        const fx = await answeredAsker();
        const [, mon] = fx.ids as [string, string];
        const request = spyOn(fx.jobs, "request").mockRejectedValueOnce(new Error("the disk is full"));
        openRestores.push(() => request.mockRestore());
        await fx.apart();
        expect(fx.queued()).toEqual([]);
        expect(new VoiceRounds().owed()).toContain(mon);
        await fx.apart();
        expect(fx.queued()).toEqual([{ meeting: mon, reason: TOLD_APART }]);
        expect(new VoiceRounds().owed()).not.toContain(mon);
    });

    test("taking a statement back runs the voice with the answer again", async () => {
        const fx = await answeredAsker();
        const [, mon] = fx.ids as [string, string];
        await fx.apart();
        for (const job of fx.jobs.list({ active: true })) {
            await fx.jobs.change(job.id, { set: { state: "done", endedAt: now } });
        }

        await fx.apart({ undo: true });
        expect(fx.queued()).toEqual([
            { meeting: mon, reason: "A person joined a voice of this meeting with one of another meeting again." },
        ]);
    });

    test("a statement queues no run where such runs are turned off", async () => {
        const fx = await answeredAsker(["Mon", "Wed"]);
        const [, mon] = fx.ids as [string, string, string];
        await fx.config.update((raw) => {
            raw.projects = { Wed: { engine: { otherMeetings: "off" } } };
        });
        await fx.apart();
        expect(fx.queued()).toEqual([{ meeting: mon, reason: TOLD_APART }]);
    });
    test("a voice told apart from an answered one loses that sound, a third keeps it, and an undo brings it back", async () => {
        const { keepHeardVoices, longVoicesOf } = await import("./engine/learning/whole-voices");
        const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
        const { tellApart } = await import("./shared-voices/report");
        // A voice library of another test would decide the encoder, and no whole voice of these meetings would fit.
        const previousHome = env.tools.getHome();
        env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "journal-apart-")));
        openRestores.push(() => env.testing.set("GENESIS_TOOLS_HOME", previousHome));
        for (const titles of [
            ["Tue", "Mon"],
            ["Tue", "Mon", "Wed"],
        ]) {
            const fx = await setup(
                titles.map((title) => ({ title, minutes: title === "Tue" ? 30 : 4, project: "orchard" }))
            );
            const [tue, mon, wed] = fx.ids as [string, string, string | undefined];
            await fx.settle();
            await fx.decide(tue, { kind: "answer", question: "i2", answer: "Alice Example" });
            const config = await fx.config.read();
            keepHeardVoices({
                store: fx.store,
                record: fx.store.read(tue)!,
                config: meetingsConfigSchema.parse({ meetings: { voices: { wholeVoices: "answers" } } }),
                heard: longVoicesOf({
                    voices: [
                        {
                            group: "voice-of-Tue",
                            vector: [1, 0],
                            seconds: 1800,
                            seat: "call",
                            track: "source-call",
                            model: "encoder:fixture-model",
                            sourceSha: "c".repeat(64),
                        },
                    ],
                    hearings: [
                        { index: 0, fromSec: 0, toSec: 40, main: { group: "voice-of-Tue", share: 0.9, seconds: 35 } },
                    ],
                    transcript: [{ speaker: "Voice", startSec: 0 }],
                }),
            });
            const names = (meeting: string) =>
                RecordingProfiles.read(fx.store, fx.store.read(meeting)!, "verified", "answers", () => ({
                    answers: true,
                    facts: false,
                }))
                    ?.guess?.voiceLibrary()
                    .library.samples.map(({ owner }) => owner.name) ?? [];
            const apart = (undo: boolean) =>
                tellApart({
                    store: fx.store,
                    config,
                    jobs: fx.jobs,
                    voice: "voice-of-Mon",
                    from: ["voice-of-Tue"],
                    undo,
                });
            // The people of a meeting are the ones it may be named with.
            for (const meeting of fx.ids) {
                await fx.store.update(meeting, { command: "test", change: "people" }, (draft) => {
                    draft.participants = [{ name: "Alice Example", from: [] }];
                });
            }

            expect(names(mon)).toEqual(["Alice Example"]);
            expect(await apart(false)).toMatchObject({ from: expect.arrayContaining(["voice-of-Tue"]) });
            expect(names(mon)).toEqual([]);
            if (wed) {
                expect(names(wed)).toEqual(["Alice Example"]);
            }

            expect((await apart(true)).changed).toBeGreaterThan(0);
            expect(names(mon)).toEqual(["Alice Example"]);
        }
    });
    test("two voices that a person tells apart ask for themselves until that is undone, and the lists follow", async () => {
        const { tellApart, unknownVoices } = await import("./shared-voices/report");
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
            { title: "Wed", minutes: 8 },
        ]);
        const [mon, tue, wed] = fx.ids as [string, string, string];
        await fx.settle();
        const config = await fx.config.read();
        const list = () => unknownVoices({ store: fx.store, config });
        expect(await list()).toMatchObject({
            setting: "once",
            alone: 0,
            people: [
                {
                    meetings: 3,
                    seconds: 42 * 60,
                    voices: [
                        { meeting: tue, state: "asks", shownAs: "Person 1" },
                        { meeting: wed, state: "waits" },
                        { meeting: mon, state: "waits" },
                    ],
                },
            ],
        });
        expect((await unknownVoices({ store: fx.store, config, meeting: "elsewhere" })).people).toEqual([]);

        const apart = (options: { from?: string[]; undo?: boolean; voice?: string }) =>
            tellApart({ store: fx.store, config, voice: "voice-of-Mon", ...options });
        await expect(apart({ voice: "voi" })).rejects.toThrow("at least 6 characters");
        await expect(apart({ voice: "voice-of" })).rejects.toThrow("3 unknown voices have the id");
        await expect(apart({ voice: "voice-of-Sun" })).rejects.toThrow("No unknown voice has the id");
        await expect(apart({ undo: true })).rejects.toThrow("Nobody told the voice");
        expect((await apart({})).changed).toBe(2);
        expect(fx.states()).toEqual(["suggested", "suggested", "rejected"]);
        expect(fx.asked(mon).question).toBe("Who is Person 1?");
        expect(fx.asked(tue).question).toStartWith("This voice speaks in 2 meetings, 38 minutes in all.");
        expect((await list()).people[0]?.voices.map(({ meeting }) => meeting)).toEqual([tue, wed]);

        // A voice that somebody knows by now can still be joined again, with the command that was printed before.
        const before = fx.store.read(mon)!.items;
        await fx.store.update(mon, { command: "test", change: "named" }, (draft) => {
            Object.assign(draft.items.find((item) => item.id === "i1")!, {
                status: "confirmed",
                speaker: "Alice Example",
            });
        });
        expect((await apart({ undo: true })).changed).toBe(2);
        await fx.store.update(mon, { command: "test", change: "unknown again" }, (draft) => {
            draft.items = before;
        });
        await fx.settle();
        expect((await apart({})).changed).toBe(2);

        // Another run gives the voice another id, and its lines still say which one was meant.
        await fx.store.update(mon, { command: "test", change: "another id" }, (draft) => {
            for (const item of draft.items) {
                item.evidence = { ...item.evidence, voiceGroup: "another-id-of-Mon" };
            }
        });
        expect(await fx.settle()).toEqual([]);
        expect((await apart({ voice: "another-id", undo: true })).changed).toBe(2);
        expect(fx.states()).toEqual(["rejected", "suggested", "rejected"]);
    });

    test("a fact that rules a person out keeps two voices apart, and a copy of a recording joins nobody", async () => {
        const fx = await setup([
            { title: "Mon", minutes: 4 },
            { title: "Tue", minutes: 30 },
        ]);
        const say = (id: string, says: "is" | "is-not") =>
            fx.store.update(id, { command: "test", change: "a fact" }, (draft) => {
                const range = draft.items.find((item) => item.id === "i1")!;
                range.evidence = {
                    ...range.evidence,
                    witnesses: {
                        state: "neither",
                        people: "seats",
                        facts: [{ witness: "alone", person: "Alice Example", says }],
                    },
                };
            });
        const [mon, tue] = fx.ids as [string, string];
        await say(mon, "is-not");
        await say(tue, "is");
        expect(await fx.settle()).toEqual([]);
        await say(mon, "is");
        expect(await fx.settle()).toHaveLength(2);
        await fx.store.update(mon, { command: "test", change: "a copy" }, (draft) => {
            draft.voiceRootMeeting = tue;
        });
        expect(await fx.settle()).toHaveLength(2);
        expect(fx.states()).toEqual(["suggested", "suggested"]);
    });
});
