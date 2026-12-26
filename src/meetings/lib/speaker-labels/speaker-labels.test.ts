import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import type { AreaClients } from "@genesiscz/utils/genesis-tools";
import * as requestJournal from "@genesiscz/utils/genesis-tools/areas/person/journal";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingsConfigStore, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { strongestRange } from "@genesiscz/utils/meetings/range-strength";
import { type MeetingRecord, MeetingStore, meetingItemSchema } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import type { ChannelEmbedding } from "@genesiscz/utils/meetings/voice";
import * as voiceEmbedding from "@genesiscz/utils/meetings/voice";
import * as voiceFeatures from "@genesiscz/utils/meetings/voice-features";
import { addVoicePrint } from "@genesiscz/utils/meetings/voice-store";
import { PROFILER_SCOPE_NAMES, profiler } from "@genesiscz/utils/profile";
import { Storage } from "@genesiscz/utils/storage/storage";
import * as evidenceModule from "@genesiscz/utils/transcribe/evidence";
import type { WordCheck } from "@genesiscz/utils/transcribe/languages/word-check";
import { groupTurns, transcriptMarkdown, transcriptTextLines } from "@genesiscz/utils/transcribe/render";
import * as terms from "@genesiscz/utils/transcribe/terms";
import { DecisionJournal } from "../decision-journal";
import { alignTurns } from "../engine/diarization/alignment";
import { boundNativeTail } from "../engine/diarization/native-protocol";
import { detectTurns, diarizers } from "../engine/diarization/registry";
import { nativeSegments, sherpaTurns } from "../engine/diarization/SherpaDiarizer";
import { capturedTurns, projectTurnClusters, scoreTurns, type TurnProjection } from "../engine/diarization/turns";
import { embedVoiceWindows, type WindowEmbedding } from "../engine/embedding/encode";
import { type IdentityTarget, scoreIdentities } from "../engine/identity/matching";
import { provisionalOccupancy } from "../engine/identity/occupancy";
import { matchIdentities } from "../engine/identity/registry";
import { MeetingEngine } from "../engine/MeetingEngine";
import { modes, substitute } from "../engine/modes";
import { sampleVoiceWindows } from "../engine/sampling/registry";
import type { VoiceSamplingInput } from "../engine/sampling/VoiceSampler";
import { VerifiedPcm } from "../engine/signal/VerifiedPcm";
import * as speechHistory from "../local-speech";
import { OpenedMeeting } from "../opened-meeting";
import { questionView } from "../questions";
import { rawMeeting } from "../raw";
import { reviewRow } from "../review-rows";
import type { SpeakerFacts } from "../speaker-eligibility";
import { suggestItems } from "../suggest";
import { previewSuggestionRuns, runSuggest as runSuggestIn } from "../suggest-run";
import { observeCall } from "../testing/behavior-driver";
import { makeCall, ordinary } from "../testing/scenarios";
import { correctTranscript } from "../transcript-corrections";
import { meetingVoiceAnchors } from "../voice";
import * as labelers from "./index";
import { mergeLineLabels, proposeSpeakerLabels, strangerSettled } from "./index";
import { seatLabeler } from "./seat";
import type { LabelContext, LineLabel, SpeakerLabelerId } from "./types";
import { embeddedLineSource, voiceWorkerSettings, voiceWorkerStart } from "./voice";
import { meetingVoiceSeeds } from "./voice-seeds";

/** These tests pin the rules of the older mode, which a flag or a saved mode still runs. */
const runSuggest = (options: Parameters<typeof runSuggestIn>[0]) => runSuggestIn({ mode: "legacy", ...options });

const START = "2026-11-01T10:00:00.000Z";
const spies: Array<{ mockRestore(): void }> = [];
let stores = 0;

afterEach(() => {
    for (const spy of spies.splice(0).reverse()) {
        spy.mockRestore();
    }
});

async function runnerFixture(fields: Partial<MeetingRecord> = {}) {
    const store = new MeetingStore(new Storage(`speaker-label-tests-${++stores}`));
    const record = await store.create(
        { title: "Planning", start: START, createdBy: "new", ...fields },
        { command: "new", change: "created fixture" }
    );
    const meeting: SourceMeeting = {
        sourceMeetingId: "planning",
        title: "Planning",
        start: START,
        participants: [],
        speakers: [],
        transcript: [],
        folders: [],
    };
    const config = meetingsConfigSchema.parse({});
    const opened = OpenedMeeting.of(store, record);
    spies.push(
        spyOn(OpenedMeeting, "of").mockReturnValue(opened),
        spyOn(opened, "collect").mockResolvedValue({ record, notes: [] }),
        spyOn(opened, "meeting").mockResolvedValue(meeting),
        spyOn(opened, "config").mockResolvedValue(config),
        spyOn(opened, "evidence").mockResolvedValue(null),
        spyOn(opened, "energy").mockResolvedValue({}),
        spyOn(opened, "suggestionPresence").mockImplementation((options) =>
            opened.presence(options.attendance, options.attendanceId)
        ),
        spyOn(opened, "presence").mockResolvedValue([]),
        spyOn(opened, "sound").mockResolvedValue({ tracks: [], slice: () => undefined }),
        spyOn(opened, "dictionary").mockResolvedValue({ abbrExpansion: "every", entries: [] }),
        spyOn(opened, "sourceWords").mockResolvedValue([]),
        spyOn(opened, "summaryPoints").mockResolvedValue([]),
        spyOn(opened, "audioPath").mockRejectedValue(new Error("fixture has no sound"))
    );
    return { store, record, opened, meeting, config };
}

test("a line a person gave to somebody seeds that voice in its meeting, and an agent's assignment does not", async () => {
    const { store, record, meeting } = await runnerFixture();
    meeting.transcript = [
        { startSec: 10, speaker: "S1", text: "We start with the harbor." },
        { startSec: 20, speaker: "S1", text: "Then we wait." },
    ];
    let tick = 0;
    const journal = new DecisionJournal({
        store,
        ledger: () => undefined,
        now: () => new Date(Date.parse(START) + 1000 * tick++),
    });
    // A line named by its start: a stretch of one second, shorter than the line.
    const action = {
        kind: "assign" as const,
        person: "Dana Example",
        stretches: [{ label: "S1", fromSec: 10, toSec: 10 }],
    };
    const context: LabelContext = {
        lines: [
            { index: 0, fromSec: 10, toSec: 18, seat: "mic" },
            { index: 1, fromSec: 20, toSec: 28, seat: "mic" },
        ],
        attended: [],
        project: undefined,
    };
    const seeds = () => [
        ...(meetingVoiceSeeds({
            opened: { record: store.read(record.id)!, store },
            context,
            meeting,
            evidence: null,
            energy: undefined,
            seats: [],
            applyAbove: 0.8,
        }).certain ?? []),
    ];

    await journal.apply({
        meeting: record.id,
        action,
        actor: { kind: "agent", harness: "fixture", session: null },
    });
    expect(seeds()).toEqual([]);
    await journal.apply({ meeting: record.id, action, actor: { kind: "listen" } });
    expect(seeds()).toEqual([[0, "Dana Example"]]);
});

describe("suggest runner word settings", () => {
    test("a settings edit during collection opens the meeting again for the plan", async () => {
        const { store, record, opened } = await runnerFixture();
        spies.push(
            spyOn(opened, "joinParticipantNames").mockImplementation(async () => {
                const { path } = new MeetingsConfigStore();
                mkdirSync(dirname(path), { recursive: true });
                writeFileSync(path, SafeJSON.stringify({ global: { suggest: { questionCap: 3 } } }));
                return false;
            })
        );

        await runSuggest({ store, record, rules: ["terms"] });

        // Once for collection, once more for the plan: the reader that may hold the old settings is not reused.
        expect(OpenedMeeting.of).toHaveBeenCalledTimes(2);
    });

    test("suggest reopens identical voice frames and decodes again only for stale or damaged evidence", async () => {
        const { store, record, opened } = await runnerFixture();
        const folder = store.folder(record.id);
        const audioPath = join(folder, "source.wav");
        const cachePath = join(folder, "evidence", "voice-frames.bin");
        const stamp = new Date("2026-01-01T10:00:00Z");
        writeFileSync(audioPath, "audio");
        utimesSync(audioPath, stamp, stamp);
        const left = { rms: 1 / 3, lowBandShare: 1 / 7, tilt: 1 / 9, pitchHz: 8000 / 51, voicedShare: 1 };
        const right = { rms: 0, lowBandShare: 0, tilt: 0, pitchHz: null, voicedShare: 0 };
        const frames = [{ channels: [left, right] }, { channels: [right, left] }];
        const source = spyOn(opened, "audioPath").mockResolvedValue(audioPath);
        const decode = spyOn(voiceFeatures, "voiceFrames").mockResolvedValue(frames);
        const aggregate = spyOn(voiceFeatures, "lineVoices");
        spies.push(source, decode, aggregate);
        const suggest = () => runSuggest({ store, record, rules: ["evidence"] });

        await suggest();
        await suggest();
        expect(decode).toHaveBeenCalledTimes(1);
        expect(aggregate.mock.calls.map(([input]) => input.frames)).toEqual([frames, frames]);
        expect(aggregate.mock.calls[1]![0].frames).not.toBe(frames);

        // The new inode has the same path, size and modification time.
        const other = join(folder, "other.wav");
        writeFileSync(other, "other");
        utimesSync(other, stamp, stamp);
        renameSync(other, audioPath);
        linkSync(audioPath, other);
        decode.mockResolvedValue([{ channels: [right, left] }]);
        await Promise.all([suggest(), suggest()]);
        expect(decode).toHaveBeenCalledTimes(2);
        expect(aggregate.mock.calls.slice(-2).map(([input]) => input.frames)).toEqual([
            [{ channels: [right, left] }],
            [{ channels: [right, left] }],
        ]);

        // A different path to the same bytes and corruption in an otherwise complete file are misses too.
        source.mockResolvedValue(other);
        await suggest();
        expect(decode).toHaveBeenCalledTimes(3);
        const bytes = readFileSync(cachePath);
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
        writeFileSync(cachePath, bytes);
        await suggest();
        expect(decode).toHaveBeenCalledTimes(4);
    });

    test("suggest records collection, the selected rule and the save under its registered profiler scope", async () => {
        const { store, record } = await runnerFixture();
        const scope = profiler.scope("meetings-suggest");
        const measured = spyOn(scope, "measureAsync");
        const sections = spyOn(scope, "section");
        const history = spyOn(speechHistory, "localSpeechDuring");
        spies.push(measured, sections, history);
        await runSuggest({ store, record, rules: ["terms"], wordCheck: "off" });
        expect(history).not.toHaveBeenCalled();
        expect(PROFILER_SCOPE_NAMES).toContain("meetings-suggest");
        expect(measured.mock.calls.map(([label]) => label)).toContain("collectForSuggest");
        expect(sections.mock.calls.map(([label]) => label)).toEqual(
            expect.arrayContaining(["rule.terms", "save", "run"])
        );
    });

    test("seat lines prefer calibrated energy, keep the segment fallback and skip unrelated evidence", async () => {
        const { opened, meeting, config } = await runnerFixture();
        config.global.speakerLabels.seat.enabled = true;
        config.global.speakerLabels.voice.enabled = false;
        meeting.transcript = [0, 5, 10, 15].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "A line." }));
        const share = Object.assign(
            mock((from: number) => (from === 0 ? 0 : undefined)),
            { raw: (from: number) => (from === 5 ? 0.9 : undefined), acoustic: mock(() => undefined) }
        );
        spies.push(
            spyOn(opened, "energy").mockResolvedValue({ share }),
            spyOn(opened, "evidence").mockResolvedValue({
                files: [],
                speaking: [],
                segments: [
                    { startSec: 0, endSec: 10, channel: "mic" },
                    { startSec: 5, endSec: 10, channel: "system" },
                    { startSec: 10, endSec: 15, channel: "mic" },
                ],
            })
        );
        const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels);
        expect(labels.map(({ index, seat }) => [index, seat])).toEqual([
            [0, "call"],
            [1, "mic"],
            [2, "mic"],
        ]);
        expect(share).toHaveBeenCalledTimes(4);
        expect(share.acoustic).not.toHaveBeenCalled();
    });

    test("calibrated seat answers stay below apply in the unsure band, including after reopening old answers", async () => {
        const owner = "Alice Example";
        const { opened, meeting, config, store, record } = await runnerFixture({
            seats: { room: [owner], remote: [] },
        });
        config.global.speakerLabels.voice.enabled = false;
        config.global.suggest.applyAbove = 0.45;
        meeting.transcript = [0, 5, 10, 15, 20].map((startSec) => ({ speaker: "Voice", startSec, text: "A line." }));
        const evidence = {
            selfName: owner,
            files: [],
            speaking: [],
            segments: [{ startSec: 0, endSec: 30, channel: "mic" as const }],
        };
        spies.push(spyOn(opened, "evidence").mockResolvedValue(evidence));
        const run = () => runSuggest({ store, record, rules: ["speakers", "evidence"] });
        await run();
        const shares = new Map([
            [0, 0.2],
            [5, 0.62],
            [10, 0.7],
            [20, 0.5],
        ]);
        spies.push(spyOn(opened, "energy").mockResolvedValue({ share: (from) => shares.get(from) }));
        const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels);
        expect(labels.filter((label) => label.person === owner).map((label) => label.index)).toEqual([1, 2, 3]);
        const preview = await labelers.preparePreviewLabels({
            opened,
            settings: config.global.speakerLabels,
            presence: [],
        });
        const weak = (await preview(config.global.speakerLabels.voice, 0.35)).find((label) => label.index === 1);
        expect(weak?.score).toBeLessThan(0.35);
        const allApply = await preview(config.global.speakerLabels.voice, 0);
        expect(allApply.some((label) => label.index === 1 && label.person)).toBe(false);

        // An agreeing legacy channel rule must not push the fresh seat answer over the threshold either.
        const fresh = suggestItems({
            record,
            meeting,
            labels,
            rules: ["evidence"],
            evidence,
            energyMicShare: (from) => shares.get(from),
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            now: START,
        });
        expect(
            fresh.find((item) => item.evidence?.reason === "seat-of-one" && item.evidence.transcriptLine === 1)
                ?.confidence
        ).toBeLessThan(0.45);

        await run();
        const savedSeats = new MeetingStore(store.storage)
            .read(record.id)!
            .items.filter((item) => item.status === "suggested" && item.evidence?.reason === "seat-of-one");
        expect(savedSeats.map((item) => item.evidence?.transcriptLine)).toEqual([1, 2, 3]);
        expect(savedSeats[0]?.confidence).toBeLessThan(0.45);
        expect(savedSeats.slice(1).map((item) => item.confidence)).toEqual([0.95, 0.95]);
    });

    test("a speakers-only voice pass saves each local speech removal once", async () => {
        const { store, record, meeting, config } = await runnerFixture();
        config.global.speakerLabels.voice.enabled = true;
        meeting.transcript = [{ startSec: 5, speaker: "Voice", text: "Fixture render complete." }];
        spies.push(
            spyOn(speechHistory, "localSpeechDuring").mockReturnValue([
                { ts: Date.parse(START) + 5000, text: "Fixture render complete" },
            ]),
            spyOn(labelers, "proposeSpeakerLabels").mockResolvedValue([
                { index: 0, seat: "mic", reason: "named", labeler: "voice", person: "Alice Example", score: 0.8 },
            ])
        );
        const run = () => runSuggest({ store, record, rules: ["speakers"] });
        await run();
        await run();
        const saved = new MeetingStore(store.storage).read(record.id)!.items;
        expect(saved.some((item) => item.rules.includes(MeetingRule.VoiceEmbedding))).toBe(true);
        expect(saved.filter((item) => item.kind === "removal")).toEqual([
            expect.objectContaining({
                confidence: 0.9,
                rules: [MeetingRule.LocalSpeech],
                evidence: { reason: "local speech output", transcriptLine: 0 },
            }),
        ]);
    });

    test("an evidence-free threshold preview rebuilds measured lines for changed attendance", async () => {
        const { opened, meeting, config } = await runnerFixture({ sources: { wisprflow: { meetingId: "planning" } } });
        meeting.transcript = [{ speaker: "Voice", startSec: 5, text: "The supplier joined the call." }];
        config.global.speakerLabels.seat.enabled = false;
        config.global.speakerLabels.voice.enabled = false;
        spies.push(spyOn(opened, "wordCheck").mockResolvedValue({ reason: "fixture" }));
        const draft = structuredClone(config);
        draft.global.suggest.leaveSilenceMinutes += 1;
        const before = [{ name: "Finch Example", fromSec: 0, toSec: 4 }];
        const after = [{ name: "Finch Example", fromSec: 0, toSec: 10 }];
        spies.push(spyOn(opened, "presence").mockResolvedValueOnce(before).mockResolvedValue(after));
        const measure = spyOn(evidenceModule, "lineEvidence");
        spies.push(measure);
        opened.record.mode = "automatic";
        const preview = await previewSuggestionRuns(opened, config, draft);
        expect(preview.warnings.join(" ")).not.toContain("legacy");
        expect(measure.mock.calls).toContainEqual([
            meeting.transcript,
            { segments: [], speaking: [] },
            after,
            undefined,
        ]);
    });

    test("a speakers-only run does not read term dictionaries or open sound for the seat labeler", async () => {
        const { opened, store, record, meeting, config } = await runnerFixture({
            seats: { room: ["Alice Example"], remote: [] },
        });
        config.global.speakerLabels.voice.enabled = false;
        meeting.transcript = [{ speaker: "Speaker 1", startSec: 0, text: "A line." }];
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue({
                files: [],
                segments: [{ startSec: 0, endSec: 5, channel: "mic" }],
                speaking: [],
            }),
            spyOn(opened, "presence").mockResolvedValue([{ name: "Alice Example", fromSec: 0, toSec: 5 }])
        );

        const result = await runSuggest({ store, record, rules: ["speakers"] });
        expect(result.warnings).toEqual([]);
        expect(new MeetingStore(store.storage).read(record.id)?.items).toContainEqual(
            expect.objectContaining({ kind: "speaker-range", speaker: "Alice Example" })
        );
        expect(opened.dictionary).not.toHaveBeenCalled();
        expect(opened.sourceWords).not.toHaveBeenCalled();
        expect(opened.sound).not.toHaveBeenCalled();
        expect(opened.presence).toHaveBeenCalledTimes(1);
    });

    test("the configured occurrence minimum reaches both word questions and retirement", async () => {
        const fixture = await runnerFixture();
        const { store, record, opened, meeting, config } = fixture;
        config.global.suggest.words.minOccurrences = 3;
        config.global.suggest.questionCap = 0;
        meeting.transcript = [
            { speaker: "Speaker 1", startSec: 0, text: "We use zorbax and glorpix here." },
            { speaker: "Speaker 1", startSec: 10, text: "We use zorbax and glorpix again." },
            { speaker: "Speaker 1", startSec: 20, text: "We use glorpix once more." },
        ];
        const unknown = new Set(["zorbax", "glorpix", "mobilce", "mobilkou"]);
        const check: WordCheck = {
            provider: "fixture",
            language: "cs",
            verdict: (word) =>
                unknown.has(word.toLowerCase()) ? { class: "unknown", count: 0 } : { class: "dictionary", count: 9 },
            dispose: () => undefined,
        };
        spies.push(spyOn(opened, "wordCheck").mockResolvedValue({ check }));
        await store.update(record.id, { command: "fixture", change: "old family terms" }, (current) => {
            current.items.push(
                ...["mobilce", "mobilkou"].map((heard, index) => ({
                    id: `i${index + 1}`,
                    kind: "term" as const,
                    heard,
                    status: "suggested" as const,
                    suggestedAt: START,
                    rules: [MeetingRule.UnknownWord],
                    evidence: { occurrences: index === 0 ? 2 : 1 },
                }))
            );
        });
        const result = await runSuggest({ store, record: store.read(record.id)!, rules: ["terms"] });
        expect(result.fresh.filter((item) => item.kind === "question").map((item) => item.heard)).toEqual(["glorpix"]);
        expect(result.retired).toContain("i1");
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        expect(reopened.items.find((item) => item.id === "i1")?.status).toBe("rejected");
        expect(reopened.items.some((item) => item.kind === "question" && item.heard === "zorbax")).toBe(false);
    });

    test("lowering the candidate cutoff restores automatic retirements and preserves human rejection", async () => {
        const { store, record, opened, config } = await runnerFixture();
        const check: WordCheck = {
            provider: "fixture",
            language: "cs",
            verdict: () => ({ class: "dictionary", count: 9 }),
            dispose: () => undefined,
        };
        spies.push(spyOn(opened, "wordCheck").mockResolvedValue({ check }));
        // Both words are said in the meeting, so each run finds them again.
        spies.push(
            spyOn(terms, "findUnknownWords").mockReturnValue(
                ["deployovat", "deployovali"].map((heard) => ({
                    heard,
                    occurrences: 1,
                    examples: [],
                    verdict: { class: "unknown", count: 0 },
                    candidates: [{ term: "Deploy", confidence: 85, source: "meeting" }],
                }))
            )
        );
        const term = {
            kind: "term" as const,
            heard: "deployovat",
            proposed: "Deploy",
            status: "suggested" as const,
            rules: [MeetingRule.UnknownWord],
            suggestedAt: START,
            evidence: {
                occurrences: 1,
                candidateSources: [{ term: "Deploy", source: "meeting" }],
                candidateScores: [{ term: "Deploy", confidence: 0.85 }],
            },
        };
        await store.update(
            record.id,
            { command: "fixture", change: "save an automatic and a rejected candidate" },
            (current) => {
                current.items.push(
                    { ...term, id: "i1" },
                    { ...term, id: "i2", heard: "deployovali", status: "rejected", decidedAt: START },
                    {
                        id: "i3",
                        kind: "question",
                        status: "suggested",
                        about: "term",
                        fromSec: 0,
                        toSec: 4,
                        question: "What is it?",
                        heard: "deployovat",
                        choices: [],
                        decides: ["i1"],
                        rules: [],
                        suggestedAt: START,
                    }
                );
            }
        );
        const suggest = () => runSuggest({ store, record: store.read(record.id)!, rules: ["terms"] });
        config.global.suggest.terms.unknownCandidate = 0.9;
        expect((await suggest()).retired).toEqual(["i1", "i3"]);
        const reopened = new MeetingStore(store.storage);
        expect(
            reopened
                .read(record.id)
                ?.items.slice(0, 3)
                .map((item) => item.status)
        ).toEqual(["rejected", "rejected", "rejected"]);

        config.global.suggest.terms.unknownCandidate = 0.8;
        await suggest();
        const items = reopened.read(record.id)!.items;
        expect(items.slice(0, 3).map((item) => item.status)).toEqual(["suggested", "rejected", "suggested"]);
        expect(items[0]?.evidence?.retired).toBeUndefined();
    });

    test("an unknown-word candidate exactly at the fractional cutoff qualifies", async () => {
        const { store, record, opened, config } = await runnerFixture();
        const check: WordCheck = {
            provider: "fixture",
            language: "cs",
            verdict: () => ({ class: "dictionary", count: 9 }),
            dispose: () => undefined,
        };
        spies.push(spyOn(opened, "wordCheck").mockResolvedValue({ check }));
        spies.push(
            spyOn(terms, "findUnknownWords").mockReturnValue([
                {
                    heard: "deployovat",
                    occurrences: 1,
                    examples: [],
                    verdict: { class: "unknown", count: 0 },
                    candidates: [{ term: "Deploy", confidence: 55, source: "meeting" }],
                },
            ])
        );
        const suggest = () => runSuggest({ store, record: store.read(record.id)!, rules: ["terms"] });
        config.global.suggest.terms.unknownCandidate = 0.56;
        expect((await suggest()).fresh).toEqual([]);
        config.global.suggest.terms.unknownCandidate = 0.55;
        expect((await suggest()).fresh).toContainEqual(
            expect.objectContaining({
                kind: "term",
                heard: "deployovat",
                proposed: "Deploy",
                confidence: 0.55,
            })
        );
    });

    test("an agent's run that leaves word questions posts one window notice; other runs and callers post none", async () => {
        const { store, record, opened, meeting, config } = await runnerFixture();
        config.global.suggest.words.minOccurrences = 2;
        config.global.suggest.questionCap = 0;
        const check: WordCheck = {
            provider: "fixture",
            language: "cs",
            verdict: (word) =>
                word.toLowerCase() === "glorpix" ? { class: "unknown", count: 0 } : { class: "dictionary", count: 9 },
            dispose: () => undefined,
        };
        spies.push(spyOn(opened, "wordCheck").mockResolvedValue({ check }));
        type WindowNotice = AreaClients["person"]["windowNotice"];
        const windowNotice = mock(
            async (args: Parameters<WindowNotice>[0]): ReturnType<WindowNotice> => ({
                status: "ran",
                via: "native",
                skipped: [],
                value: { id: args.id, status: "pending", reason: null },
            })
        );
        const gt = { person: { windowNotice } };
        const agent = { kind: "agent" as const, harness: "fixture", session: "session-1" };

        meeting.transcript = [{ speaker: "Speaker 1", startSec: 0, text: "Plain words only." }];
        const plain = await runSuggest({ store, record, rules: ["terms"], actor: agent, gt });
        expect(plain.fresh).toEqual([]);
        expect(windowNotice).not.toHaveBeenCalled();

        meeting.transcript = [
            { speaker: "Speaker 1", startSec: 0, text: "We use glorpix here." },
            { speaker: "Speaker 1", startSec: 10, text: "We use glorpix again." },
        ];
        await runSuggest({ store, record: store.read(record.id)!, rules: ["terms"], actor: { kind: "cli" }, gt });
        expect(windowNotice).not.toHaveBeenCalled();

        const asked = await runSuggest({ store, record: store.read(record.id)!, rules: ["terms"], actor: agent, gt });
        expect(asked.warnings).toEqual([]);
        expect(windowNotice).toHaveBeenCalledTimes(1);
        expect(windowNotice.mock.calls[0]?.[0].open).toEqual({
            window: "--meetings",
            args: ["--meeting", record.id, "--tab", "items"],
        });
    });

    test("a test process posts nothing real: without a fake the sandbox home sends no request and the run only warns", async () => {
        const { store, record, opened, meeting, config } = await runnerFixture();
        config.global.suggest.words.minOccurrences = 1;
        const check: WordCheck = {
            provider: "fixture",
            language: "cs",
            verdict: () => ({ class: "unknown", count: 0 }),
            dispose: () => undefined,
        };
        spies.push(spyOn(opened, "wordCheck").mockResolvedValue({ check }));
        // The request journal is the first step past the person area's test guard: posting starts there.
        const dispatch = spyOn(requestJournal, "createRequestJournal").mockImplementation(() => {
            throw new Error("the person request reached its journal in a test process");
        });
        spies.push(dispatch);
        meeting.transcript = [{ speaker: "Speaker 1", startSec: 0, text: "glorpix" }];
        const result = await runSuggest({
            store,
            record,
            rules: ["terms"],
            actor: { kind: "agent", harness: "fixture", session: "session-1" },
        });
        expect(result.fresh.some((item) => item.kind === "question")).toBe(true);
        expect(dispatch).not.toHaveBeenCalled();
        expect(result.warnings).toEqual([expect.stringContaining("no review request was sent")]);
    });

    test("twelve open word questions leave room for a long-stretch question", async () => {
        const { store, record, meeting, config } = await runnerFixture();
        config.global.suggest.questionCap = 12;
        config.global.suggest.longStretchWords = 1;
        meeting.transcript = [
            {
                speaker: "Speaker 1",
                startSec: 0,
                text: "We should review this long passage together before deciding who will take the next step.",
            },
        ];
        await store.update(record.id, { command: "fixture", change: "open word questions" }, (current) => {
            current.items.push({
                id: "i13",
                kind: "speaker-range",
                label: "Speaker 1",
                speaker: "Alice Example",
                fromSec: 0,
                toSec: 0,
                confidence: 0.65,
                status: "suggested",
                suggestedAt: START,
                rules: [MeetingRule.Channel],
            });
            current.items.push(
                ...Array.from({ length: 12 }, (_, index) => ({
                    id: `i${index + 1}`,
                    kind: "question" as const,
                    about: "term" as const,
                    group: "words" as const,
                    fromSec: 100 + index,
                    toSec: 101 + index,
                    question: "Which word?",
                    choices: [],
                    decides: [],
                    status: "suggested" as const,
                    suggestedAt: START,
                    rules: [MeetingRule.UnknownWord],
                }))
            );
        });
        const result = await runSuggest({ store, record: store.read(record.id)!, rules: ["evidence"] });
        expect(result.fresh.filter((item) => item.kind === "question" && item.group === "long-stretch")).toHaveLength(
            1
        );
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        expect(reopened.items.filter((item) => item.kind === "question" && item.group === "words")).toHaveLength(12);
        expect(reopened.items.filter((item) => item.kind === "question" && item.group === "long-stretch")).toHaveLength(
            1
        );
    });

    test("suggest asks every fifty-word speaker stretch even when ordinary questions fill the cap", async () => {
        const { store, record, meeting, config } = await runnerFixture();
        config.global.suggest.questionCap = 1;
        meeting.transcript = [0, 5, 10, 15, 20].map((startSec, index) => ({
            speaker: "Voice",
            startSec,
            text: index === 0 || index === 4 ? "words ".repeat(50).trim() : "Pause.",
        }));
        const base = { status: "suggested" as const, rules: [], suggestedAt: START };
        await store.update(record.id, { command: "test", change: "two separate stretches" }, (current) => {
            current.items.push(
                {
                    ...base,
                    kind: "question",
                    id: "i1",
                    about: "speaker",
                    question: "Who?",
                    fromSec: 40,
                    toSec: 40,
                    choices: ["River Example"],
                    decides: [],
                },
                ...[0, 20].map((sec, index) => ({
                    ...base,
                    kind: "speaker-range" as const,
                    id: `i${index + 2}`,
                    label: "Voice",
                    fromSec: sec,
                    toSec: sec,
                    speaker: "River Example",
                    confidence: 0.69,
                }))
            );
        });
        const suggest = () => runSuggest({ store, record: store.read(record.id)!, rules: ["evidence"] });
        const first = await suggest();
        await suggest();
        const saved = new MeetingStore(store.storage).read(record.id)!;
        const qualityQuestion = (row: MeetingRecord["items"][number]) =>
            row.kind === "question" && row.group === "long-stretch";
        expect(first.fresh.filter(qualityQuestion)).toEqual(saved.items.filter(qualityQuestion));
        expect(first.fresh.some((row) => row.evidence?.qualitySource)).toBe(false);
        expect(
            saved.items.flatMap((item) =>
                item.kind === "question" && item.group === "long-stretch" ? [item.fromSec] : []
            )
        ).toEqual([0, 20]);
    });
});

function labelContext(attended: LabelContext["attended"]): LabelContext {
    return {
        lines: [
            { index: 0, fromSec: 0, toSec: 10, seat: "mic" },
            { index: 1, fromSec: 10, toSec: 20, seat: "call" },
            { index: 2, fromSec: 20, toSec: 30, seat: "mic" },
        ],
        attended,
        sound: { tracks: [], slice: () => undefined },
        project: undefined,
    };
}

const alice = { person: "Alice Example", seat: "mic" as const, fromSec: 0, toSec: 30 };
const bob = { person: "Bob Example", seat: "call" as const, fromSec: 0, toSec: 30 };

describe("seat labeler", () => {
    test("one attended person per seat names every line on that seat, without writing", async () => {
        const context = labelContext([alice, bob]);
        const before = structuredClone(context.attended);
        const labels = await seatLabeler.propose(context);
        expect(labels.map((label) => [label.person, label.reason])).toEqual([
            ["Alice Example", "seat-of-one"],
            ["Bob Example", "seat-of-one"],
            ["Alice Example", "seat-of-one"],
        ]);
        expect(context.attended).toEqual(before);
        expect(seatLabeler.rule).toBe(MeetingRule.Attendance);
    });

    test("without measured sound a lone seat is only a guess where the source heard another voice", async () => {
        const context = labelContext([alice, bob]);
        const labelled = (labels: string[], energyMic?: number) => ({
            ...context,
            lines: labels.map((sourceLabel, index) => ({
                index,
                fromSec: index,
                toSec: index + 1,
                seat: "mic" as const,
                sourceLabel,
                energyMic,
            })),
        });
        const scores = async (labels: string[], energyMic?: number) =>
            (await seatLabeler.propose(labelled(labels, energyMic))).map((label) => [label.person, label.score]);

        // Another attendee by name, however many lines carry it.
        expect(await scores(["Bob Example", "Bob Example", "Alice Example"])).toEqual([
            ["Alice Example", 0.6],
            ["Alice Example", 0.6],
            ["Alice Example", undefined],
        ]);
        // One person gives one voice: a second label beside the main one is a doubt.
        expect(await scores(["Speaker 1", "Speaker 1", "Speaker 2"])).toEqual([
            ["Alice Example", undefined],
            ["Alice Example", undefined],
            ["Alice Example", 0.6],
        ]);
        // Measured sound settles it.
        expect(await scores(["Bob Example"], 0.99)).toEqual([["Alice Example", undefined]]);
    });

    test("two people sharing a seat name none of that seat's lines", async () => {
        const labels = await seatLabeler.propose(labelContext([alice, { ...alice, person: "Carol Example" }, bob]));
        expect(labels.filter((label) => label.seat === "mic").map((label) => [label.person, label.reason])).toEqual([
            [undefined, "seat-shared"],
            [undefined, "seat-shared"],
        ]);
        expect(labels[1]?.person).toBe("Bob Example");
    });

    test("unknown seats and missing attendance give no name", async () => {
        const labels = await seatLabeler.propose(labelContext([{ ...alice, seat: undefined }]));
        expect(labels.every((label) => !label.person && label.reason === "seat-unknown")).toBe(true);
    });

    test("joins and leaves bound the full line, and repeated stays are still one person", async () => {
        const labels = await seatLabeler.propose(
            labelContext([
                { ...alice, toSec: 10 },
                { ...alice, toSec: 10 },
                { ...alice, person: "Carol Example", fromSec: 20 },
                { ...bob, fromSec: 15 },
            ])
        );
        expect(labels.map((label) => label.person)).toEqual(["Alice Example", undefined, "Carol Example"]);
        expect(labels[1]?.reason).toBe("seat-unknown");
        const joined = await seatLabeler.propose(
            labelContext([alice, { ...alice, person: "Carol Example", fromSec: 5 }])
        );
        expect(joined[0]?.reason).toBe("seat-shared");
    });

    test("merge keeps seat ownership ahead of another name, but a stranger veto removes it", () => {
        const owned: LineLabel = {
            labeler: "seat",
            index: 0,
            seat: "mic",
            person: "Alice Example",
            reason: "seat-of-one",
        };
        const named: LineLabel = { ...owned, person: "Bob Example", reason: "named", score: 0.8 };
        expect(mergeLineLabels(new Map([["seat", [named, owned]]]))).toEqual([owned]);
        const veto: LineLabel = { ...owned, person: undefined, reason: "not-the-seat-person", score: 0.2 };
        expect(mergeLineLabels(new Map([["seat", [owned, veto]]]))).toEqual([veto]);
        // A voice name of the line itself wins over the seat; a voice group's guess never does.
        const voice: LineLabel = { ...named, labeler: "voice" };
        expect(
            mergeLineLabels(
                new Map([
                    ["seat", [owned]],
                    ["voice", [voice]],
                ])
            )
        ).toEqual([voice]);
        const guess: LineLabel = { ...voice, reviewOnly: true, band: "check", voiceGroup: "g1" };
        expect(
            mergeLineLabels(
                new Map([
                    ["seat", [owned]],
                    ["voice", [guess]],
                ])
            )
        ).toEqual([owned]);
        expect(mergeLineLabels(new Map([["voice", [guess]]]))).toEqual([guess]);
        // A seat's own guess is no name: the group's guess may take its place.
        const seatGuess: LineLabel = { ...owned, reason: "seat-shared", reviewOnly: true };
        expect(
            mergeLineLabels(
                new Map([
                    ["seat", [seatGuess]],
                    ["voice", [guess]],
                ])
            )
        ).toEqual([guess]);
    });

    test("no stranger question for a line 95 % on the microphone of the only room person, or for a filler", () => {
        const seat = (index: number, fields: Partial<LineLabel> = {}): LineLabel => ({
            labeler: "seat",
            index,
            seat: "mic",
            person: "Alice Example",
            reason: "seat-of-one",
            ...fields,
        });
        const veto = (index: number): LineLabel => ({
            labeler: "voice",
            index,
            seat: "mic",
            reason: "not-the-seat-person",
            score: 0.2,
        });
        const line = (index: number, energyMic: number, seatOf: "mic" | "call" = "mic") => ({
            index,
            fromSec: index * 10,
            toSec: index * 10 + 5,
            seat: seatOf,
            energyMic,
        });
        const texts = [
            "We should move the release to Thursday then.",
            "We should move the release to Thursday then.",
            "Hmm, hmm.",
            "We should move the release to Thursday then.",
            "We should move the release to Thursday then.",
        ];
        // 0: 95 % on the microphone, one room person. 1: 70 %, the veto stays. 2: a filler. 3: 95 %, but the seat is
        // shared, so nobody owns the line. 4: 95 %, the seat label is review only.
        const seats = [
            seat(0),
            seat(1),
            seat(2),
            seat(3, { person: undefined, reason: "seat-shared" }),
            seat(4, { reviewOnly: true }),
        ];
        const settled = strangerSettled({
            lines: [line(0, 0.95), line(1, 0.7), line(2, 0.5), line(3, 0.95), line(4, 0.95)],
            seats,
            textOf: (index) => texts[index],
        });
        const merged = mergeLineLabels(
            new Map<SpeakerLabelerId, LineLabel[]>([
                ["seat", seats],
                ["voice", [0, 1, 2, 3, 4].map(veto)],
            ]),
            settled
        );

        expect(merged.map((label) => [label.index, label.reason])).toEqual([
            [0, "seat-of-one"],
            [1, "not-the-seat-person"],
            [2, "seat-of-one"],
            [3, "not-the-seat-person"],
            [4, "not-the-seat-person"],
        ]);
        // Without the check every veto wins, as before.
        expect(
            mergeLineLabels(
                new Map<SpeakerLabelerId, LineLabel[]>([
                    ["seat", seats],
                    ["voice", [0, 1, 2, 3, 4].map(veto)],
                ])
            ).every((label) => label.reason === "not-the-seat-person")
        ).toBe(true);
    });
});

describe("speaker-label integration", () => {
    test("R3 preview and writer agree on the muted room guest and leave preview bytes untouched", async () => {
        const owner = "Elm Example";
        const guest = "Finch Example";
        const { store, record, meeting, opened, config } = await runnerFixture({
            seats: { room: [owner, guest], remote: [] },
            participants: [
                { name: owner, self: true, from: ["fixture"] },
                { name: guest, from: ["fixture"] },
            ],
        });
        config.global.speakerLabels.voice.enabled = false;
        meeting.transcript = [{ speaker: "Voice", startSec: 0, text: "Yes please." }];
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue({
                selfName: owner,
                files: [],
                segments: [{ startSec: 0, endSec: 30, channel: "mic" }],
                speaking: [{ tSec: 0, speaking: [], muted: [guest] }],
            }),
            spyOn(opened, "energy").mockResolvedValue({
                share: Object.assign(() => 1, {
                    voice: () => ({
                        person: guest,
                        quality: "matched" as const,
                        candidates: [],
                        model: "fixture",
                        reason: "independent match",
                    }),
                }),
            })
        );
        const args = { store, record, rules: ["evidence" as const] };
        const bytes = readFileSync(store.path(record.id));
        const { previewSuggestions } = await import("../suggest-run");
        const preview = await previewSuggestions({ ...args, mode: "legacy" });
        expect(readFileSync(store.path(record.id))).toEqual(bytes);
        const predicted = preview.changes.fresh.find((item) => item.kind === "speaker-range");
        expect(predicted).toMatchObject({ speaker: guest, rules: [MeetingRule.Voice] });
        await runSuggest(args);
        const saved = new MeetingStore(store.storage).read(record.id)!;
        expect(saved.items.find((item) => item.id === predicted!.id)).toMatchObject({
            speaker: guest,
            rules: [MeetingRule.Voice],
        });
        expect((await runSuggest({ ...args, record: saved })).fresh).toEqual([]);
    });
    test("a stranger stretch asks once, withdraws old seat proposals, and preserves confirmed lines after reopen", async () => {
        const { store, record, meeting, config } = await runnerFixture({
            participants: [
                { name: "Alice Example", self: true, from: ["fixture"] },
                { name: "Bob Example", from: ["fixture"] },
            ],
            seats: { room: ["Alice Example"], remote: [{ name: "Bob Example" }] },
        });
        meeting.transcript = [0, 10, 20, 30].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "Yes." }));
        await store.update(record.id, { command: "fixture", change: "old proposals" }, (current) => {
            current.items.push(
                {
                    id: "i1",
                    kind: "speaker-range",
                    label: "Speaker 1",
                    fromSec: 0,
                    toSec: 30,
                    speaker: "Alice Example",
                    confidence: 0.95,
                    status: "suggested",
                    rules: [MeetingRule.Attendance],
                    suggestedAt: START,
                },
                {
                    id: "i2",
                    kind: "speaker-range",
                    label: "Speaker 1",
                    fromSec: 20,
                    toSec: 20,
                    speaker: "Bob Example",
                    confidence: 1,
                    status: "confirmed",
                    rules: [],
                    suggestedAt: START,
                }
            );
        });
        const labels: LineLabel[] = [0, 1, 2].map((index) => ({
            labeler: "voice",
            index,
            seat: "mic",
            reason: "not-the-seat-person",
            score: 0.2,
            next: { person: "Alice Example", score: 0.2 },
        }));
        spies.push(spyOn(labelers, "proposeSpeakerLabels").mockResolvedValue(labels));
        const confirmed = structuredClone(store.read(record.id)!.items.find((item) => item.id === "i2"));
        const first = await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers"] });
        expect(first.retired).toContain("i1");
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        const asked = reopened.items.filter((item) => item.kind === "question");
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({
            about: "speaker",
            status: "suggested",
            fromSec: 0,
            toSec: 20,
            question: "This does not sound like Alice Example. Who is speaking?",
            choices: ["Alice Example", "Bob Example"],
        });
        const ranges = reopened.items.filter((item) => asked[0]!.decides.includes(item.id));
        expect(ranges).toHaveLength(2);
        expect(ranges.every((item) => item.kind === "speaker-range" && !item.speaker)).toBe(true);
        expect(reopened.items.find((item) => item.id === "i2")).toEqual(confirmed);
        const corrected = correctTranscript({
            record: reopened,
            transcript: meeting.transcript,
            config,
            format: "txt",
            withSuggested: true,
        });
        expect(
            corrected.entries
                .slice(0, 2)
                .every((entry) => entry.speaker !== "Alice Example" && entry.speaker !== "Bob Example")
        ).toBe(true);
        expect(corrected.entries[2]?.speaker).toBe("Bob Example");
        expect(corrected.entries[3]?.speaker).toBe("Alice Example");
        const second = await runSuggest({ store, record: reopened, rules: ["speakers"] });
        expect(second.fresh).toEqual([]);
        expect(second.retired).toEqual([]);
        expect(new MeetingStore(store.storage).read(record.id)?.items).toEqual(reopened.items);
    });

    test("a stranger stretch never offers a person outside their stay at that time", async () => {
        const { store, record, meeting, opened } = await runnerFixture({
            participants: [
                { name: "Alice Example", self: true, from: ["fixture"] },
                { name: "Bob Example", from: ["fixture"] },
                { name: "Carol Example", from: ["fixture"] },
            ],
            seats: { room: ["Alice Example"], remote: [{ name: "Bob Example" }, { name: "Carol Example" }] },
        });
        meeting.transcript = [0, 10, 20, 30].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "Yes." }));
        spies.push(
            spyOn(opened, "presence").mockResolvedValue([
                { name: "Alice Example", fromSec: 0, toSec: 1000 },
                { name: "Bob Example", fromSec: 0, toSec: 1000 },
                { name: "Carol Example", fromSec: 500, toSec: 900 },
            ])
        );
        const labels: LineLabel[] = [0, 1, 2].map((index) => ({
            labeler: "voice",
            index,
            seat: "mic",
            reason: "not-the-seat-person",
            score: 0.2,
            next: { person: "Alice Example", score: 0.2 },
        }));
        spies.push(spyOn(labelers, "proposeSpeakerLabels").mockResolvedValue(labels));
        await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers"] });
        const asked = new MeetingStore(store.storage).read(record.id)!.items.filter((item) => item.kind === "question");
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({ fromSec: 0, choices: ["Alice Example", "Bob Example"] });
    });

    test("a stranger stretch question counts against the question cap", async () => {
        const { store, record, meeting, config } = await runnerFixture({
            participants: [
                { name: "Alice Example", self: true, from: ["fixture"] },
                { name: "Bob Example", from: ["fixture"] },
            ],
            seats: { room: ["Alice Example"], remote: [{ name: "Bob Example" }] },
        });
        meeting.transcript = [0, 10, 20, 30].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "Yes." }));
        const labels: LineLabel[] = [0, 1, 2].map((index) => ({
            labeler: "voice",
            index,
            seat: "mic",
            reason: "not-the-seat-person",
            score: 0.2,
            next: { person: "Alice Example", score: 0.2 },
        }));
        spies.push(spyOn(labelers, "proposeSpeakerLabels").mockResolvedValue(labels));
        config.global.suggest.questionCap = 0;
        await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers"] });
        const asked = new MeetingStore(store.storage).read(record.id)!.items.filter((item) => item.kind === "question");
        expect(asked).toEqual([]);
    });

    test("a voice goodbye reaches the departure reason in the suggestion pass", async () => {
        const { record, meeting } = await runnerFixture({
            participants: [{ name: "Alice Example", self: true, from: ["fixture"] }],
        });
        meeting.transcript = [
            { speaker: "Speaker 1", startSec: 0, text: "Goodbye, I have to go now." },
            { speaker: "Speaker 1", startSec: 60, text: "We continue our discussion." },
        ];
        const fresh = suggestItems({
            record,
            meeting,
            rules: ["speakers"],
            now: START,
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            evidence: { segments: [{ startSec: 0, endSec: 70, channel: "system" }], speaking: [], files: [] },
            presence: ["Bob Example", "Carol Example"].map((name) => ({
                name,
                fromSec: 0,
                toSec: 100,
                leftAtExact: false,
            })),
            labels: [{ labeler: "voice", index: 0, seat: "call", person: "Bob Example", score: 0.81, reason: "named" }],
        });
        expect(
            fresh.some(
                (item) =>
                    item.evidence?.departure &&
                    typeof item.evidence.departure === "object" &&
                    "reason" in item.evidence.departure &&
                    item.evidence.departure.reason === "voice"
            )
        ).toBe(true);
    });

    test("suggest persists a final goodbye identified by the current voice pass", async () => {
        const { store, record, meeting, opened, config } = await runnerFixture({
            participants: [
                { name: "River Example", self: true, from: ["fixture"], firstSeenSec: 0 },
                { name: "Sky Example", from: ["fixture"], firstSeenSec: 0 },
                { name: "Lake Example", from: ["fixture"], firstSeenSec: 0 },
            ],
        });
        meeting.transcript = [
            { startSec: 2400, speaker: "Remote", text: "I have to go now." },
            { startSec: 2500, speaker: "Other", text: "We can continue." },
        ];
        config.global.speakerLabels.voice.enabled = true;
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue({
                segments: [{ startSec: 0, endSec: 2600, channel: "system" }],
                speaking: [],
                files: [],
            })
        );
        const labelers = await import("./index");
        spies.push(
            spyOn(labelers, "proposeSpeakerLabels").mockResolvedValue([
                { labeler: "voice", index: 0, seat: "call", person: "Sky Example", score: 0.82, reason: "named" },
            ])
        );
        await runSuggest({ store, record, rules: ["speakers"] });
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        expect(reopened.participants[1]?.stays).toEqual([
            { fromSec: 0, toSec: 2400, source: "platform-roster", leaveSource: "goodbye", confidence: 0.8 },
        ]);
        expect(reopened.participants[2]?.stays?.[0]?.toSec).toBeUndefined();
    });

    test("a late roster speaker's goodbye survives an unavailable attendance override", async () => {
        const { store, record, meeting, opened } = await runnerFixture({
            platform: "teams",
            participants: [
                { name: "River Example", self: true, from: ["platform-roster"], firstSeenSec: 0 },
                { name: "Lake Example", from: ["platform-roster"], firstSeenSec: 0 },
                { name: "Sky Example", from: ["platform-roster"], firstSeenSec: 600 },
                { name: "Reed Example", from: ["platform-roster"], firstSeenSec: 0 },
            ],
        });
        meeting.transcript = [
            { speaker: "River Example", startSec: 0, text: "Welcome to the meeting." },
            { speaker: "Call", startSec: 601, text: "Hello!" },
            { speaker: "River Example", startSec: 2396, text: "I have to go now." },
            { speaker: "Call", startSec: 2398, text: "See you later." },
            { speaker: "River Example", startSec: 2400, text: "Thanks, bye." },
            { speaker: "Call", startSec: 2480, text: "Which part of the proposal should we discuss next?" },
        ];
        const evidence = {
            segments: [{ startSec: 0, endSec: 2500, channel: "system" as const }],
            speaking: [
                { tSec: 1, speaking: ["Lake Example"], muted: ["Reed Example"] },
                { tSec: 602, speaking: ["Sky Example"] },
                { tSec: 603, speaking: [], speakingUnknown: true },
                { tSec: 2481, speaking: ["Lake Example"] },
            ],
            files: [],
        };
        spies.push(
            spyOn(opened, "suggestionPresence").mockResolvedValue(undefined),
            spyOn(opened, "evidence").mockResolvedValue(evidence)
        );
        const suggest = (current: MeetingRecord) =>
            runSuggest({ store, record: current, rules: ["speakers", "evidence"], attendance: "teams" });
        await suggest(record);
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        expect(reopened.participants[2].stays).toEqual([
            { fromSec: 600, toSec: 2400, source: "platform-roster", leaveSource: "goodbye", confidence: 0.65 },
        ]);
        expect(
            reopened.participants
                .filter((person) => person.name !== "Sky Example")
                .every((person) => person.stays?.[0]?.toSec === undefined)
        ).toBe(true);
        expect(
            reopened.items.some(
                (item) =>
                    item.kind === "speaker-range" &&
                    item.rules.includes(MeetingRule.LeavePhrase) &&
                    item.label === "River Example" &&
                    item.fromSec === 2400 &&
                    item.speaker === "Sky Example"
            )
        ).toBe(true);

        // Two previously heard callers could have said the unnamed farewell.
        evidence.speaking.splice(3, 0, { tSec: 900, speaking: ["Reed Example"] });
        await suggest(reopened);
        expect(new MeetingStore(store.storage).read(record.id)!.participants[2].stays?.[0]?.toSec).toBeUndefined();
    });

    test("a corroborated named farewell closes raw presence and later speaker choices at the final goodbye", async () => {
        const leaver = "Sky Example";
        const open = OpenedMeeting.of;
        const { store, record, meeting, opened, config } = await runnerFixture({
            participants: [
                { name: "River Example", self: true, from: ["platform-roster"], firstSeenSec: 0 },
                { name: leaver, from: ["platform-roster"], firstSeenSec: 60 },
                { name: "Lake Example", from: ["platform-roster"], firstSeenSec: 0 },
                { name: "Reed Example", from: ["platform-roster"], firstSeenSec: 0 },
            ],
        });
        meeting.transcript = [
            { speaker: "Lake Example", startSec: 0, text: "Here are the plans." },
            { speaker: leaver, startSec: 65, text: "Where are we in the agenda?" },
            { speaker: leaver, startSec: 300, text: "I need to leave." },
            { speaker: "River Example", startSec: 301, text: "Okay." },
            { speaker: leaver, startSec: 303, text: "Díky, čau." },
            { speaker: "River Example", startSec: 304, text: "Čau." },
            { speaker: leaver, startSec: 320, text: "I will take the remaining questions on the proposal." },
            { speaker: "River Example", startSec: 330, text: "Thanks." },
        ];
        const evidence = {
            selfName: "River Example",
            segments: [{ startSec: 0, endSec: 340, channel: "system" as const }],
            speaking: [
                { tSec: 0, speaking: ["Lake Example"] },
                { tSec: 65, speaking: [leaver] },
                { tSec: 320, speaking: ["Reed Example"] },
            ],
            files: [],
        };
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue(evidence),
            spyOn(opened, "suggestionPresence").mockResolvedValue(undefined)
        );
        const suggest = (current: MeetingRecord) =>
            runSuggest({ store, record: current, rules: ["speakers", "evidence"] });
        await suggest(record);
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        expect(
            reopened.items.find(
                (item) =>
                    item.kind === "speaker-range" &&
                    item.fromSec === 303 &&
                    item.rules.includes(MeetingRule.LeavePhrase)
            )
        ).toMatchObject({ speaker: leaver, toSec: 303 });
        const later = reopened.items.filter(
            (item) => (item.kind === "speaker-range" || item.kind === "question") && item.toSec > 303
        );
        for (const item of later) {
            if (item.kind === "speaker-range") {
                expect(item.speaker).not.toBe(leaver);
                expect(item.candidates ?? []).not.toContain(leaver);
            } else if (item.kind === "question") {
                expect(item.choices ?? []).not.toContain(leaver);
            }
        }
        const reader = open(new MeetingStore(store.storage), reopened);
        spies.push(
            spyOn(reader, "meeting").mockResolvedValue(meeting),
            spyOn(reader, "evidence").mockResolvedValue(evidence),
            spyOn(reader, "energy").mockResolvedValue({}),
            spyOn(reader, "config").mockResolvedValue(config)
        );
        const presence = await reader.presence();
        expect(presence?.find((stay) => stay.name === leaver)?.toSec).toBe(303);
        const raw = rawMeeting({ record: reopened, meeting, evidence, presence, points: [] });
        expect(raw.people.find((person) => person.name === leaver)?.stays).toEqual([
            { fromSec: 60, toSec: 303, source: "platform-roster", leaveSource: "goodbye", confidence: 0.65 },
        ]);
        expect(raw.lines.find((line) => line.fromSec === 300)?.present).toContain(leaver);
        expect(raw.lines.filter((line) => line.fromSec > 303).map((line) => line.present.includes(leaver))).toEqual([
            false,
            false,
            false,
        ]);

        // A label recycled after departure is harmless. A good later observation of the same person is a veto.
        evidence.speaking.push({ tSec: 331, speaking: [leaver] });
        await suggest(reopened);
        expect(new MeetingStore(store.storage).read(record.id)!.participants[1].stays?.[0]?.toSec).toBeUndefined();
    });

    test("voice names carry their source and score through transcript, rows and listen; human names do not", async () => {
        const { record, meeting, config } = await runnerFixture();
        meeting.transcript = [0, 10].map((startSec) => ({
            speaker: "Speaker 1",
            startSec,
            text: "We should decide what to do next.",
        }));
        const fresh = suggestItems({
            record,
            meeting,
            rules: ["speakers"],
            now: START,
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            labels: [0, 1].map((index) => ({
                labeler: "voice",
                index,
                seat: "call",
                person: "Bob Example",
                score: 0.81,
                reason: "named",
            })),
        });
        record.items.push(...fresh);
        const corrected = correctTranscript({
            record,
            transcript: meeting.transcript,
            config,
            format: "txt",
            withSuggested: true,
        });
        expect(corrected.entries[0]).toMatchObject({ nameSource: "voice", nameScore: 0.81 });
        expect(transcriptTextLines(groupTurns(corrected.entries), true).join("\n")).toContain("by voice 0.81");
        expect(transcriptMarkdown(groupTurns(corrected.entries), true)).toContain("by voice 0.81");
        const range = record.items.find((item) => item.kind === "speaker-range")!;
        expect(reviewRow(record, range).what).toContain("by voice 0.81");
        const question = {
            id: "i90",
            kind: "question" as const,
            about: "speaker" as const,
            status: "suggested" as const,
            fromSec: 0,
            toSec: 10,
            question: "Who speaks?",
            choices: ["Bob Example", "Alice Example"],
            decides: [range.id],
            rules: [],
            suggestedAt: START,
        };
        record.items.push(question);
        expect(questionView(record, question, corrected.entries, 240).question).toContain("by voice 0.81");
        expect(reviewRow(record, question, corrected.entries).parts).toContainEqual(
            expect.objectContaining({
                kind: "asks",
                pieces: expect.arrayContaining([
                    expect.objectContaining({ text: expect.stringContaining("by voice 0.81") }),
                ]),
            })
        );
        range.status = "confirmed";
        const human = correctTranscript({
            record,
            transcript: meeting.transcript,
            config,
            format: "txt",
            withSuggested: true,
        });
        expect(human.entries[0]?.nameSource).toBeUndefined();
        expect(
            correctTranscript({ record, transcript: meeting.transcript, config, format: "txt" }).entries[1]?.nameSource
        ).toBeUndefined();
        record.speakers.assignments = [
            { id: "a1", label: "Speaker 1", fromSec: 10.2, toSec: 10.2, person: "Carol Example", at: START },
        ];
        const assigned = correctTranscript({
            record,
            transcript: meeting.transcript,
            config,
            format: "txt",
            withSuggested: true,
        });
        expect(assigned.entries[1]?.nameSource).toBeUndefined();
    });

    test("the registry reads channels and seat attendance, respects seat times, and honors disabled labelers", async () => {
        const { opened, meeting, config } = await runnerFixture({
            seats: { room: ["Alice Example"], remote: [{ name: "Bob Example", fromSec: 15 }] },
        });
        meeting.transcript = [0, 10, 20, 30].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "A line." }));
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue({
                segments: [
                    { startSec: 0, endSec: 10, channel: "mic" },
                    { startSec: 10, endSec: 30, channel: "system" },
                ],
                speaking: [],
                files: [],
            }),
            spyOn(opened, "presence").mockResolvedValue([
                { name: "Alice Example", fromSec: 0, toSec: 35 },
                { name: "Bob Example", fromSec: 0, toSec: 35 },
            ])
        );
        const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels);
        expect(labels.map((label) => [label.index, label.seat, label.person])).toEqual([
            [0, "mic", "Alice Example"],
            [1, "call", undefined],
            [2, "call", "Bob Example"],
        ]);
        config.global.speakerLabels.seat.enabled = false;
        expect(await proposeSpeakerLabels(opened, config.global.speakerLabels)).toEqual([]);
    });

    test("a stay a person stated bounds a room seat: no line before the join or after the leave is theirs", async () => {
        const stay = (source: "hand" | "platform-roster") => ({ fromSec: 10, toSec: 20, source, confidence: 1 });
        const { opened, meeting, config } = await runnerFixture({
            seats: { room: ["Alice Example"], remote: [] },
            participants: [{ name: "Alice Example", from: ["user"], stays: [stay("hand")] }],
        });
        meeting.transcript = [0, 10, 20].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "A line." }));
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue({
                segments: [{ startSec: 0, endSec: 30, channel: "mic" }],
                speaking: [],
                files: [],
            })
        );
        const named = async () =>
            (await proposeSpeakerLabels(opened, config.global.speakerLabels)).map((label) => [
                label.index,
                label.person,
            ]);
        expect(await named()).toEqual([
            [0, undefined],
            [1, "Alice Example"],
            [2, undefined],
        ]);
        // A platform roster's stay is the call's; a person in the room does not follow it.
        opened.record.participants[0]!.stays = [stay("platform-roster")];
        expect(await named()).toEqual([
            [0, "Alice Example"],
            [1, "Alice Example"],
            [2, "Alice Example"],
        ]);
    });

    test("an attended person with no seat entry shares the call seat, so the listed remote person is not named", async () => {
        const { opened, meeting, config } = await runnerFixture({
            seats: { room: ["Alice Example"], remote: [{ name: "Bob Example" }] },
        });
        meeting.transcript = [0, 10].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "A line." }));
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue({
                segments: [
                    { startSec: 0, endSec: 10, channel: "mic" },
                    { startSec: 10, endSec: 20, channel: "system" },
                ],
                speaking: [],
                files: [],
            }),
            spyOn(opened, "presence").mockResolvedValue([
                { name: "Alice Example", fromSec: 0, toSec: 25 },
                { name: "Bob Example", fromSec: 0, toSec: 25 },
                { name: "Carol Example", fromSec: 0, toSec: 25 },
            ])
        );
        const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels);
        expect(labels.map((label) => [label.seat, label.person, label.reason])).toEqual([
            ["mic", "Alice Example", "seat-of-one"],
            ["call", undefined, "seat-shared"],
        ]);
    });

    test("a voice name a person rejected (Not this person) is not suggested again for that line", async () => {
        const { record, meeting } = await runnerFixture();
        meeting.speakers = [{ name: "Speaker 1", origin: "platform", speakerId: 1 }];
        meeting.transcript = [{ speaker: "Speaker 1", speakerId: 1, startSec: 4, text: "A line." }];
        const named: LineLabel = {
            labeler: "voice",
            index: 0,
            seat: "call",
            person: "Bob Example",
            reason: "named",
            score: 0.71,
        };
        const inputs = {
            record,
            meeting,
            labels: [named],
            rules: ["speakers" as const],
            dictionary: { abbrExpansion: "every" as const, entries: [] },
            sourceWords: [],
            now: START,
        };
        const first = suggestItems(inputs).find((item) => item.kind === "speaker-range");
        expect(first?.speaker).toBe("Bob Example");
        expect(first?.rules).toContain(MeetingRule.VoiceEmbedding);
        expect(reviewRow(record, first!).choices.map((choice) => [choice.label, choice.action.kind])).toContainEqual([
            "Not this person",
            "reject",
        ]);
        record.items.push({ ...first!, status: "rejected", decidedAt: START });
        expect(suggestItems(inputs).filter((item) => item.kind === "speaker-range")).toEqual([]);
        const other = suggestItems({ ...inputs, labels: [{ ...named, person: "Carol Example" }] });
        expect(other.find((item) => item.kind === "speaker-range")?.speaker).toBe("Carol Example");
    });

    test("labels win over platform and reference names; confirmed ranges remain unchanged", async () => {
        const { record, meeting, config } = await runnerFixture();
        meeting.speakers = [{ name: "Alice Example", origin: "platform", speakerId: 1 }];
        meeting.transcript = [{ speaker: "Alice Example", speakerId: 1, startSec: 0, text: "A line." }];
        record.speakers.labels["Alice Example"] = "Carol Example";
        const labels: LineLabel[] = [
            { labeler: "seat", index: 0, seat: "call", person: "Bob Example", reason: "seat-of-one", score: 0.91 },
        ];
        const inputs = {
            record,
            meeting,
            labels,
            rules: ["speakers" as const],
            dictionary: { abbrExpansion: "every" as const, entries: [] },
            sourceWords: [],
            now: START,
        };
        const fresh = suggestItems(inputs);
        const range = fresh.find((item) => item.kind === "speaker-range");
        expect(range?.speaker).toBe("Bob Example");
        expect(range?.confidence).toBe(0.91);
        expect(range?.evidence?.score).toBe(0.91);
        record.items.push(...fresh);
        expect(
            correctTranscript({ record, transcript: meeting.transcript, config, format: "txt", withSuggested: true })
                .entries[0]?.speaker
        ).toBe("Bob Example");
        expect(suggestItems(inputs)).toEqual([]);
        if (!range) {
            throw new Error("missing label range");
        }
        range.status = "confirmed";
        const before = structuredClone(range);
        expect(suggestItems({ ...inputs, labels: [{ ...labels[0]!, person: "Carol Example" }] })).toEqual([]);
        expect(range).toEqual(before);
    });

    test("R3 an agreeing channel rule joins the seat but an ineligible name cannot reopen the line", async () => {
        const { record, meeting } = await runnerFixture({
            participants: [{ name: "Alice Example", self: true, from: ["fixture"] }],
        });
        meeting.transcript = [{ speaker: "Speaker 1", startSec: 0, text: "Yes." }];
        const inputs = {
            record,
            meeting,
            rules: ["evidence" as const],
            evidence: {
                selfName: "Alice Example",
                segments: [{ startSec: 0, endSec: 5, channel: "mic" as const }],
                speaking: [],
                files: [],
            },
            energyMicShare: () => 1,
            dictionary: { abbrExpansion: "every" as const, entries: [] },
            sourceWords: [],
            now: START,
        };
        const labels: LineLabel[] = [
            { labeler: "seat", index: 0, seat: "mic", person: "Alice Example", reason: "seat-of-one" },
        ];
        const agreed = suggestItems({ ...inputs, labels }).filter((item) => item.kind === "speaker-range");
        expect(agreed).toHaveLength(1);
        expect(agreed[0]?.rules).toContain(MeetingRule.Attendance);
        expect(agreed[0]?.rules).toContain(MeetingRule.Channel);
        const fresh = suggestItems({ ...inputs, labels: [{ ...labels[0]!, person: "Bob Example" }] });
        const ranges = fresh.filter((item) => item.kind === "speaker-range");
        const questions = fresh.filter((item) => item.kind === "question");
        expect(ranges).toHaveLength(1);
        expect(ranges[0]?.speaker).toBe("Alice Example");
        expect(ranges[0]?.candidates ?? []).not.toContain("Bob Example");
        expect(questions).toHaveLength(0);
        record.items.push(...fresh);
        expect(suggestItems({ ...inputs, labels: [{ ...labels[0]!, person: "Bob Example" }] })).toEqual([]);
    });

    test("runSuggest saves seat proposals once and a reopened store adds none on the second pass", async () => {
        const { store, record, opened, meeting } = await runnerFixture({
            seats: { room: ["Alice Example"], remote: [{ name: "Bob Example" }] },
        });
        meeting.transcript = [0, 10].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "A line." }));
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue({
                segments: [{ startSec: 0, endSec: 15, channel: "mic" }],
                speaking: [],
                files: [],
            }),
            spyOn(opened, "presence").mockResolvedValue([{ name: "Alice Example", fromSec: 0, toSec: 15 }])
        );
        const first = await runSuggest({ store, record, rules: ["speakers"] });
        expect(first.fresh.filter((item) => item.kind === "speaker-range")).toHaveLength(2);
        const reopened = new MeetingStore(store.storage).read(record.id)!;
        expect(reopened.items.filter((item) => item.kind === "speaker-range").map((item) => item.speaker)).toEqual([
            "Alice Example",
            "Alice Example",
        ]);
        const second = await runSuggest({ store, record: reopened, rules: ["speakers"] });
        expect(second.fresh).toEqual([]);
        expect(new MeetingStore(store.storage).read(record.id)?.items).toEqual(reopened.items);
    });

    async function twoLineSeatFixture() {
        const fixture = await runnerFixture({ seats: { room: ["Alice Example"], remote: [{ name: "Bob Example" }] } });
        fixture.meeting.transcript = [0, 10].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "A line." }));
        spies.push(
            spyOn(fixture.opened, "evidence").mockResolvedValue({
                segments: [{ startSec: 0, endSec: 15, channel: "mic" }],
                speaking: [],
                files: [],
            }),
            spyOn(fixture.opened, "presence").mockResolvedValue([{ name: "Alice Example", fromSec: 0, toSec: 15 }])
        );
        return fixture;
    }

    test("a rerun on the same inputs leaves the record file as it was, byte for byte", async () => {
        const { store, record } = await twoLineSeatFixture();
        await runSuggest({ store, record, rules: ["speakers"] });
        const saved = readFileSync(store.path(record.id));
        const second = await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers"] });
        const third = await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers"] });
        expect([second.fresh, third.fresh]).toEqual([[], []]);
        expect(readFileSync(store.path(record.id))).toEqual(saved);
    });

    test("an answer saved while the pass plans makes it plan again: the answer stays and its stated range wins", async () => {
        const { store, record } = await twoLineSeatFixture();
        const answer = meetingItemSchema.parse({
            id: "i90",
            kind: "speaker-range",
            status: "suggested",
            rules: [MeetingRule.User],
            suggestedAt: START,
            label: "Speaker 1",
            fromSec: 0,
            toSec: 0,
            speaker: "Bob Example",
        });
        const update = store.update.bind(store);
        let answered = false;
        // The answer lands after the pass took its snapshot and before its write takes the record's lock.
        const saves = spyOn(store, "update").mockImplementation(async (id, change, mutate, beside) => {
            if (!answered) {
                answered = true;
                await update(id, { command: "listen", change: "fixture answer" }, (current) => {
                    current.items.push(answer);
                });
            }
            return update(id, change, mutate, beside);
        });
        spies.push(saves);
        const result = await runSuggest({ store, record, rules: ["speakers"] });
        expect(saves).toHaveBeenCalledTimes(2);
        const saved = new MeetingStore(store.storage).read(record.id)!;
        expect(saved.items.find((item) => item.id === "i90")).toEqual(answer);
        const firstLine = saved.items.filter(
            (item) => item.kind === "speaker-range" && item.status !== "rejected" && item.fromSec === 0
        );
        expect(strongestRange(firstLine)).toMatchObject({ id: "i90", speaker: "Bob Example" });
        expect(result.fresh.map((item) => item.kind === "speaker-range" && item.speaker)).toContain("Alice Example");
    });
});

describe("a voice that changes its mind between passes", () => {
    const alice = "Alice Example";
    const bob = "Bob Example";

    async function voiceFixture(items: MeetingRecord["items"] = []) {
        const fixture = await runnerFixture({ seats: { room: [alice, bob], remote: [] }, items });
        fixture.meeting.transcript = [0, 10].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "A line." }));
        const stays = [alice, bob].map((name) => ({ name, fromSec: 0, toSec: 15 }));
        const labels = spyOn(labelers, "proposeSpeakerLabels");
        spies.push(
            spyOn(fixture.opened, "evidence").mockResolvedValue({
                segments: [{ startSec: 0, endSec: 15, channel: "mic" }],
                speaking: [],
                files: [],
            }),
            spyOn(fixture.opened, "presence").mockResolvedValue(stays),
            labels
        );
        const { store, record } = fixture;
        const pass = async (label: LineLabel) => {
            labels.mockResolvedValue([label]);
            return runSuggest({ store, record: store.read(record.id)!, rules: ["speakers"] });
        };
        const firstLine = () =>
            store
                .read(record.id)!
                .items.flatMap((item) =>
                    item.kind === "speaker-range" && item.fromSec === 0
                        ? [{ id: item.id, status: item.status, speaker: item.speaker, candidates: item.candidates }]
                        : []
                );
        return { store, record, pass, firstLine };
    }

    const voice = (person: string, score: number): LineLabel => ({
        labeler: "voice",
        index: 0,
        seat: "mic",
        reason: "named",
        person,
        score,
        margin: 0.3,
    });

    test("replace: a confident new name takes over the pass's own earlier one in place; A, B, A ends on A with one range", async () => {
        const { store, record, pass, firstLine } = await voiceFixture();
        await pass(voice(alice, 0.9));
        expect(firstLine()).toEqual([{ id: "i1", status: "suggested", speaker: alice, candidates: undefined }]);
        await pass(voice(bob, 0.9));
        expect(firstLine()).toEqual([{ id: "i1", status: "suggested", speaker: bob, candidates: undefined }]);
        await pass(voice(alice, 0.9));
        expect(firstLine()).toEqual([{ id: "i1", status: "suggested", speaker: alice, candidates: undefined }]);
        const saved = readFileSync(store.path(record.id));
        const again = await pass(voice(alice, 0.9));
        expect(again.fresh).toEqual([]);
        expect(readFileSync(store.path(record.id))).toEqual(saved);
        expect(store.read(record.id)!.items.filter((item) => item.kind === "question")).toEqual([]);
    });

    test("question: a new name below the apply threshold stands beside the earlier one as A or B", async () => {
        const { pass, firstLine } = await voiceFixture();
        await pass(voice(alice, 0.9));
        await pass(voice(bob, 0.5));
        const line = firstLine();
        expect(line[0]).toEqual({ id: "i1", status: "suggested", speaker: alice, candidates: undefined });
        expect(line.slice(1)).toEqual([
            { id: expect.any(String), status: "suggested", speaker: undefined, candidates: [bob, alice] },
        ]);
    });

    test("question: a seat that disagrees with the earlier voice name asks instead of replacing it", async () => {
        const { pass, firstLine } = await voiceFixture();
        await pass(voice(alice, 0.9));
        await pass({ labeler: "seat", index: 0, seat: "mic", person: bob, reason: "seat-of-one" });
        const line = firstLine();
        expect(line[0]).toMatchObject({ id: "i1", speaker: alice });
        expect(line.at(-1)).toMatchObject({ speaker: undefined, candidates: [bob, alice] });
    });

    test("question: an earlier name that the attendance also backed is not the voice's alone, so a new voice name asks", async () => {
        const backed = meetingItemSchema.parse({
            id: "i1",
            kind: "speaker-range",
            status: "suggested",
            rules: [MeetingRule.VoiceEmbedding, MeetingRule.Attendance],
            suggestedAt: START,
            label: "Speaker 1",
            fromSec: 0,
            toSec: 0,
            speaker: alice,
            confidence: 0.9,
            evidence: { labeler: "voice", reason: "named", seat: "mic", transcriptLine: 0, endSec: 10 },
        });
        const { pass, firstLine } = await voiceFixture([backed]);
        await pass(voice(bob, 0.9));
        const line = firstLine();
        expect(line[0]).toMatchObject({ id: "i1", status: "suggested", speaker: alice });
        expect(line.at(-1)).toMatchObject({ speaker: undefined, candidates: [bob, alice] });
    });

    test("a range a person stated keeps the line whatever the voice says", async () => {
        const stated = meetingItemSchema.parse({
            id: "i1",
            kind: "speaker-range",
            status: "suggested",
            rules: [MeetingRule.User],
            suggestedAt: START,
            label: "Speaker 1",
            fromSec: 0,
            toSec: 0,
            speaker: alice,
        });
        const { pass, firstLine } = await voiceFixture([stated]);
        await pass(voice(bob, 0.95));
        expect(firstLine()).toEqual([{ id: "i1", status: "suggested", speaker: alice, candidates: undefined }]);
    });
});

describe("voice support on seat lines", () => {
    const owner = "Alice Example";
    const project = "voice-support-fixture";
    let previousHome: string;

    beforeEach(() => {
        previousHome = env.tools.getHome();
        env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "voice-support-")));
    });
    afterEach(() => env.testing.set("GENESIS_TOOLS_HOME", previousHome));

    function readyChannel(options: { embedding: number[]; fromSec: number; toSec: number; audioPath: string }) {
        const channel: ChannelEmbedding = {
            quality: "ready",
            model: "fixture-model",
            embedding: options.embedding,
            fromSec: options.fromSec,
            toSec: options.toSec,
            channel: 0,
            track: "raw-mic",
            source: { audioPath: options.audioPath, size: 13, mtimeMs: 1 },
        };
        return channel;
    }

    /** Alice alone on the microphone seat, one saved sample of her voice, and one embedding per transcript line. */
    async function seatVoiceFixture(vectors: number[][]) {
        const fixture = await runnerFixture({
            project,
            participants: [{ name: owner, self: true, from: ["fixture"] }],
            seats: { room: [owner], remote: [] },
        });
        const { store, record, opened, meeting } = fixture;
        const audioPath = join(store.folder(record.id), "fixture.wav");
        writeFileSync(audioPath, "fixture audio");
        const endSec = vectors.length * 5 + 10;
        meeting.transcript = vectors.map((_, index) => ({
            speaker: "Speaker 1",
            startSec: index * 5,
            // More than a filler (`STRANGER_FILLER_WORDS`): a stranger veto is asked about these lines.
            text: "A line of the fixture.",
        }));
        spies.push(
            spyOn(opened, "evidence").mockResolvedValue({
                segments: [{ startSec: 0, endSec, channel: "mic" }],
                speaking: [],
                files: [],
            }),
            spyOn(opened, "presence").mockResolvedValue([{ name: owner, fromSec: 0, toSec: endSec }]),
            spyOn(opened, "sound").mockResolvedValue({
                tracks: [],
                slice: (request) => ({
                    track: "source-mic",
                    path: audioPath,
                    channel: 0,
                    clock: "source",
                    fileFromSec: request.fromSec,
                    fileToSec: request.toSec,
                }),
            }),
            spyOn(voiceEmbedding, "embedVoiceLines").mockImplementation(async (input) =>
                input.spans.map((span) => ({
                    index: span.index,
                    channels: [
                        readyChannel({
                            embedding: vectors[span.index]!,
                            fromSec: span.fromSec,
                            toSec: span.toSec,
                            audioPath,
                        }),
                    ],
                }))
            )
        );
        addVoicePrint(
            project,
            owner,
            {
                meeting: "training",
                sourceSha: "digest",
                seat: "mic",
                track: "source-mic",
                fromSec: 0,
                toSec: 5,
                embedding: [1, 0],
                confirmedAt: START,
            },
            "fixture-model"
        );
        return fixture;
    }

    function storedRanges(store: MeetingStore, id: string) {
        return new MeetingStore(store.storage).read(id)!.items.filter((item) => item.kind === "speaker-range");
    }

    test("merge keeps the seat label and attaches the voice's support only when it names the seat's person", () => {
        const owned: LineLabel = { labeler: "seat", index: 0, seat: "mic", person: owner, reason: "seat-of-one" };
        const support = { person: owner, score: 0.82, samples: 21 };
        const voiced: LineLabel = {
            labeler: "voice",
            index: 0,
            seat: "mic",
            person: owner,
            reason: "named",
            score: 0.8,
            voiceSupport: support,
        };
        expect(
            mergeLineLabels(
                new Map([
                    ["seat", [owned]],
                    ["voice", [voiced]],
                ])
            )
        ).toEqual([{ ...owned, voiceSupport: support }]);
        const elsewhere: LineLabel = { ...voiced, voiceSupport: { ...support, person: "Bob Example" } };
        expect(
            mergeLineLabels(
                new Map([
                    ["seat", [owned]],
                    ["voice", [elsewhere]],
                ])
            )
        ).toEqual([owned]);
        const veto: LineLabel = {
            labeler: "voice",
            index: 0,
            seat: "mic",
            reason: "not-the-seat-person",
            score: 0.1,
            next: { person: owner, score: 0.1 },
        };
        expect(
            mergeLineLabels(
                new Map([
                    ["seat", [owned]],
                    ["voice", [veto]],
                ])
            )
        ).toEqual([veto]);
    });

    test("a seat line whose voice matches the seat person carries voiceSupport and keeps confidence 0.95", async () => {
        const { store, record, opened, config } = await seatVoiceFixture([
            [1, 0],
            [0.96, 0.28],
        ]);
        const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels);
        expect(labels.map(({ labeler, reason, person, score }) => [labeler, reason, person, score])).toEqual([
            ["seat", "seat-of-one", owner, undefined],
            ["seat", "seat-of-one", owner, undefined],
        ]);
        expect(labels[0]?.voiceSupport).toEqual({ person: owner, score: 1, samples: 1 });
        expect(labels[1]?.voiceSupport).toMatchObject({ person: owner, samples: 1 });
        expect(labels[1]?.voiceSupport?.score).toBeCloseTo(0.96, 6);

        await runSuggest({ store, record, rules: ["speakers"] });
        const ranges = storedRanges(store, record.id);
        expect(ranges.map((item) => [item.speaker, item.confidence, item.rules])).toEqual([
            [owner, 0.95, [MeetingRule.Attendance]],
            [owner, 0.95, [MeetingRule.Attendance]],
        ]);
        expect(ranges[0]?.evidence).toMatchObject({
            labeler: "seat",
            reason: "seat-of-one",
            voiceSupport: { person: owner, score: 1, samples: 1 },
        });
        expect(ranges[0]?.evidence?.score).toBeUndefined();
    });

    test("a stranger's line on the seat still gets not-the-seat-person while the owner's lines carry support", async () => {
        const { opened, config } = await seatVoiceFixture([
            [1, 0],
            [0, 1],
            [1, 0],
        ]);
        const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels);
        expect(labels.map(({ labeler, reason, person }) => [labeler, reason, person])).toEqual([
            ["seat", "seat-of-one", owner],
            ["voice", "not-the-seat-person", undefined],
            ["seat", "seat-of-one", owner],
        ]);
        expect(labels[1]).toMatchObject({ score: 0, next: { person: owner, score: 0 } });
        expect(labels.map((label) => label.voiceSupport?.person)).toEqual([owner, undefined, owner]);
    });

    test("with supportOnSeatLines off the labels are today's: the same seats and vetoes, no support", async () => {
        expect(meetingsConfigSchema.parse({}).global.speakerLabels.voice.supportOnSeatLines).toBe(true);
        const { opened, config } = await seatVoiceFixture([
            [1, 0],
            [0, 1],
            [1, 0],
        ]);
        const on = await proposeSpeakerLabels(opened, config.global.speakerLabels);
        config.global.speakerLabels.voice.supportOnSeatLines = false;
        const off = await proposeSpeakerLabels(opened, config.global.speakerLabels);
        expect(on.filter((label) => label.voiceSupport)).toHaveLength(2);
        expect(off.filter((label) => label.voiceSupport)).toEqual([]);
        expect(on.map((label): LineLabel => ({ ...label, voiceSupport: undefined }))).toEqual(off);
    });

    test("a rerun adds the voice's support to the stored seat proposal and takes it away when the setting is off", async () => {
        const { store, record, config } = await seatVoiceFixture([
            [1, 0],
            [1, 0],
        ]);
        config.global.speakerLabels.voice.supportOnSeatLines = false;
        await runSuggest({ store, record, rules: ["speakers"] });
        const before = storedRanges(store, record.id);
        expect(before.map((item) => item.evidence?.voiceSupport)).toEqual([undefined, undefined]);

        config.global.speakerLabels.voice.supportOnSeatLines = true;
        const second = await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers"] });
        expect(second.fresh).toEqual([]);
        const supported = storedRanges(store, record.id);
        expect(supported.map((item) => [item.id, item.status, item.confidence])).toEqual(
            before.map((item) => [item.id, "suggested", 0.95])
        );
        expect(supported.map((item) => item.evidence?.voiceSupport)).toEqual([
            { person: owner, score: 1, samples: 1 },
            { person: owner, score: 1, samples: 1 },
        ]);

        config.global.speakerLabels.voice.supportOnSeatLines = false;
        await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers"] });
        expect(storedRanges(store, record.id)).toEqual(before);
    });

    test("a pass records a labeler's finding beside an agent's one-line range for the same person, and the line then shows the name plainly", async () => {
        const alice = "Alice Example";
        const { record, meeting, config } = await runnerFixture();
        meeting.transcript = [{ speaker: "Speaker 1", startSec: 0, text: "A line." }];
        const stated = meetingItemSchema.parse({
            kind: "speaker-range",
            id: "i1",
            status: "suggested",
            label: "Speaker 1",
            fromSec: 0,
            toSec: 0,
            speaker: alice,
            confidence: 0.5,
            rules: [MeetingRule.Agent],
            suggestedAt: START,
            evidence: { transcriptLine: 0 },
        });
        const voice = (next?: number): LineLabel => ({
            labeler: "voice",
            index: 0,
            seat: "call",
            person: alice,
            reason: "named",
            score: 0.6,
            ...(next === undefined ? {} : { next: { person: "Bob Example", score: next } }),
        });
        const pass = (options: {
            label: LineLabel;
            items?: MeetingRecord["items"];
            fusion?: "independent" | "off";
        }) => {
            const held = { ...record, items: structuredClone(options.items ?? [stated]) };
            suggestItems({
                record: held,
                meeting,
                labels: [options.label],
                rules: ["speakers"],
                dictionary: { abbrExpansion: "every", entries: [] },
                sourceWords: [],
                now: "2026-11-01T11:00:00.000Z",
                ...(options.fusion ? { fusion: { mode: options.fusion } } : {}),
            });
            const shown = correctTranscript({
                record: held,
                transcript: meeting.transcript,
                config,
                format: "json",
                withSuggested: true,
            }).entries[0];
            const kept = held.items.find((item) => item.id === "i1");
            // The agent's own confidence and rules stay the agent's in the record the pass planned.
            if (kept) {
                expect(kept).toMatchObject({ confidence: 0.5, rules: [MeetingRule.Agent] });
            }

            return { agreeing: kept?.evidence?.agreeing, speaker: shown?.speaker };
        };

        // The agent said 50 %, the voice led its rival by 0.3 with 0.6: together 0.8, over the 0.7 threshold.
        expect(pass({ label: voice(0.3) })).toEqual({ agreeing: { voice: 0.6 }, speaker: alice });

        // Negative controls: a voice with no rival, a lead under speakerLabels.fusion.voiceMargin, fusion off, and a
        // rule's range that named the person on the line before the agent stated it (the agent could have read it).
        const guess = { agreeing: undefined, speaker: "[Alice Example: 50 %]" };
        expect(pass({ label: voice() })).toEqual(guess);
        expect(pass({ label: voice(0.5) })).toEqual(guess);
        expect(pass({ label: voice(0.3), fusion: "off" })).toEqual(guess);
        const older = meetingItemSchema.parse({
            ...stated,
            id: "i0",
            status: "rejected",
            rules: [MeetingRule.VoiceEmbedding],
            suggestedAt: "2026-11-01T09:00:00.000Z",
            evidence: { labeler: "voice", reason: "named", transcriptLine: 0, retired: "independent-voice" },
        });
        expect(pass({ label: voice(0.3), items: [older, stated] })).toEqual(guess);
        // A pass with no agreement takes an earlier one away.
        const agreed = meetingItemSchema.parse({
            ...stated,
            evidence: { transcriptLine: 0, agreeing: { voice: 0.6 } },
        });
        expect(pass({ label: voice(), items: [agreed] })).toEqual(guess);
    });

    test("a calibrated seat name keeps its own confidence and records a voice match that led a rival", async () => {
        const alice = "Alice Example";
        const { record, meeting, config } = await runnerFixture();
        meeting.transcript = [{ speaker: "Speaker 1", startSec: 0, text: "A line." }];
        const seat = (next?: number): LineLabel => ({
            labeler: "seat",
            index: 0,
            seat: "mic",
            person: alice,
            reason: "seat-of-one",
            score: 0.62,
            voiceSupport: {
                person: alice,
                score: 0.7,
                samples: 3,
                ...(next === undefined ? {} : { next: { person: "Bob Example", score: next } }),
            },
        });
        const pass = (label: LineLabel, fusion?: "off") => {
            const held = { ...record, items: [] as MeetingRecord["items"] };
            held.items.push(
                ...suggestItems({
                    record: held,
                    meeting,
                    labels: [label],
                    rules: ["speakers"],
                    dictionary: { abbrExpansion: "every", entries: [] },
                    sourceWords: [],
                    now: START,
                    ...(fusion ? { fusion: { mode: fusion } } : {}),
                })
            );
            const range = held.items.find((item) => item.evidence?.reason === "seat-of-one");
            const shown = correctTranscript({
                record: held,
                transcript: meeting.transcript,
                config,
                format: "json",
                withSuggested: true,
            }).entries[0];
            return [range?.confidence, range?.evidence?.agreeing, shown?.speaker];
        };

        expect(pass(seat(0.3))).toEqual([0.62, { voice: 0.7 }, alice]);
        // Negative controls: support that compared no rival, and fusion off.
        expect(pass(seat())).toEqual([0.62, undefined, "[Alice Example: 62 %]"]);
        expect(pass(seat(0.3), "off")).toEqual([0.62, undefined, "[Alice Example: 62 %]"]);
    });
});

describe("voice worker start", () => {
    test("normal starts Bun directly and clears background in the worker; background is taskpolicy -b", () => {
        expect(voiceWorkerStart("normal")).toEqual({ prefix: [], clearBackground: true });
        const background = voiceWorkerStart("background");
        expect(background.clearBackground).toBe(false);
        expect(background.prefix).toEqual(existsSync("/usr/sbin/taskpolicy") ? ["/usr/sbin/taskpolicy", "-b"] : []);
    });

    test("auto workers read the free cores once: a busy Mac gets one worker, idle cores up to four", async () => {
        const config = meetingsConfigSchema.parse({});
        let reads = 0;
        const reading = (idleCores: number) => async () => {
            reads++;
            return { performanceCores: 12, idleCores };
        };
        expect((await voiceWorkerSettings(config, reading(7.9))).workers).toBe(4);
        expect((await voiceWorkerSettings(config, reading(0.3))).workers).toBe(1);
        expect(reads).toBe(2);
        const fixed = meetingsConfigSchema.parse({
            global: { speakerLabels: { voice: { compute: { priority: "background", workers: 3 } } } },
        });
        const settings = await voiceWorkerSettings(fixed, reading(0));
        expect(settings.workers).toBe(3);
        expect(settings.clearBackground).toBe(false);
        expect(reads).toBe(2);
    });
});

test("legacy visibility with and without a supporting energy observation on one 51 percent turn", async () => {
    const render = async (level?: number) => {
        const { store, record } = await makeCall({ scenario: { ...ordinary, firstMicFraction: 0.51 } });
        const meter = spyOn(OpenedMeeting.prototype, "energy").mockResolvedValue(
            level === undefined ? {} : { share: (from) => (from === 0 ? level : 0) }
        );
        try {
            await runSuggest({ store, record, rules: ["speakers"] });
            return await observeCall({ store, record: store.read(record.id)! });
        } finally {
            meter.mockRestore();
        }
    };
    const missing = await render();
    const weak = await render(0.51);
    const positive = await render(0.9);
    const contrary = await render(0.2);
    const first = missing.lines[0]!;
    expect(first).toMatchObject({ name: "Alex Elm", disposition: "supported", score: 0.95 });
    expect(weak.lines[0]).toMatchObject({ key: first.key, disposition: "guess" });
    expect(positive.lines[0]).toMatchObject({ key: first.key, name: "Alex Elm", disposition: "supported" });
    expect(contrary.lines[0]?.name).not.toBe("Alex Elm");
    const promotion = (before: typeof weak, after: typeof weak) =>
        after.lines
            .filter((l, i) => l.disposition === "supported" && before.lines[i]?.disposition === "guess")
            .map((l) => l.key.line);
    // Characterize the bug without making the future policy true inside the adapter.
    expect(promotion(weak, missing)).toEqual([0]);
    expect(promotion(weak, weak)).toEqual([]);
    expect(missing.samples).toEqual(weak.samples);
    expect(missing.receipts).toEqual([]);
});

test("cancel after collection saves no suggestions and a retry writes exactly two", async () => {
    const { store, record } = await makeCall({ scenario: ordinary });
    const { participants: priorPeople, history: priorHistory, ...before } = store.read(record.id)!;
    let atCancellation = "";
    const controller = new AbortController();
    const update = store.update.bind(store);
    const saves = spyOn(store, "update").mockImplementation(async (id, history, mutate, beside) => {
        if (history.command === "suggest") {
            atCancellation = readFileSync(store.path(record.id), "utf8");
            controller.abort(new Error("cancel before save"));
        }
        return update(id, history, mutate, beside);
    });
    try {
        await expect(runSuggest({ store, record, rules: ["speakers"], signal: controller.signal })).rejects.toThrow(
            "cancel before save"
        );
        expect(atCancellation).not.toBe("");
        expect(readFileSync(store.path(record.id), "utf8")).toEqual(atCancellation);
        const { participants, history, ...after } = store.read(record.id)!;
        expect(history.slice(priorHistory.length).map((h) => h.command)).toEqual(["collect"]);
        expect(participants.map((p) => p.name)).toEqual(priorPeople.map((p) => p.name));
        expect(after).toEqual(before);
    } finally {
        saves.mockRestore();
    }
    await runSuggest({ store, record, rules: ["speakers"] });
    expect(new MeetingStore(store.storage).read(record.id)?.items.map((i) => i.id)).toEqual(["i1", "i2"]);
});

describe("anonymous turns on one measured route", () => {
    const turn = (group: string, fromSample: number, toSample: number) => ({ group, fromSample, toSample });
    const conversation = [turn("a", 0, 10), turn("b", 8, 15), turn("a", 15, 20), turn("c", 20, 30)];

    test("three voices permit permutation, overlap counts once per active voice, splits incur confusion", () => {
        const renamed = conversation.map((t) => ({ ...t, group: `other-${t.group}` }));
        expect(scoreTurns(conversation, renamed)).toMatchObject({
            referenceSamples: 32,
            overlapSamples: 2,
            missedSamples: 0,
            falseSamples: 0,
            confusionSamples: 0,
            fragments: 0,
        });
        expect(scoreTurns(conversation, [...renamed.slice(0, 2), turn("extra", 15, 20), renamed[3]!])).toMatchObject({
            confusionSamples: 5,
            fragments: 1,
        });
        expect(
            scoreTurns(conversation, [turn("a", 0, 10), turn("b", 10, 15), turn("a", 15, 20), turn("c", 20, 31)])
        ).toMatchObject({
            missedSamples: 2,
            missedOverlapSamples: 2,
            falseSamples: 1,
        });
        // A greedy choice of p for a loses b. The optimal choice covers 9 of 14 samples.
        expect(
            scoreTurns([turn("a", 0, 9), turn("b", 9, 14)], [turn("p", 0, 5), turn("q", 5, 9), turn("p", 9, 14)])
                .confusionSamples
        ).toBe(5);
    });

    test("words keep occurrence ids and simultaneous voices, even without timings or under echo", () => {
        const line = {
            fromSample: 0,
            toSample: 15,
            words: [
                { id: "1", text: "yes", timing: { fromSample: 1, toSample: 5 } },
                { id: "2", text: "yes", timing: { fromSample: 8, toSample: 10 } },
                { id: "3", text: "again" },
            ],
        };
        const aligned = alignTurns({
            line,
            turns: conversation,
            masks: [{ fromSample: 0, toSample: 5, kind: "echo" }],
        });
        expect(aligned.mixed).toBe(true);
        expect(aligned.counts).toEqual({ addressed: 3, aligned: 0, mixed: 1, unmeasured: 1, withheld: 1 });
        expect(aligned.words.map((w) => [w.id, w.text, w.groups, w.status])).toEqual([
            ["1", "yes", ["a"], "echo"],
            ["2", "yes", ["a", "b"], "mixed"],
            ["3", "again", ["a", "b"], "unmeasured"],
        ]);
        expect(alignTurns({ line, turns: conversation, masks: [] }).words[0]?.status).toBe("aligned");
        const repeated = { ...line, words: [line.words[0]!, { ...line.words[0]!, id: "4" }] };
        expect(alignTurns({ line: repeated, turns: conversation, masks: [] }).counts.unmeasured).toBe(2);
        expect(
            alignTurns({ line, turns: conversation, masks: [{ fromSample: 1, toSample: 5, kind: "playback" }] })
                .words[0]?.status
        ).toBe("playback");
    });

    test("captured proxy and native output differ from silence, cancellation and unavailable inputs", async () => {
        const pcm = VerifiedPcm.create(new Float32Array(32000), {
            sourceRevision: "a".repeat(64),
            pieceId: "piece",
            track: "source-mic",
            channel: 0,
            decodeOrigin: "0",
            sampleRate: 16000,
            fromSample: 80,
            clockMapId: "clock",
        });
        expect(capturedTurns({ pcm, lines: [turn("0", 80, 400)] })).toMatchObject({
            kind: "ok",
            turns: [turn("0", 80, 400)],
        });
        expect(capturedTurns({ pcm, lines: [] })).toMatchObject({ kind: "empty", reason: "none-observed" });
        expect(capturedTurns({ pcm, lines: [turn("0", 79, 400)] })).toMatchObject({ kind: "unavailable" });
        expect(nativeSegments(pcm, [])).toMatchObject({ kind: "empty", reason: "silence" });
        expect(
            nativeSegments(pcm, [
                { start: 0, end: 1, speaker: 0 },
                { start: 0.5, end: 1.5, speaker: 2 },
            ])
        ).toMatchObject({
            kind: "ok",
            turns: [turn("0", 80, 16080), turn("2", 8080, 24080)],
        });
        for (const broken of [
            undefined,
            {},
            [{ start: 1, end: 3, speaker: 1 }],
            [{ start: 1, end: 0, speaker: 1 }],
            [{ start: 0, end: 1, speaker: NaN }],
        ]) {
            expect(nativeSegments(pcm, broken).kind).toBe("unavailable");
        }
        const models = { segmentation: "/missing/segmentation", embedding: "/missing/embedding" };
        const request = { pcm, models, timeoutMs: 1000, lines: [turn("0", 80, 400)] };
        for (const adapter of diarizers.ids) {
            const engine = new MeetingEngine(substitute(modes.automatic, { operation: "diarize", adapter }));
            expect(engine.mode.parts.speech).toBe(adapter);
            expect(engine.diarizer.id).toBe(adapter);
            expect((await engine.diarizer.detect(request)).kind).toBe(adapter === "captured" ? "ok" : "unavailable");
        }
        expect(await detectTurns("global", { ...request, signal: AbortSignal.abort() })).toMatchObject({
            kind: "cancelled",
        });
        expect(await detectTurns("captured", request)).toMatchObject({ kind: "ok", pcmDigest: pcm.address.pcmDigest });
        expect((await detectTurns("global", request)).kind).toBe("unavailable");
        expect((await sherpaTurns({ pcm, models, timeoutMs: 1000 })).kind).toBe("unavailable");
        expect((await sherpaTurns({ pcm, models, timeoutMs: 1000, signal: AbortSignal.abort() })).kind).toBe(
            "cancelled"
        );
    });

    test("the actual planner keeps a mapped shared-device candidate for listening only", async () => {
        const people = ["Alice Example", "Bob Example", "Cara Example"];
        const { record, meeting } = await runnerFixture({
            participants: [{ name: people[0]!, self: true, from: ["wisprflow"] }],
            seats: { room: people, remote: [{ name: "Dana Example" }] },
        });
        meeting.transcript = [0, 10, 20].map((startSec) => ({ startSec, speaker: people[0]!, text: "Hello there." }));
        record.items.push(
            meetingItemSchema.parse({
                kind: "speaker-range",
                id: "i1",
                suggestedAt: START,
                label: people[0],
                fromSec: 0,
                toSec: 0,
                status: "confirmed",
                speaker: people[1],
                decision: {
                    previous: { status: "suggested" },
                    token: "t",
                    actor: { kind: "agent", harness: "fixture", session: null },
                },
            })
        );
        const features = meeting.transcript.map((_, index) => ({
            index,
            channels: [{ rms: 1, pitchHz: 135, lowBandShare: 0, tilt: 0, voicedShare: 1 }],
        }));
        const source = { record, transcript: meeting.transcript, features, channel: 0, micChannel: 0 };
        const lines = features.map(({ index }) => ({ index, group: "one", candidates: people, separation: 0.8 }));
        const projection: TurnProjection = { lines, mappingDigest: "a".repeat(64), anchorPolicy: "confirmed" };
        const run = (variant: TurnProjection) => projectTurnClusters({ ...source, projection: variant });
        expect(meetingVoiceAnchors(source)[0]?.actors).toEqual(["agent"]);
        expect(run({ ...projection, anchorPolicy: "human-only" })[1]?.cluster).toBeUndefined();
        expect(run({ ...projection, mappingDigest: "" })[1]?.cluster).toBeUndefined();
        const weakAnchor = lines.map((row) => (row.index === 0 ? { ...row, separation: 0.79 } : row));
        expect(run({ ...projection, lines: weakAnchor })[1]?.cluster).toBeUndefined();
        expect(
            run({
                ...projection,
                lines: lines.map((row) => (row.index === 1 ? { ...row, candidates: ["Cara Example"] } : row)),
            })[1]?.cluster
        ).toBeUndefined();
        const voice = run(projection);
        expect(voice[1]?.cluster).toMatchObject({ speaker: people[1], confidence: 0.8 });
        expect(voice.map(({ cluster: _, ...line }) => line)).toEqual(features);
        const plan = (input: voiceFeatures.LineVoice[]) =>
            suggestItems({
                record,
                meeting,
                rules: ["evidence"],
                dictionary: { abbrExpansion: "every", entries: [] },
                sourceWords: [],
                now: START,
                evidence: {
                    selfName: people[0],
                    segments: [{ startSec: 0, endSec: 30, channel: "mic" }],
                    speaking: [],
                    files: [],
                },
                energyMicShare: () => 0.95,
                voice: input,
            }).filter((item) => item.kind === "speaker-range");
        expect(plan(voice)).toContainEqual(
            expect.objectContaining({
                speaker: people[1],
                confidence: 0.7,
                evidence: expect.objectContaining({ listen: true }),
            })
        );
        expect(
            plan(run({ ...projection, lines: lines.map((row) => ({ ...row, separation: 0.79 })) })).some(
                (item) => item.speaker === people[1]
            )
        ).toBe(false);
        record.items.push(
            meetingItemSchema.parse({ ...record.items[0], id: "i2", speaker: people[2], fromSec: 10, toSec: 10 })
        );
        expect(run(projection)[2]?.cluster).toBeUndefined();
    });
});

describe("provisional occupancy and independent voice evidence", () => {
    const a = "Alice Example";
    const b = "Bob Example";
    const guest = "Cara Example";
    const model = `campplus:${"b".repeat(64)}`;
    const gate = { score: 0.9, margin: 0.15 };
    const facts: SpeakerFacts = {
        speaking: {},
        micShare: 1,
        energyMic: 1,
        muted: [a],
        seats: { room: [a, b], remote: [] },
    };
    const line = { index: 1, fromSec: 10, toSec: 12 };
    const occupancy = provisionalOccupancy({ line, before: facts, after: facts });
    const feature = (index: number, embedding: number[]): Extract<WindowEmbedding, { kind: "ok" }> => {
        const fromSample = index * 100;
        const toSample = fromSample + 100;
        return {
            kind: "ok",
            window: { fromSample, toSample, canTeach: false },
            embedding,
            model,
            encoder: "synthetic",
            pcmDigest: `sample-${index}`,
            address: {
                fromSample: 0,
                toSample: 10000,
                sourceRevision: "f".repeat(64),
                track: "source-mic",
                channel: 0,
                pieceId: "part",
                presentationId: "p1",
                lineageId: "source",
                sampleRate: 10,
                clockMapId: "clock",
                decodeOrigin: "0",
                pcmDigest: "route",
            },
        };
    };
    const references = [
        { person: a, id: "a", feature: feature(0, [1, 0]) },
        { person: b, id: "b", feature: feature(1, [0, 1]) },
    ];
    const target = (index: number, embedding: number[]): IdentityTarget => ({
        id: String(index),
        feature: feature(index, embedding),
        occupancy,
        group: "g",
        speech: "single",
        groupModelDigest: "b".repeat(64),
    });
    const weak = target(2, [0.85, 0.5]);
    const good = target(3, [1, 0]);
    const other = target(4, [1, 0]);
    const request = { model, references, gate, targets: [weak, good, other] };

    test("one bound detector drives the selected windows, eligibility and independent and group matches", async () => {
        const { fitPieceClock } = await import("../engine/signal/clock");
        const origin = { sourceRevision: "1".repeat(64), pieceId: "r", presentationId: "r", sampleRate: 10 };
        const markers = [0, 5, 10].map((transcriptSec) => ({ transcriptSec, sample: 10 * transcriptSec }));
        const measuring = { ...origin, markers, source: "source" as const, maxErrorSec: 0 };
        const missing = markers.slice();
        Reflect.deleteProperty(missing, 1);
        expect(fitPieceClock("fixed-offset", { ...measuring, markers: missing }).kind).toBe("unavailable");
        const fit = fitPieceClock("fixed-offset", measuring);
        if (fit.kind !== "ok") {
            throw new Error(fit.reason);
        }
        const pcm = VerifiedPcm.create(
            Float32Array.from({ length: 100 }, (_, i) => i / 100),
            {
                ...origin,
                fromSample: 0,
                track: "source-mic",
                channel: 0,
                decodeOrigin: "start",
                clockMapId: fit.value.id,
            }
        );
        const spans = [0, 3, 6].map((fromSec, index) => ({
            line: { index, fromSec, toSec: fromSec + 3 },
            before: facts,
            after: facts,
        }));
        const params = {
            turns: {
                request: {
                    pcm,
                    lines: [{ fromSample: 0, toSample: 90, group: "a" }],
                    models: { embedding: "absent", segmentation: "absent" },
                    timeoutMs: 1000,
                },
            },
            pcm,
            clock: fit.value,
            lines: spans,
            masks: [{ fromSample: 0, toSample: 90, kind: "speech" as const }],
            encoder: {
                model,
                id: "synthetic",
                sampleRate: 10,
                embed: ({ samples }: { samples: Float32Array }) => ({
                    kind: "ok" as const,
                    embedding: samples[0]! < 0.2 ? [0.85, 0.5] : [1, 0],
                }),
            },
            evidence: { gate, references },
        };
        const mode = substitute(substitute(modes.guarded, { operation: "sample", adapter: "exclusive-turn" }), {
            operation: "identity",
            adapter: "independent",
        });
        const independent = new MeetingEngine(mode);
        const first = await independent.compareRecording(params);
        expect(first.selected.map((w) => [w.fromSample, w.toSample])).toEqual([
            [1, 29],
            [31, 59],
            [61, 89],
        ]);
        expect(first.matches.map((row) => row.kind)).toEqual(["unresolved", "supported", "supported"]);
        const grouped = new MeetingEngine(substitute(mode, { operation: "identity", adapter: "group-supported" }));
        const second = await grouped.compareRecording(params);
        expect(second.selected).toEqual(first.selected);
        expect(second.matches.map((row) => row.kind)).toEqual(["proposed", "supported", "supported"]);
        const masked = await grouped.compareRecording({
            ...params,
            masks: [...params.masks, { fromSample: 30, toSample: 60, kind: "echo" }],
        });
        expect(masked.matches.map((row) => row.kind)).toEqual(["unresolved", "supported"]);
        expect(masked.unavailable).toEqual([{ line: 1, reason: "no clean window" }]);
        await expect(
            grouped.compareRecording({ ...params, clock: { ...params.clock, pieceId: "foreign" } })
        ).rejects.toThrow("recording clock");
    });

    test("a personal mute does not mute the shared room, and a stay must still cover the line after refinement", () => {
        expect(occupancy.eligible).toEqual([a, b]);
        const refined = provisionalOccupancy({
            line,
            before: facts,
            after: {
                ...facts,
                seats: {
                    room: [
                        { name: a, fromSec: 11 },
                        { name: b, toSec: 11 },
                    ],
                    remote: [],
                },
            },
        });
        expect(refined.before.choices).toEqual([a, b]);
        expect(refined.eligible).toEqual([]);
        expect(
            matchIdentities("group-supported", {
                ...request,
                targets: [{ ...weak, occupancy: refined }, good, other],
            })[0]?.person
        ).toBeUndefined();
        const anonymous = provisionalOccupancy({
            line,
            before: { ...facts, seats: undefined },
            after: { ...facts, seats: undefined },
            observation: {
                span: { fromSample: 100, toSample: 120 },
                turns: [
                    { fromSample: 99, toSample: 120, group: "first" },
                    { fromSample: 112, toSample: 130, group: "second" },
                    { fromSample: 120, toSample: 140, group: "outside" },
                ],
            },
        });
        expect(anonymous.side).toBe("mic");
        expect(anonymous.groups).toEqual(["first", "second"]);
        expect(anonymous.eligible).toEqual([]);
        expect(
            matchIdentities("independent", { ...request, targets: [{ ...good, occupancy: anonymous }] })[0]?.kind
        ).toBe("mixed");
        expect(
            matchIdentities("independent", {
                ...request,
                targets: [{ ...good, occupancy: { ...anonymous, groups: ["g"] } }],
            })[0]?.kind
        ).toBe("observed");
    });

    test("a group helps only a compatible, clean target with distinct support and one identity vote", () => {
        const independent = matchIdentities("independent", request);
        expect(independent[0]?.kind).toBe("unresolved");
        expect(independent[1]).toMatchObject({ kind: "supported", person: a });
        const grouped = matchIdentities("group-supported", request);
        expect(grouped[0]).toMatchObject({ kind: "proposed", person: a, sharedModel: true, support: ["3", "4"] });
        const distant = target(8, [0.1, -1]);
        expect(
            matchIdentities("group-supported", { ...request, targets: [distant, good, other] })[0]?.person
        ).toBeUndefined();
        const duplicate = {
            ...good,
            id: "5",
            feature: { ...good.feature, address: { ...good.feature.address, presentationId: "p2" } },
        };
        expect(matchIdentities("group-supported", { ...request, targets: [weak, good, duplicate] })[0]?.kind).toBe(
            "unresolved"
        );
        const switched = matchIdentities("group-supported", {
            ...request,
            targets: [...request.targets, target(6, [0, 1])],
        });
        expect(switched.every((row) => !row.person)).toBe(true);
        expect(
            matchIdentities("group-supported", { ...request, targets: [{ ...weak, negative: [a] }, good, other] })[0]
                ?.person
        ).toBeUndefined();
        expect(
            matchIdentities("group-supported", {
                ...request,
                targets: [{ ...weak, speech: "overlap" }, good, other],
            })[0]?.kind
        ).toBe("mixed");
        expect(
            matchIdentities("group-supported", {
                ...request,
                targets: [{ ...weak, speech: "unknown" }, good, other],
            })[0]?.person
        ).toBeUndefined();
        expect(
            matchIdentities("group-supported", { ...request, targets: [{ ...weak, direct: b }, good, other] })[0]
        ).toMatchObject({ kind: "answered", person: b });
    });

    test("a peer that overlaps the target does not hide a disjoint peer from group support", () => {
        const cut = (id: string, from: number, embedding: number[]): IdentityTarget => ({
            ...target(3, embedding),
            id,
            feature: {
                ...feature(3, embedding),
                pcmDigest: `cut-${id}`,
                window: { fromSample: from, toSample: from + 100, canTeach: false },
            },
        });
        const judged: IdentityTarget = {
            ...weak,
            feature: { ...weak.feature, window: { fromSample: 1000, toSample: 1100, canTeach: false } },
        };
        const targets = [judged, cut("x", 1050, [1, 0]), cut("y", 1100, [1, 0]), cut("z", 1200, [1, 0])];
        expect(matchIdentities("group-supported", { ...request, targets })[0]).toMatchObject({
            kind: "proposed",
            person: a,
            support: ["y", "z"],
        });
    });

    test("a short clip keeps its turns when a segment ends past the last sample", () => {
        // 24768 samples is 1.548 s. sherpa pads a short clip, so ends and starts can lie frames past it.
        const length = 24_768;
        const raw = [
            { start: 0.1, end: 0.9, speaker: 0 },
            { start: 1, end: 2.5, speaker: 1 },
            { start: 1.6, end: 2.5, speaker: 2 },
        ];
        expect(boundNativeTail(raw, length)).toEqual([
            { start: 0.1, end: 0.9, speaker: 0 },
            { start: 1, end: 1.548, speaker: 1 },
        ]);
    });

    test("a recording replaced under the same path is hashed again within one pass", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "line-source-")), "take.wav");
        const hashes = new Map<string, string>();
        const addressed = async (content: string) => {
            writeFileSync(file, content);
            const source = { audioPath: file, size: content.length, mtimeMs: 1 };
            const line = {
                index: 0,
                seat: "mic" as const,
                track: "source-mic",
                channels: [{ quality: "ready" as const, fromSec: 0, toSec: 2, source }],
            } as unknown as Parameters<typeof embeddedLineSource>[0]["line"];
            return (await embeddedLineSource({ line, root: "planning", hashes }))?.recordingKey;
        };

        expect(await addressed("first take")).not.toBe(await addressed("the second take"));
    });

    test("unsampled rivals, lookalikes and changed model spaces remain explicit and block propagation", () => {
        const shared = { ...facts, seats: { room: [a, b, guest], remote: [] } };
        const expanded = provisionalOccupancy({ line, before: shared, after: shared });
        const arrivals = { ...request, targets: [{ ...good, occupancy: expanded }] };
        expect(matchIdentities("independent", arrivals)[0]).toMatchObject({ kind: "unresolved", missing: [guest] });
        expect(matchIdentities("independent", request)[1]?.person).toBe(a);
        expect(
            matchIdentities("independent", {
                ...arrivals,
                references: [...references, { person: guest, id: "c", feature: feature(7, [1, 0.05]) }],
            })[0]?.person
        ).toBeUndefined();
        const changed = { ...request, model: "new-model" };
        expect(matchIdentities("independent", changed)[1]?.person).toBeUndefined();
        const targets = changed.targets.map((t) => ({ ...t, feature: { ...t.feature, model: changed.model } }));
        expect(matchIdentities("independent", { ...changed, targets })[1]?.person).toBeUndefined();
        const wrongChannel = references.map((r) => ({
            ...r,
            feature: { ...r.feature, address: { ...r.feature.address, channel: 1 as const } },
        }));
        expect(matchIdentities("independent", { ...request, references: wrongChannel })[1]?.person).toBeUndefined();
        expect(matchIdentities("independent", { ...request, targets: [target(0, [1, 0])] })[0]?.person).toBeUndefined();
        expect(
            scoreIdentities(
                [
                    { id: "3", person: b },
                    { id: "4", person: a },
                ],
                matchIdentities("independent", request)
            )
        ).toEqual({ correct: 1, wrong: 1, missing: 0 });
    });

    test("changing encoder rebuilds enrollment and test cuts, preserving each cut's physical bytes", async () => {
        const samples = new Float32Array(60);
        samples.fill(0.5, 0, 20).fill(-0.5, 20, 40).fill(0.8, 40);
        const pcm = VerifiedPcm.create(samples, {
            sourceRevision: "f".repeat(64),
            pieceId: "part",
            track: "source-mic",
            channel: 0,
            decodeOrigin: "0",
            sampleRate: 10,
            fromSample: 0,
            clockMapId: "clock",
        });
        const calls: string[] = [];
        const digests: string[] = [];
        const encode = async (model: string, index: number) => {
            const span = { fromSample: index * 20, toSample: (index + 1) * 20 };
            const input: VoiceSamplingInput = {
                pcm,
                span,
                turns: [{ ...span, group: "v" }],
                masks: [{ ...span, kind: "speech" }],
                upstream: { line: String(index), model, turns: "fixed", masks: "fixed" },
            };
            let received: number[] = [];
            const [cut] = await embedVoiceWindows({
                input,
                selection: sampleVoiceWindows("whole-line", input),
                encoder: {
                    id: "fixture",
                    model,
                    sampleRate: 10,
                    embed: ({ samples: values }) => {
                        calls.push(model);
                        received = [...values];
                        const vector = values[0]! > 0 ? [1, 0] : [0, 1];
                        return { kind: "ok", embedding: model === "one" ? vector : vector.reverse() };
                    },
                },
            });
            if (cut?.kind !== "ok") {
                throw new Error("Fixture embedding missing");
            }
            expect(received).toEqual([...samples.slice(span.fromSample, span.toSample)]);
            digests.push(cut.pcmDigest);
            return cut;
        };
        for (const model of ["one", "two"]) {
            const enrolled = await Promise.all(
                references.map(async (row, index) => ({ ...row, feature: await encode(model, index) }))
            );
            const feature = await encode(model, 2);
            expect(
                matchIdentities("independent", {
                    model,
                    gate,
                    references: enrolled,
                    targets: [{ ...good, feature }],
                })[0]?.person
            ).toBe(a);
        }
        expect(calls).toEqual(["one", "one", "one", "two", "two", "two"]);
        // Changing the encoder does not change which physical cut was read.
        expect(digests.slice(3).sort()).toEqual(digests.slice(0, 3).sort());
    });
});
