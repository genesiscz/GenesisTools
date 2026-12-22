import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import * as hostStats from "@genesiscz/utils/macos/host-stats";
import { DEFAULT_APPLY_ABOVE, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import * as voice from "@genesiscz/utils/meetings/voice";
import * as voiceLibraryModule from "@genesiscz/utils/meetings/voice-library";
import { insertVoiceSample, readVoiceLibrary, sourceForVoicePrint } from "@genesiscz/utils/meetings/voice-library";
import { addVoicePrint, readVoiceStore, type VoicePrint, type VoiceStore } from "@genesiscz/utils/meetings/voice-store";
import { Storage } from "@genesiscz/utils/storage";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { journalEntrySchema } from "./decision-actions";
import { DecisionJournal } from "./decision-journal";
import { identifiedDepartures } from "./departure";
import { duplicateMeeting } from "./duplicate";
import { CHANNEL_CONFIDENCE } from "./engine/identity/MainVoice";
import { transcriptMarkdown } from "./export";
import { itemWhat } from "./item-text";
import { lineSpeakerFacts } from "./look";
import { OpenedMeeting } from "./opened-meeting";
import { speakerRows } from "./polish/rows";
import { reviewRow } from "./review-rows";
import { voicesPreview } from "./service/api";
import * as soundModule from "./sound";
import { meetingSound } from "./sound";
import * as soundClockModule from "./sound-clock";
import {
    fewSampleWarnings,
    mergeLineLabels,
    preparePreviewLabels,
    proposeSpeakerLabels,
    speakerLabelRule,
} from "./speaker-labels";
import type { LabelContext, LineLabel } from "./speaker-labels/types";
import { embedSeatLines, voiceLabeler } from "./speaker-labels/voice";
import { applySuggestionChanges, planSuggestions, suggestItems } from "./suggest";
import { correctionsOf, correctTranscript } from "./transcript-corrections";
import { nameByVoice, type VoiceLine } from "./voice-names";
import { voiceReadiness } from "./voice-readiness";
import { saveAnsweredVoiceSamples, undoAnsweredVoiceSamples } from "./voice-samples";
import * as voices from "./voices";

let previousHome: string;
beforeEach(() => {
    previousHome = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "voice-names-")));
});
afterEach(() => env.testing.set("GENESIS_TOOLS_HOME", previousHome));

// The fixtures give each person one print; the minimum a split of three people needs has its own test.
const settings = { ...meetingsConfigSchema.parse({}).global.speakerLabels.voice, minSamples: 1 };
const alice = { person: "Alice Example", seat: "mic" as const, fromSec: 0, toSec: 100 };
const bob = { person: "Bob Example", seat: "mic" as const, fromSec: 0, toSec: 100 };
const basePrint: VoicePrint = {
    meeting: "training",
    sourceSha: "digest",
    seat: "mic",
    track: "source-mic",
    fromSec: 0,
    toSec: 5,
    embedding: [1, 0],
    confirmedAt: "2026-11-01T10:00:00Z",
};
function storeOf(people: Record<string, number[][]>): VoiceStore {
    return {
        version: 1,
        model: "fixture-model",
        people: Object.fromEntries(
            Object.entries(people).map(([person, vectors]) => [
                person,
                { samples: vectors.map((embedding) => ({ ...basePrint, embedding })) },
            ])
        ),
    };
}
function line(embedding: number[], fields: Partial<VoiceLine> = {}): VoiceLine {
    return {
        index: 0,
        seat: "mic",
        track: "source-mic",
        channels: [
            {
                quality: "ready",
                model: "fixture-model",
                embedding,
                fromSec: 5,
                toSec: 8,
                channel: 0,
                track: "raw-mic",
                source: { audioPath: "fixture.wav", size: 1, mtimeMs: 1 },
            },
        ],
        ...fields,
    };
}
function name(
    options: {
        lines?: VoiceLine[];
        store?: VoiceStore;
        attended?: LabelContext["attended"];
        gate?: typeof settings.gate;
        minSeconds?: number;
        minSamples?: number;
        applyAbove?: number;
        attributionMode?: "legacy" | "guarded";
    } = {}
) {
    return nameByVoice({
        ...settings,
        lines: [line([1, 0])],
        store: storeOf({ [alice.person]: [[1, 0]], [bob.person]: [[0, 1]] }),
        attended: [alice, bob],
        ...options,
    });
}

function timedLine(index: number, fromSec: number, vector: number[], seat: VoiceLine["seat"]): VoiceLine {
    const toSec = fromSec + 3;
    return line(vector, {
        index,
        fromSec,
        toSec,
        seat,
        track: seat === "mic" ? "source-mic" : "source-call",
        channels: line(vector).channels.map((channel) => ({ ...channel, fromSec, toSec })),
    });
}

test("exclusion names a late remote only inside her stay and preserves direct matches", () => {
    const seat = "call";
    const enrolled = { ...alice, seat } as const;
    const late = { ...bob, seat, fromSec: 20, toSec: 50 } as const;
    const store = storeOf({ [alice.person]: [[1, 0]] });
    store.people[alice.person]!.samples[0] = { ...basePrint, seat, track: "source-call" };
    const lines = [10, 18, 20, 24, 28, 32, 49, 55].map((at, i) => timedLine(i, at, at === 24 ? [1, 0] : [0, 1], seat));
    const labels = name({ lines, attended: [enrolled, late], store });
    expect(labels.map((row) => row.person)).toEqual([
        undefined,
        undefined,
        bob.person,
        alice.person,
        bob.person,
        bob.person,
        undefined,
        undefined,
    ]);
    expect(labels[2]).toMatchObject({
        reason: "exclusion",
        margin: settings.gate.score,
        next: { person: alice.person, score: 0 },
    });
    expect(labels[2]!.score!).toBeLessThanOrEqual(settings.exclusion.maxConfidence);
    expect(labels[3]?.reason).toBe("named");
});

test("exclusion on a shared microphone needs one unsampled person and one coherent stay", () => {
    const lines = [5, 10, 15, 30, 35, 40].map((at, i) => timedLine(i, at, i === 4 ? [0, -1] : [0, 1], "mic"));
    const options = {
        lines,
        store: storeOf({ [alice.person]: [[1, 0]] }),
        attended: [alice, { ...bob, toSec: 20 }, { ...bob, fromSec: 25 }],
    };
    const labels = name(options);
    expect(labels.slice(0, 3).map((row) => row.person)).toEqual(Array(3).fill(bob.person));
    expect(labels.slice(3).map((row) => [row.person, row.reason])).toEqual(
        Array(3).fill([undefined, "exclusion-not-one-voice"])
    );
    const nobody = (rows: ReturnType<typeof name>) => rows.every((row) => row.person === undefined);
    expect(nobody(name({ ...options, lines: lines.slice(0, 1) }))).toBe(true);
    const twoVisitors = name({ ...options, attended: [alice, bob, { ...bob, person: "Gale Example" }] });
    expect(nobody(twoVisitors)).toBe(true);
    expect(twoVisitors.every((row) => row.next === undefined)).toBe(true);
    expect(
        name({ ...options, applyAbove: 0 })
            .slice(0, 3)
            .map((row) => row.reason)
    ).toEqual(Array(3).fill("exclusion"));
    expect(nobody(nameByVoice({ ...settings, ...options, exclusion: { ...settings.exclusion, enabled: false } }))).toBe(
        true
    );
    expect(nobody(nameByVoice({ ...settings, ...options, exclusion: { ...settings.exclusion, margin: 0.5 } }))).toBe(
        true
    );
    expect(nobody(name({ ...options, store: storeOf({}) }))).toBe(true);
    const varied = storeOf({
        [alice.person]: [
            [0, 1],
            [1, -1],
            [1, -1],
            [1, -1],
        ],
    });
    expect(nobody(name({ ...options, lines: lines.slice(0, 3), store: varied }))).toBe(true);
    expect(nameByVoice({ ...settings, ...options, applyAbove: 0.3 })[0]!.score!).toBeLessThan(0.3);
});

test("meeting enrolment holds out overlapping windows from both stores and keeps its prints local", () => {
    const lines = [5, 6, 12, 18, 24, 30].map((at, i) => timedLine(i, at, i < 3 ? [1, 0] : [0, 1], "mic"));
    const store = storeOf({});
    store.model = "";
    const options = {
        ...settings,
        lines,
        store,
        attended: [alice, bob],
        meeting: "current",
        certain: new Map([[0, alice.person]]),
    };
    const labels = nameByVoice(options);
    expect(labels.map((row) => row.person)).toEqual([
        undefined,
        undefined,
        alice.person,
        bob.person,
        bob.person,
        bob.person,
    ]);
    expect(store.people).toEqual({});
    const saved = storeOf({ [alice.person]: [[1, 0]] });
    saved.people[alice.person]!.samples[0] = { ...basePrint, meeting: "current", fromSec: 5, toSec: 8 };
    expect(nameByVoice({ ...options, store: saved }).map((row) => row.person)).toEqual(labels.map((row) => row.person));
});

test("P2 all-project prediction holds out a retimed duplicate, filters refused temporary seeds and preserves C3 compatibility", async () => {
    const { opened, record, store } = await sampledMeeting("spring");
    const copy = await duplicateMeeting({ store, ref: record.id, withoutItems: true });
    const second = await duplicateMeeting({ store, ref: copy.id, withoutItems: true });
    const duplicate = store.read(second.id)!;
    expect(duplicate.voiceRootMeeting).toBe(record.id);
    expect(duplicate.items).toEqual([]);
    const source = await opened.meeting();
    const transcript = source.transcript.map((entry, i) => ({ ...entry, id: `line-${i}` }));
    const { voiceLineKeys, correctVoiceSample } = await import("@genesiscz/utils/meetings/voice-library");
    const keys = voiceLineKeys({ ...source, transcript });
    const printed = { ...basePrint, meeting: record.id };
    const identity = sourceForVoicePrint(printed, record.id, keys[0]);
    const learned = insertVoiceSample({
        project: "winter",
        owner: { name: alice.person },
        source: identity,
        origin: "enrol",
        acquiredBy: "manual",
        print: printed,
        model: "fixture-model",
    });
    if (learned.status !== "added") {
        throw new Error("The source fixture needs a persisted sample.");
    }
    const target = OpenedMeeting.of(store, duplicate);
    spies.push(
        spyOn(target, "meeting").mockResolvedValue({
            ...source,
            transcript: transcript.map((entry) => ({ ...entry, startSec: entry.startSec! + 20 })),
        })
    );
    const lines = [20, 25, 30].map((at, i) => timedLine(i, at, [1, 0], "mic"));
    const run = (scope: "project" | "all", certain?: Map<number, string>) =>
        voiceLabeler({
            opened: target,
            settings: { ...settings, sampleScope: scope },
            readLines: async () => lines,
        }).propose({
            project: record.project,
            attended: [alice],
            lines: lines.map((l, i) => ({ index: i, fromSec: l.fromSec!, toSec: l.toSec!, seat: l.seat })),
            certain,
        });
    expect(await run("project")).toEqual([]);
    const predicted = await run("all");
    expect(predicted[0]?.person).toBeUndefined();
    expect(predicted[1]?.person).toBe(alice.person);
    for (const line of lines) {
        const channel = line.channels[0]!;
        if (channel.quality === "ready") {
            channel.source.audioPath = join(store.folder(record.id), "fixture.wav");
        }
    }
    const seed = new Map([[0, alice.person]]);
    const heldOut = (labels: Awaited<ReturnType<typeof run>>) => labels.find((label) => label.index === 1);
    expect(heldOut(await run("project", seed))?.person).toBe(alice.person);
    correctVoiceSample({ kind: "reject", id: learned.id, reason: "wrong-person" });
    expect(heldOut(await run("project", seed))).toMatchObject({ index: 1 });
    expect(heldOut(await run("project", seed))?.person).toBeUndefined();
    expect(readVoiceLibrary().library.samples).toEqual([]);

    const saved = storeOf({ [alice.person]: [[1, 0]], [bob.person]: [[0, 1]] });
    saved.people[bob.person]!.samples[0]!.track = "mic-raw";
    const abstain = nameByVoice({
        ...settings,
        store: saved,
        attended: [alice, bob],
        lines: [1, 6, 12].map((at, i) => timedLine(i, at, [0, 1], "mic")),
    });
    expect(abstain.every((row) => row.reason !== "exclusion" && !row.person)).toBe(true);
});

test("P2 playback resolves the pinned source and channel by ID and refuses changed media or conflicting selectors", async () => {
    const { opened, record, store } = await sampledMeeting("playback");
    const file = join(store.folder(record.id), "fixture.wav");
    const { sha256FileAsync } = await import("@genesiscz/utils/fs/hash");
    const print = { ...basePrint, meeting: record.id, sourceSha: await sha256FileAsync(file) };
    const receipt = insertVoiceSample({
        project: "playback",
        owner: { name: alice.person },
        model: "fixture-model",
        print,
        source: sourceForVoicePrint(print),
        origin: "enrol",
        acquiredBy: "manual",
    });
    if (receipt.status !== "added") {
        throw new Error("Fixture clip missing.");
    }
    spies.push(spyOn(OpenedMeeting, "of").mockReturnValue(opened));
    const selected = { store, id: receipt.id };
    expect(await voices.voiceSample(selected)).toMatchObject({
        path: file,
        meeting: record.id,
        channel: 0,
        fileFromSec: 0,
        fileToSec: 5,
    });
    await expect(voices.voiceSample({ ...selected, project: "elsewhere" })).rejects.toThrow("Stale");
    await expect(voices.voiceSample({ ...selected, sample: 1 })).rejects.toThrow("Choose");
    writeFileSync(file, "replaced recording");
    await expect(voices.voiceSample(selected)).rejects.toThrow("changed");
});

test("voice registry maps to the canonical rule", () => {
    expect(speakerLabelRule("voice")).toBe(MeetingRule.VoiceEmbedding);
});
test("seat and attendance bounds exclude remote people and late joiners", () => {
    expect(
        name({
            attended: [
                { ...alice, fromSec: 10 },
                { ...bob, seat: "call" },
            ],
        })[0]?.person
    ).toBeUndefined();
    expect(name({ attended: [{ ...alice, toSec: 7 }, bob] })[0]?.person).toBeUndefined();
    expect(name()[0]?.person).toBe(alice.person);
});
test("mean prototypes beat an outlier single print and never mix tracks or seats", () => {
    const store = storeOf({
        [alice.person]: [
            [1, 0],
            [-1, 0],
            [-1, 0],
        ],
        [bob.person]: [[0.8, 0.6]],
    });
    expect(name({ store })[0]?.person).toBe(bob.person);
    store.people[alice.person]!.samples = [
        { ...basePrint, track: "mic-raw" },
        { ...basePrint, seat: "call", track: "source-call" },
    ];
    expect(name({ store })[0]?.person).toBe(bob.person);
});
test("readiness for a projectless meeting does not open the voice library", async () => {
    const { record } = await sampledMeeting("readiness");
    const read = spyOn(voiceLibraryModule, "readVoiceLibrary");
    spies.push(read);
    expect(voiceReadiness({ ...record, project: undefined })).toMatchObject({ samples: 0, ready: false });
    expect(read).not.toHaveBeenCalled();
});

test("a zero print cannot hide a usable print of the same source line", () => {
    const store = storeOf({
        [alice.person]: [
            [0, 0],
            [1, 0],
        ],
    });
    const prints = store.people[alice.person]!.samples;
    const source = sourceForVoicePrint(basePrint, "training", "shared-line");
    const labels = nameByVoice({
        ...settings,
        store,
        attended: [alice],
        lines: [timedLine(0, 20, [1, 0], "mic")],
        sources: new Map(prints.map((print) => [print, source])),
        meeting: "held-out",
    });
    expect(labels[0]?.person).toBe(alice.person);
});

test("short, empty, zero, incompatible and unavailable voice stays unnamed", () => {
    for (const input of [line([1, 0], { toSec: 5.5 }), line([], {}), line([0, 0]), line([1, 0], { channels: [] })]) {
        expect(name({ lines: [{ ...input, fromSec: 5 }] })[0]?.reason).toBe("no-voice");
    }
    expect(name({ store: { ...storeOf({}), model: "another-model" } })[0]?.reason).toBe("no-voice");
});
test("in a room of three, a person with fewer prints than minSamples takes no part and their lines wait for samples", () => {
    const carol = { ...bob, person: "Carol Example" };
    const attended = [alice, bob, carol];
    // The line sounds like Carol's one print: from one print alone the voice cannot tell her from the others.
    const input = line([0.3, 0.3, Math.sqrt(1 - 0.18)]);
    const store = storeOf({
        [alice.person]: [
            [1, 0, 0],
            [0.99, 0.14, 0],
        ],
        [bob.person]: [
            [0, 1, 0],
            [0.14, 0.99, 0],
        ],
        [carol.person]: [[0, 0, 1]],
    });
    expect(name({ lines: [input], attended, store, minSamples: 1 })[0]).toMatchObject({
        person: carol.person,
        reason: "named",
    });
    const waiting = name({ lines: [input], attended, store, minSamples: 2 });
    expect(waiting[0]).toMatchObject({ reason: "few-samples", next: { person: carol.person, score: 0 } });
    expect(waiting[0]?.person).toBeUndefined();
    expect(fewSampleWarnings(waiting, 2)).toEqual([
        "Carol Example has fewer than 2 voice samples at a seat shared with others, so the voice left them out of the choice on 1 lines; those lines wait for more samples (speakerLabels.voice.minSamples).",
    ]);
    // Two people at a seat keep the margin gate: one print each still names a clear match.
    expect(name({ lines: [line([1, 0, 0])], attended: [alice, carol], store, minSamples: 2 })[0]?.person).toBe(
        alice.person
    );
});

test("minSamples holds back only a split of three or more at one seat: a seat of one keeps its person, sampled or not", () => {
    const carol = { ...bob, person: "Carol Example" };
    const dana = { person: "Dana Example", seat: "call" as const, fromSec: 0, toSec: 100 };
    const attended = [alice, bob, carol, dana];
    const store = storeOf({
        [alice.person]: [
            [1, 0, 0],
            [0.99, 0.14, 0],
        ],
        [bob.person]: [
            [0, 1, 0],
            [0.14, 0.99, 0],
        ],
        [carol.person]: [[0, 0, 1]],
    });
    // Dana sits alone on the call seat and has no voice sample: the voice has no split there, so no line waits.
    const callLine = line([0, 0, 1], { index: 1, seat: "call", track: "source-call" });
    const alone = name({ lines: [callLine], attended, store, minSamples: 2 });
    expect(alone[0]?.reason).not.toBe("few-samples");
    expect(fewSampleWarnings(alone, 2)).toEqual([]);
    const seat: LineLabel = { labeler: "seat", index: 1, seat: "call", person: dana.person, reason: "seat-of-one" };
    expect(
        mergeLineLabels(
            new Map([
                ["seat", [seat]],
                ["voice", alone],
            ])
        )
    ).toEqual([seat]);
    // The three people of the room still leave Carol's one print out of their split.
    expect(name({ lines: [line([0.3, 0.3, Math.sqrt(1 - 0.18)])], attended, store, minSamples: 2 })[0]).toMatchObject({
        reason: "few-samples",
        next: { person: carol.person },
    });
});

test("unsampled attended people raise the configured gate, and identify who lacks a print", () => {
    const attended = [alice, bob, { ...bob, person: "Carol Example" }];
    const input = line([0.5, 0, Math.sqrt(0.75)]);
    const store = storeOf({ [alice.person]: [[1, 0, 0]], [bob.person]: [[0, 1, 0]] });
    const refused = name({ lines: [input], attended, store })[0];
    expect(refused?.reason).toBe("unsampled-present");
    expect(refused?.next?.person).toBe("Carol Example");
    expect(name({ lines: [input], attended, store, gate: { ...settings.gate, unsampledScore: 0.49 } })[0]?.person).toBe(
        alice.person
    );
});
test("a person who is there for a part of a line holds back a name that the unsampled gate would hold back", () => {
    const carol = { ...bob, person: "Carol Example" };
    const store = storeOf({ [alice.person]: [[1, 0, 0]], [bob.person]: [[0, 1, 0]] });
    const input = line([0.5, 0, Math.sqrt(0.75)]);
    const read = (attended: LabelContext["attended"], options: Partial<Parameters<typeof name>[0]> = {}) =>
        name({ lines: [input], attended: [alice, bob, ...attended], store, ...options })[0];
    const late = { ...carol, fromSec: 7 };

    expect(read([])?.person).toBe(alice.person);
    // She came during the line, or left during it: the best voice of the others proves nothing about her.
    for (const stay of [late, { ...carol, toSec: 6 }]) {
        expect(read([stay])).toMatchObject({ reason: "unsampled-present", next: { person: carol.person } });
        expect(read([stay])?.person).toBeUndefined();
    }

    // A voice that is clear enough beside an unsampled person is clear enough here too.
    expect(read([late], { gate: { ...settings.gate, unsampledScore: 0.49 } })?.person).toBe(alice.person);
    // Somebody at another seat, away for the whole line, or who cannot have spoken it holds nothing back.
    expect(read([{ ...late, seat: "call" }])?.person).toBe(alice.person);
    expect(read([{ ...carol, fromSec: 9 }])?.person).toBe(alice.person);
    const eligible = { ...input, eligible: [alice.person, bob.person] };
    expect(read([late], { lines: [eligible] })?.person).toBe(alice.person);
    // With a sample of her own she waits for none: the name is only too unsure.
    const sampled = storeOf({ [alice.person]: [[1, 0, 0]], [bob.person]: [[0, 1, 0]], [carol.person]: [[0, 0, 1]] });
    expect(read([late], { store: sampled })).toMatchObject({ reason: "below-gate" });
    expect(read([late], { store: sampled })?.person).toBeUndefined();
});
test("one prototype needs loneScore; two prototypes need score and margin", () => {
    expect(
        name({ store: storeOf({ [alice.person]: [[1, 0]] }), attended: [alice], lines: [line([0.6, 0.8])] })[0]?.reason
    ).toBe("no-rival-sample");
    expect(name({ store: storeOf({ [alice.person]: [[1, 0]] }), attended: [alice] })[0]?.person).toBe(alice.person);
    expect(name({ lines: [line([0.72, 0.69])] })[0]?.reason).toBe("below-gate");
});
test("a stranger on a seat of one vetoes its owner, and never supplies a different name", async () => {
    const [veto] = name({ attended: [alice], lines: [line([0, 1])] });
    expect(veto?.reason).toBe("not-the-seat-person");
    const merged = mergeLineLabels(
        new Map([
            ["seat", [{ labeler: "seat", index: 0, seat: "mic", person: alice.person, reason: "seat-of-one" }]],
            ["voice", [veto!]],
        ])
    );
    expect(merged[0]?.person).toBeUndefined();
    expect(merged[0]?.next?.person).toBe(alice.person);

    const { opened, record } = await sampledMeeting("project-veto-fixture");
    addVoicePrint(record.project!, alice.person, { ...basePrint, embedding: [0, 1] }, "fixture-model");
    const config = meetingsConfigSchema.parse({});
    const rows = await proposeSpeakerLabels(opened, config.global.speakerLabels);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((row) => !row.person && row.reason === "not-the-seat-person")).toBe(true);
});
test("a named line that may not teach stays out of the exclusion label", async () => {
    const { opened, record } = await sampledMeeting("named-exclusion");
    addVoicePrint(record.project!, alice.person, basePrint, "fixture-model");
    const lines = [5, 10, 15, 20].map((at, i) => ({
        ...timedLine(i, at, [0, 1], "mic"),
        canUseAsSeed: i !== 0,
    }));
    const labels = await voiceLabeler({ opened, settings, readLines: async () => lines }).propose({
        project: record.project,
        attended: [alice, bob],
        lines: lines.map((l) => ({ index: l.index, fromSec: l.fromSec!, toSec: l.toSec!, seat: l.seat })),
        certain: new Map([[0, alice.person]]),
    });
    expect(labels.map((row) => row.person)).toEqual([undefined, bob.person, bob.person, bob.person]);
});

test("sound selection uses a measured recorder clock or falls back to the seat's source channel", async () => {
    const sound = meetingSound({
        folder: "/fixture",
        timelineZeroMs: 0,
        tracks: "best",
        rows: [{ file: "piece", source: "mic", at: "1970-01-01T00:00:00Z", durationMs: 30000, mutedSpans: [] }],
        source: { path: "/fixture/source", source: "wisprflow", layout: "right-mic", durationSec: 60 },
    });
    const mock = spyOn(voice, "embedVoiceLines").mockImplementation(async (options) =>
        options.spans.map((span) => ({ ...line([1, 0]), index: span.index }))
    );
    try {
        const embeddings = await embedSeatLines({ sound, lines: [{ index: 1, seat: "mic", fromSec: 5, toSec: 8 }] });
        expect(mock.mock.calls[0]?.[0].channels[0]?.channel).toBe(1);
        expect(embeddings[0]?.track).toBe("source-mic");
    } finally {
        mock.mockRestore();
    }
});
test("seat groups share one worker setting and report one total across mic, call and missing audio", async () => {
    const sound = meetingSound({
        folder: "/fixture",
        timelineZeroMs: 0,
        tracks: "best",
        rows: [],
        source: { path: "/fixture/source", source: "wisprflow", layout: "right-mic", durationSec: 60 },
    });
    const config = meetingsConfigSchema.parse({ global: { speakerLabels: { voice: { compute: { workers: 3 } } } } });
    const embedded = spyOn(voice, "embedVoiceLines").mockImplementation(async (input) => {
        input.onProgress?.(0, input.spans.length);
        input.onProgress?.(input.spans.length, input.spans.length);
        return input.spans.map((span) => ({ ...line([1, 0]), index: span.index }));
    });
    try {
        const updates: number[][] = [];
        const results = await embedSeatLines({
            config,
            sound,
            lines: [
                { index: 0, seat: "mic", fromSec: 5, toSec: 8 },
                { index: 1, seat: "call", fromSec: 10, toSec: 13 },
                { index: 2, seat: "mic", fromSec: 90, toSec: 93 },
            ],
            onProgress: (done, total) => updates.push([done, total]),
        });
        expect(embedded.mock.calls.map(([input]) => [input.workers, input.clearBackground])).toEqual([
            [3, true],
            [3, true],
        ]);
        expect(updates).toEqual([
            [1, 3],
            [2, 3],
            [3, 3],
        ]);
        expect(results.map(({ index }) => index)).toEqual([0, 1, 2]);
    } finally {
        embedded.mockRestore();
    }
});

test("speaker rows mark model proposals with their cosine score", () => {
    expect(
        itemWhat({
            id: "i1",
            kind: "speaker-range",
            label: "Speaker 1",
            fromSec: 0,
            toSec: 0,
            speaker: alice.person,
            status: "suggested",
            suggestedAt: "2026-11-01T10:00:00Z",
            confidence: 0.71,
            rules: [MeetingRule.VoiceEmbedding],
            evidence: { score: 0.71 },
        })
    ).toEndWith("by voice 0.71");
});

test("a matched voice resolves a goodbye after attendance, indicator and sole-remote evidence", () => {
    const lines = lineEvidence([{ speaker: "Speaker 1", startSec: 0, text: "Goodbye." }], {
        segments: [{ startSec: 0, endSec: 5, channel: "system" }],
        speaking: [],
    });
    const inputs = {
        hints: [
            {
                kind: "leave-then-continues" as const,
                label: "Speaker 1",
                strength: "normal" as const,
                leaves: [{ atSec: 0, continuesAtSec: 40, text: "Goodbye." }],
            },
        ],
        lines,
        selfName: alice.person,
        presence: [bob, { ...bob, person: "Carol Example" }].map((stay) => ({
            name: stay.person,
            fromSec: 0,
            toSec: 100,
            leftAtExact: false,
        })),
        labels: [
            {
                labeler: "voice" as const,
                index: 0,
                seat: "call" as const,
                person: bob.person,
                score: 0.8,
                reason: "named" as const,
            },
        ],
    };
    expect(identifiedDepartures(inputs)).toEqual([{ name: bob.person, atSec: 0, reason: "voice" }]);
    expect(
        identifiedDepartures({ ...inputs, lines: [{ ...lines[0]!, speaking: { "Carol Example": 1 } }] })[0]?.reason
    ).toBe("indicator");
});

test("a goodbye takes its voice from the call seat, never from a mic-seat match on the same line", () => {
    const lines = lineEvidence([{ speaker: "Speaker 1", startSec: 0, text: "Goodbye." }], {
        segments: [{ startSec: 0, endSec: 5, channel: "system" }],
        speaking: [],
    });
    const named = (seat: "mic" | "call", person: string) => ({
        labeler: "voice" as const,
        index: 0,
        seat,
        person,
        score: 0.8,
        reason: "named" as const,
    });
    const departures = identifiedDepartures({
        hints: [
            {
                kind: "leave-then-continues" as const,
                label: "Speaker 1",
                strength: "normal" as const,
                leaves: [{ atSec: 0, continuesAtSec: 40, text: "Goodbye." }],
            },
        ],
        lines,
        selfName: alice.person,
        presence: [bob.person, "Carol Example"].map((name) => ({ name, fromSec: 0, toSec: 100, leftAtExact: false })),
        labels: [named("mic", "Carol Example"), named("call", bob.person)],
    });
    expect(departures).toEqual([{ name: bob.person, atSec: 0, reason: "voice" }]);
});

test("a farewell hint marks only its own label's line, not another label's line at the same second", () => {
    const lines = lineEvidence(
        [
            { speaker: "Speaker 1", startSec: 0, text: "Thanks, see you." },
            { speaker: "Speaker 2", startSec: 0, text: "Next slide please." },
        ],
        { segments: [{ startSec: 0, endSec: 5, channel: "system" }], speaking: [] }
    );
    const departures = (rows: typeof lines) =>
        identifiedDepartures({
            hints: [
                {
                    kind: "leave-then-continues" as const,
                    label: "Speaker 1",
                    strength: "normal" as const,
                    leaves: [{ atSec: 0, continuesAtSec: 40, text: "Thanks, see you." }],
                },
            ],
            lines: rows,
            selfName: alice.person,
            presence: [bob.person, "Carol Example"].map((name) => ({
                name,
                fromSec: 0,
                toSec: 100,
                leftAtExact: false,
            })),
            labels: [1].map((index) => ({
                labeler: "voice" as const,
                index,
                seat: "call" as const,
                person: "Carol Example",
                score: 0.8,
                reason: "named" as const,
            })),
        });
    // Speaker 2's line has no farewell and its own voice names Carol: the hint on Speaker 1 must not make her leave.
    expect(departures(lines)).toEqual(departures(lines.slice(0, 1)));
});

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
    for (const mock of spies.splice(0).reverse()) {
        mock.mockRestore();
    }
});

test("auto samples CPU once for seat groups with misses and never for a fully cached voice pass", async () => {
    const folder = mkdtempSync(join(tmpdir(), "seat-voice-cache-"));
    const audioPath = join(folder, "source.wav");
    writeFileSync(audioPath, "fixture audio");
    const sound = meetingSound({
        folder,
        rows: [],
        timelineZeroMs: 0,
        tracks: "best",
        source: { path: audioPath, source: "wisprflow", layout: "left-mic", durationSec: 60 },
    });
    const lines: LabelContext["lines"] = [
        { index: 0, seat: "mic", fromSec: 0, toSec: 3 },
        { index: 1, seat: "call", fromSec: 4, toSec: 7 },
    ];
    const pass = { lines, sound, config: meetingsConfigSchema.parse({}), cachePath: join(folder, "voice-lines.json") };
    const sample = spyOn(hostStats, "measureCpuBusyPercent").mockResolvedValue(100);
    const backend = spyOn(voice, "localVoiceBackend").mockReturnValue({
        model: "fixture-model",
        embed: () => ({ embedding: [1, 0] }),
    });
    const spawn = Bun.spawn.bind(Bun);
    const reply = `await Bun.stdin.text(); process.stdout.write('[[{"quality":"ready","model":"fixture-model","embedding":[1,0]}]]');`;
    const workers = spyOn(Bun, "spawn").mockImplementation(() =>
        spawn([process.execPath, "-e", reply], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    );
    spies.push(sample, backend, workers);

    const cold = await embedSeatLines(pass);
    expect(cold.map((line) => line.channels[0]?.quality)).toEqual(["ready", "ready"]);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(workers).toHaveBeenCalledTimes(2);

    sample.mockClear();
    workers.mockClear();
    expect(await embedSeatLines(pass)).toEqual(cold);
    expect(sample).toHaveBeenCalledTimes(0);
    expect(workers).toHaveBeenCalledTimes(0);

    const mixed = await embedSeatLines({ ...pass, lines: [lines[0]!, { ...lines[1]!, toSec: 8 }] });
    expect(mixed[0]).toEqual(cold[0]);
    expect(mixed[1]?.channels[0]?.quality).toBe("ready");
    expect(sample).toHaveBeenCalledTimes(1);
    expect(workers).toHaveBeenCalledTimes(1);
});

test("the voice labeler measures and saves recorder clocks before taking recorder samples", async () => {
    const store = new MeetingStore(new Storage("voice-clock-fixture"));
    const record = await store.create(
        { title: "Planning", start: "2026-11-01T10:00:00Z", createdBy: "new", project: "clock-voice-fixture" },
        { command: "new", change: "fixture" }
    );
    const opened = OpenedMeeting.of(store, record);
    addVoicePrint(record.project!, alice.person, basePrint, "fixture-model");
    const inputs: soundModule.SoundInputs = {
        folder: "/fixture",
        timelineZeroMs: 0,
        tracks: "best",
        rows: [{ file: "piece", source: "mic", at: "1970-01-01T00:00:00Z", durationMs: 30000, mutedSpans: [] }],
        source: { path: "/fixture/source", source: "wisprflow", layout: "left-mic", durationSec: 60 },
    };
    const clock: soundClockModule.SoundClock = {
        version: 1,
        sources: { mic: { correctionSec: 1, pieces: 1, clear: 1 } },
    };
    const measured = spyOn(soundModule, "measureSoundClock").mockResolvedValue({ clock, pieces: [] });
    const saved = spyOn(soundClockModule, "saveSoundClock").mockImplementation(() => undefined);
    const embedded = spyOn(voice, "embedVoiceLines").mockImplementation(async (options) =>
        options.spans.map((span) => ({ ...line([1, 0]), index: span.index }))
    );
    spies.push(measured, saved, embedded, spyOn(soundModule, "readSoundInputs").mockResolvedValue(inputs));
    const labeler = voiceLabeler({ opened, settings });
    await labeler.propose({
        lines: [{ index: 0, fromSec: 5, toSec: 8, seat: "mic" }],
        attended: [alice],
        project: record.project,
        sound: meetingSound(inputs),
    });
    expect(measured).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalledWith("/fixture", clock);
    expect(embedded.mock.calls[0]?.[0].audioPath).toBe("/fixture/piece");
    expect(embedded.mock.calls[0]?.[0].spans[0]?.fromSec).toBe(4);
});
/** A meeting of the project `project` whose three lines (0, 5, 10 s) sit on the microphone, embedded as [1, 0]. */
async function sampledMeeting(project: string) {
    const store = new MeetingStore(new Storage(`voice-${project}`));
    const record = await store.create(
        {
            title: "Planning",
            start: "2026-11-01T10:00:00Z",
            createdBy: "new",
            project,
            seats: { room: [alice.person], remote: [] },
        },
        { command: "new", change: "fixture" }
    );
    const opened = OpenedMeeting.of(store, record);
    const audio = `${store.folder(record.id)}/fixture.wav`;
    writeFileSync(audio, "fixture audio");
    const embed = spyOn(voice, "embedVoiceLines").mockImplementation(async (options) =>
        options.spans.map((span) => ({
            index: span.index,
            channels: [
                {
                    ...line([1, 0]).channels[0]!,
                    quality: "ready",
                    model: "fixture-model",
                    embedding: [1, 0],
                    source: { audioPath: audio, size: 13, mtimeMs: 1 },
                    fromSec: span.fromSec,
                    toSec: span.toSec,
                },
            ],
        }))
    );
    spies.push(
        embed,
        spyOn(opened, "presence").mockResolvedValue([{ name: alice.person, fromSec: 0, toSec: 30 }]),
        spyOn(opened, "energy").mockResolvedValue({}),
        spyOn(opened, "evidence").mockResolvedValue({
            segments: [{ startSec: 0, endSec: 20, channel: "mic" }],
            speaking: [],
            files: [],
        }),
        spyOn(opened, "meeting").mockResolvedValue({
            sourceMeetingId: "planning",
            title: "Planning",
            start: record.start!,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [
                // Each more than a filler (`STRANGER_FILLER_WORDS`), so a stranger veto is still asked here.
                { speaker: "Speaker 1", startSec: 0, text: "The first line here." },
                { speaker: "Speaker 1", startSec: 5, text: "The second line here." },
                { speaker: "Speaker 1", startSec: 10, text: "The third line here." },
            ],
        }),
        spyOn(opened, "sound").mockResolvedValue({
            tracks: [],
            slice: (request) => ({
                track: "source-mic",
                path: audio,
                channel: 0,
                clock: "source",
                fileFromSec: request.fromSec,
                fileToSec: request.toSec,
            }),
        })
    );
    return { store, record, opened, embed };
}

test("voice preview uses this meeting's independent seats, indicators and human decisions without saving samples", async () => {
    const { record, opened } = await sampledMeeting("local-preview-fixture");
    record.seats = { room: [alice.person, bob.person], remote: [] };
    const meeting = await opened.meeting();
    meeting.transcript = [0, 5, 10, 15, 20, 25, 30].map((startSec) => ({
        speaker: "Speaker 1",
        startSec,
        text: "Hello.",
    }));
    const config = meetingsConfigSchema.parse({});
    spies.push(
        spyOn(opened, "presence").mockResolvedValue([
            { name: alice.person, fromSec: 0, toSec: 35 },
            { name: bob.person, fromSec: 5, toSec: 35 },
        ]),
        spyOn(opened, "evidence").mockResolvedValue({
            segments: [{ startSec: 0, endSec: 35, channel: "mic" }],
            files: [],
            speaking: [],
        }),
        spyOn(voice, "embedVoiceLines").mockImplementation(async (input) =>
            input.spans.map((span) => timedLine(span.index, span.fromSec, span.index < 2 ? [1, 0] : [0, 1], "mic"))
        )
    );
    const preview = () =>
        proposeSpeakerLabels(opened, config.global.speakerLabels, undefined, {
            voiceOnly: true,
            applyAbove: config.global.suggest.applyAbove,
        });
    // Both legacy room seats cover the whole meeting. Bob joining the call at 5 s cannot identify Alice at 0 s.
    expect(await preview()).toEqual([]);

    record.seats.room = [alice.person, { name: bob.person, fromSec: 5 }];
    const labels = await preview();
    expect(labels[0]!.person).toBeUndefined();
    expect(labels[1]).toMatchObject({ index: 1, person: alice.person, reason: "named" });
    expect(labels.slice(2, 5).map(({ person, reason }) => [person, reason])).toEqual(
        Array(3).fill([bob.person, "exclusion"])
    );
    expect(readVoiceStore(record.project!).people).toEqual({});
    config.global.speakerLabels.seat.enabled = false;
    expect(await preview()).toEqual([]);
    record.items.push({
        id: "i1",
        kind: "speaker-range",
        status: "suggested",
        suggestedAt: record.start!,
        label: "Speaker 1",
        speaker: alice.person,
        fromSec: 0,
        toSec: 5,
        rules: [MeetingRule.SpeakingIndicator],
        confidence: 0.75,
    });
    expect((await preview())[1]?.person).toBe(alice.person);
    config.global.suggest.applyAbove = 0.8;
    expect(await preview()).toEqual([]);
    record.items.push({
        id: "i2",
        kind: "question",
        status: "confirmed",
        suggestedAt: record.start!,
        about: "speaker",
        fromSec: 0,
        toSec: 5,
        decides: [],
        choices: [alice.person],
        answer: alice.person,
        question: "Who spoke?",
        rules: [],
        decision: {
            token: "answer",
            actor: { kind: "listen" },
            entry: { action: "answer", question: "i2" },
            previous: { status: "suggested" },
        },
    });
    expect((await preview())[1]?.person).toBe(alice.person);
    record.items[1]!.decision!.actor = { kind: "agent", harness: "fixture", session: null };
    expect(await preview()).toEqual([]);
    expect(readVoiceStore(record.project!).people).toEqual({});
});

test("X6 saves only opted-in voice support, compares the frozen library and refuses a mismatched trial", async () => {
    const { compareCorrections } = await import("./engine/learning/correction-draft");
    const { currentProfileDigest, readLearningSnapshot } = await import("./engine/learning/profile-view");
    const project = "support-fixture";
    const { store, record, opened } = await sampledMeeting(project);
    await store.update(record.id, { command: "fixture", change: "two room occupants" }, (current) => {
        current.seats = { room: [alice.person, bob.person], remote: [{ name: "Other Example" }] };
    });
    Object.assign(record, store.read(record.id));
    const meeting = await opened.meeting();
    const settings = meetingsConfigSchema.parse({}).global.speakerLabels;
    settings.voice.sampleScope = "project";
    settings.seat.enabled = false;
    const add = (
        name: string,
        embedding: number[],
        sourceSha: string,
        track: "mic-raw" | "source-mic" = "source-mic"
    ) => {
        const print = { ...basePrint, embedding, sourceSha, track, meeting: sourceSha };
        const result = insertVoiceSample({
            project,
            print,
            owner: { name },
            source: sourceForVoicePrint(print),
            model: "fixture-model",
            origin: "enrol",
            acquiredBy: "manual",
        });
        if (result.status !== "added") {
            throw new Error("Missing test print");
        }
        return result.id;
    };
    const first = add(alice.person, [1, 0], "first");
    const second = add(bob.person, [0, 1], "second");
    const legacy = await proposeSpeakerLabels(opened, settings);
    expect(legacy[0]).toMatchObject({ reason: "named", person: alice.person });
    expect(legacy[0]?.learning).toBeUndefined();
    const guarded = await proposeSpeakerLabels(opened, settings, undefined, { attributionMode: "guarded" });
    expect(guarded[0]?.learning?.profiles.flatMap((row) => row.ids)).toEqual([first, second]);
    spies.push(spyOn(voices, "voiceReadMeeting").mockResolvedValue(opened));
    settings.voice.prepareCorrectionDrafts = true;
    const score = await preparePreviewLabels({ opened, settings });
    add(alice.person, [1, 0], "different-track", "mic-raw");
    const labels = await score(settings.voice, 0.7);
    expect(labels[0]?.learning?.profiles.map((row) => row.owner.name)).toEqual([alice.person, bob.person]);
    expect(labels[0]?.learning?.profiles.flatMap((row) => row.ids)).toEqual([first, second]);
    const plan = (input: typeof record, proposed: LineLabel[]) =>
        planSuggestions({
            record: input,
            meeting,
            labels: proposed,
            rules: ["speakers"],
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            now: record.start!,
        });
    const save = async (proposed: LineLabel[]) => {
        const changes = plan(store.read(record.id)!, proposed);
        await store.update(record.id, { command: "suggest", change: "fixture" }, (draft) =>
            applySuggestionChanges(draft, changes)
        );
    };
    await save(legacy);
    const previous = store
        .read(record.id)!
        .items.find((row) => row.kind === "speaker-range" && row.evidence?.transcriptLine === 0)!;
    expect(previous.evidence?.learning).toBeUndefined();
    await save(labels);
    const saved = store.read(record.id)!.items.find((row) => row.id === previous.id)!;
    expect(saved.evidence?.learning).toEqual(labels[0]?.learning);
    expect(compareCorrections({ store, meeting: record.id }).changes).toEqual([]);
    const snapshot = readLearningSnapshot({
        store,
        meeting: record.id,
        project,
        scope: "project",
        model: "fixture-model",
        policy: "current",
        owners: [{ name: alice.person }, { name: bob.person }],
        proofs: [],
    });
    const external = snapshot.voiceLibrary();
    const trial = await preparePreviewLabels({
        opened,
        settings,
        voiceLibrary: () => external,
        learningSupport: snapshot.support,
    });
    external.library.samples.length = 0;
    const support = (await trial(settings.voice, 0.7))[0]?.learning;
    if (!support) {
        throw new Error("Missing trial support");
    }
    expect(support.asOf).toBe(snapshot.support.asOf);
    expect(support.profiles.flatMap((row) => row.ids)).toEqual([first, second]);
    expect(support.space).toEqual({ seat: "mic", track: "source-mic", dimension: 2 });
    add(alice.person, [0, 1, 0], "different-dimension");
    expect(currentProfileDigest(readVoiceLibrary(), support)).toBe(support.digest);
    expect(currentProfileDigest(readVoiceLibrary(), { ...support, model: "another-model" })).not.toBe(support.digest);
    expect(compareCorrections({ store, meeting: record.id }).changes).toEqual([]);
    add(alice.person, [1, 0], "new-print");
    expect(currentProfileDigest(readVoiceLibrary(), support)).not.toBe(support.digest);
    const replay = await score(settings.voice, 0.7);
    expect(replay[0]?.learning).toEqual(labels[0]?.learning);
    expect(compareCorrections({ store, meeting: record.id }).changes.map((row) => row.item)).toContain(previous.id);
    await expect(
        preparePreviewLabels({ opened, settings, voiceLibrary: readVoiceLibrary, learningSupport: snapshot.support })
    ).rejects.toThrow("support");
    const lost = await preparePreviewLabels({ opened, settings, voiceLibrary: snapshot.voiceLibrary });
    expect((await lost(settings.voice, 0.7))[0]?.learning).toBeUndefined();

    // Another address under the same name leaves the saved name-only profile with no single owner.
    const { prepareAffectedDrafts } = await import("./engine/learning/correction-draft");
    const rivalPrint = { ...basePrint, embedding: [1, 1], sourceSha: "rival", meeting: "rival", track: "source-mic" };
    const rival = insertVoiceSample({
        project,
        print: rivalPrint as typeof basePrint,
        owner: { name: alice.person, email: "rival@example.com" },
        source: sourceForVoicePrint(rivalPrint as typeof basePrint),
        model: "fixture-model",
        origin: "enrol",
        acquiredBy: "manual",
        decision: { token: "rival-token", item: "i9" },
    });
    if (rival.status !== "added") {
        throw new Error("Missing rival print");
    }
    const config = meetingsConfigSchema.parse({});
    config.global.speakerLabels.voice.prepareCorrectionDrafts = true;
    await prepareAffectedDrafts({ store, config: async () => config, tokens: new Set(["rival-token"]) });
    expect(existsSync(join(store.folder(record.id), "voice-correction-draft.json"))).toBe(true);
});

test("E10 preview consumes verified journal support, keeps refusals and withholds a missing proof", async () => {
    const { learningMaterialDigest } = await import("./engine/learning/material");
    const { currentProfileDigest, readLearningSnapshot } = await import("./engine/learning/profile-view");
    const project = "verified-fixture";
    const { store, opened, record } = await sampledMeeting(project);
    const training = await store.create(
        {
            project,
            title: "Earlier",
            start: "2026-10-01T10:00:00Z",
            createdBy: "new",
            items: [
                {
                    id: "i1",
                    kind: "speaker-range",
                    label: "One",
                    fromSec: 0,
                    toSec: 5,
                    status: "suggested",
                    suggestedAt: basePrint.confirmedAt,
                    speaker: alice.person,
                    rules: [MeetingRule.VoiceEmbedding],
                },
            ],
        },
        { command: "new", change: "fixture" }
    );
    const journal = new DecisionJournal({ store });
    const { entry } = await journal.apply({
        meeting: training.id,
        actor: { kind: "window" },
        action: { kind: "confirm", items: ["i1"] },
    });
    const after = { ...basePrint, meeting: training.id, confirmedAt: entry!.at, question: "i1" };
    await store.withRecords({
        ids: [training.id],
        fn: async () => {
            journal.publishBackfilledVoices(
                training.id,
                [
                    {
                        project,
                        person: alice.person,
                        token: entry!.token,
                        model: "fixture-model",
                        item: "i1",
                        origin: "confirm",
                        acquiredBy: "live",
                        after,
                        source: sourceForVoicePrint(after),
                    },
                ],
                false
            );
        },
    });
    const sample = readVoiceLibrary().library.samples[0]!;
    const rejected = { ...after, meeting: "another", sourceSha: "another" };
    const other = insertVoiceSample({
        project,
        print: rejected,
        source: sourceForVoicePrint(rejected),
        owner: { name: bob.person },
        model: "fixture-model",
        origin: "enrol",
        acquiredBy: "manual",
    });
    if (other.status !== "added") {
        throw new Error("Missing test refusal");
    }
    voiceLibraryModule.correctVoiceSample({ kind: "reject", id: other.id, reason: "bad-audio" });
    const options = {
        store,
        meeting: record.id,
        project,
        scope: "project" as const,
        model: "fixture-model",
        policy: "verified" as const,
        owners: [{ name: alice.person }],
    };
    const proof = {
        id: sample.id,
        digest: learningMaterialDigest(sample, "fixture-model"),
        checkedAt: entry!.at,
        route: "verified" as const,
        speech: "single" as const,
    };
    const settings = meetingsConfigSchema.parse({}).global.speakerLabels;
    settings.voice.sampleScope = "project";
    settings.seat.enabled = false;
    const run = async (proofs: (typeof proof)[]) => {
        const frozen = readLearningSnapshot({ ...options, proofs });
        expect(frozen.view.library.rejected).toMatchObject([{ reason: "bad-audio" }]);
        const score = await preparePreviewLabels({
            opened,
            settings,
            voiceLibrary: frozen.voiceLibrary,
            learningSupport: frozen.support,
            readVoiceLines: async () => [timedLine(0, 0, [1, 0], "mic")],
        });
        return score(settings.voice, 0.7);
    };
    const unverified = { ...after, meeting: "unverified", sourceSha: "unverified" };
    expect(
        insertVoiceSample({
            project,
            print: unverified,
            source: sourceForVoicePrint(unverified),
            owner: { name: alice.person },
            model: "fixture-model",
            origin: "enrol",
            acquiredBy: "manual",
        }).status
    ).toBe("added");
    const [label] = await run([proof]);
    expect(label).toMatchObject({
        person: alice.person,
        learning: { policy: "verified", profiles: [{ ids: [sample.id] }] },
    });
    expect(label?.learning?.trialProfiles).toBeUndefined();
    // A later write beside the decision (here a confidence) leaves the same decision standing.
    await store.update(training.id, { command: "fixture", change: "refresh" }, (current) => {
        current.items[0]!.confidence = 0.42;
    });
    expect((await run([proof]))[0]?.learning?.profiles).toMatchObject([{ ids: [sample.id] }]);
    expect(currentProfileDigest(readVoiceLibrary(), label!.learning!)).toBe(label!.learning!.digest);
    expect(await run([])).toEqual([]);
    await journal.revert({ meeting: training.id, token: entry!.token, actor: { kind: "window" } });
    expect(currentProfileDigest(readVoiceLibrary(), label!.learning!)).not.toBe(label!.learning!.digest);
    expect(await run([proof])).toEqual([]);
});

test("voice preview names a legacy room occupant before joining and after leaving the call", async () => {
    const { record, opened } = await sampledMeeting("legacy-room-call-stay-fixture");
    record.seats = { room: [alice.person, bob.person], remote: [] };
    addVoicePrint(record.project!, bob.person, { ...basePrint, sourceSha: "legacy-room-training" }, "fixture-model");
    spies.push(spyOn(voices, "voiceReadMeeting").mockResolvedValue(opened));
    const { speakerLabels, suggest } = meetingsConfigSchema.parse({}).global;
    speakerLabels.seat.enabled = false;
    const preview = await preparePreviewLabels({
        opened,
        settings: speakerLabels,
        presence: [
            { name: alice.person, fromSec: 0, toSec: 15 },
            { name: bob.person, fromSec: 5, toSec: 10 },
        ],
    });
    const labels = await preview(speakerLabels.voice, suggest.applyAbove);
    expect(labels.map(({ index, person, reason }) => [index, person, reason])).toEqual([
        [0, bob.person, "named"],
        [1, bob.person, "named"],
        [2, bob.person, "named"],
    ]);
});

test("threshold preview rescores a shared seat from local voice evidence without saving embeddings", async () => {
    const { opened, record, embed } = await sampledMeeting("threshold-seeds-fixture");
    // Only Alice appears in the source attendance. Bob shares her saved room seat.
    record.seats = { room: [alice.person, bob.person], remote: [] };
    record.items.push({
        id: "i1",
        kind: "speaker-range",
        status: "suggested",
        suggestedAt: record.start!,
        label: "Speaker 1",
        speaker: alice.person,
        fromSec: 0,
        toSec: 5,
        rules: [MeetingRule.SpeakingIndicator],
        confidence: 0.75,
        evidence: { transcriptLine: 0 },
    });
    spies.push(spyOn(voices, "voiceReadMeeting").mockResolvedValue(opened));
    const config = meetingsConfigSchema.parse({ global: { speakerLabels: { voice: { compute: { workers: 1 } } } } });
    spies.push(spyOn(opened, "config").mockResolvedValue(config));
    const { speakerLabels } = config.global;
    const enrollment = spyOn(voiceLibraryModule, "readVoiceLibrary");
    spies.push(enrollment);
    const score = await preparePreviewLabels({ opened, settings: speakerLabels, presence: await opened.presence() });
    expect((await score(speakerLabels.voice, 0.8))[1]?.person).toBeUndefined();
    expect((await score(speakerLabels.voice, 0.7))[1]).toMatchObject({ person: alice.person, reason: "named" });
    expect((await score(speakerLabels.voice, 0.72))[1]?.person).toBe(alice.person);
    expect(enrollment).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls.map(([options]) => options.cachePath)).toEqual([""]);
    expect(readVoiceStore(record.project!).people).toEqual({});
});

test("a human-confirmed range seeds a line only when it spans the whole line", async () => {
    const { record, opened } = await sampledMeeting("whole-line-seed-fixture");
    record.seats = { room: [alice.person, bob.person], remote: [] };
    const meeting = await opened.meeting();
    meeting.transcript = [0, 5, 10, 15].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "Hello." }));
    const config = meetingsConfigSchema.parse({});
    config.global.speakerLabels.seat.enabled = false;
    spies.push(
        spyOn(opened, "presence").mockResolvedValue([
            { name: alice.person, fromSec: 0, toSec: 20 },
            { name: bob.person, fromSec: 0, toSec: 20 },
        ]),
        spyOn(opened, "evidence").mockResolvedValue({
            segments: [{ startSec: 0, endSec: 20, channel: "mic" }],
            files: [],
            speaking: [],
        }),
        spyOn(voice, "embedVoiceLines").mockImplementation(async (input) =>
            input.spans.map((span) => timedLine(span.index, span.fromSec, span.index < 2 ? [1, 0] : [0, 1], "mic"))
        )
    );
    const decision = {
        token: "answer",
        actor: { kind: "listen" as const },
        entry: { action: "answer" as const, question: "i2" },
        previous: { status: "suggested" as const },
    };
    const range = {
        id: "i1",
        kind: "speaker-range" as const,
        status: "confirmed" as const,
        suggestedAt: record.start!,
        label: "Speaker 1",
        speaker: alice.person,
        fromSec: 0,
        toSec: 0,
        rules: [],
        decision,
    };
    record.items.push(range, {
        id: "i2",
        kind: "question",
        status: "confirmed",
        suggestedAt: record.start!,
        about: "speaker",
        fromSec: 0,
        toSec: 0,
        decides: ["i1"],
        choices: [alice.person],
        answer: alice.person,
        question: "Who spoke?",
        rules: [],
        decision,
    });
    const preview = () =>
        proposeSpeakerLabels(opened, config.global.speakerLabels, undefined, {
            voiceOnly: true,
            applyAbove: config.global.suggest.applyAbove,
        });

    // The decision ends where the 5 s line starts: the rest of the line was never decided.
    expect(await preview()).toEqual([]);
    range.toSec = 5;
    expect((await preview())[1]?.person).toBe(alice.person);
});

test("a voice name never replaces a line a person or an agent named, whatever its age; it may agree with it", async () => {
    const { record, opened } = await sampledMeeting("stated-line-fixture");
    record.seats = { room: [alice.person, bob.person], remote: [] };
    const meeting = await opened.meeting();
    const stated = (id: string, fromSec: number) => ({
        id,
        kind: "speaker-range" as const,
        status: "suggested" as const,
        suggestedAt: record.start!,
        label: "Speaker 1",
        fromSec,
        toSec: fromSec,
        speaker: alice.person,
        rules: [MeetingRule.Agent],
        evidence: { reason: "Alice answers her own question." },
    });
    record.items.push(stated("i1", 0), stated("i2", 5));
    const labels: ReturnType<typeof nameByVoice> = [bob.person, alice.person, bob.person].map((person, index) => ({
        labeler: "voice",
        index,
        seat: "mic",
        person,
        reason: "named",
        score: 0.8,
    }));
    const fresh = suggestItems({
        record,
        meeting,
        labels,
        rules: ["speakers"],
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        questionBudget: 0,
        now: record.start!,
    });
    const named = fresh.flatMap((item) =>
        item.kind === "speaker-range" && item.speaker ? [[item.evidence?.transcriptLine, item.speaker]] : []
    );
    // Line 0: the agent's Alice stands. Line 1: the voice agrees with the agent. Line 2: nobody named it, so it fills.
    expect(named.filter(([line]) => line === 0)).toEqual([]);
    expect(named.filter(([, speaker]) => speaker === bob.person)).toEqual([[2, bob.person]]);
});

test("exclusion survives the preview contract and creates a question even for short lines and a zero question budget", async () => {
    const { record, opened, store } = await sampledMeeting("exclusion-question-fixture");
    const meeting = await opened.meeting();
    const config = meetingsConfigSchema.parse({});
    const labels: ReturnType<typeof nameByVoice> = [0, 1].map((index) => ({
        labeler: "voice",
        index,
        seat: "mic",
        person: bob.person,
        reason: "exclusion",
        score: 0.45,
        margin: 0.45,
        next: { person: alice.person, score: 0 },
    }));
    const rows = labels.map((row) => ({
        ...row,
        labeler: "voice" as const,
        fromSec: row.index * 5,
        toSec: row.index * 5 + 5,
        text: "First.",
        current: "Speaker 1",
    }));
    expect(voicesPreview.result.parse({ meeting: record.id, lines: rows }).lines).toEqual(rows);
    const fresh = suggestItems({
        record,
        meeting,
        labels,
        rules: ["speakers"],
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        questionBudget: 0,
        now: record.start!,
    });
    // toMatchObject below may write its matchers into the received objects, so the store gets a copy taken first.
    const stored = structuredClone(fresh);
    const ranges = fresh.filter((item) => item.kind === "speaker-range" && item.evidence?.reason === "exclusion");
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toMatchObject({
        status: "suggested",
        confidence: 0.45,
        rules: [MeetingRule.VoiceEmbedding],
        evidence: { margin: 0.45 },
    });
    expect(fresh.find((item) => item.kind === "question")).toMatchObject({
        choices: expect.arrayContaining([bob.person]),
        decides: ranges.map((item) => item.id),
        evidence: { reason: "exclusion" },
    });
    await store.update(record.id, { command: "suggest", change: "fixture" }, (current) => {
        current.items.push(...stored);
    });
    const bulk = await new DecisionJournal({ store }).plan({
        meeting: record.id,
        actor: { kind: "cli" },
        action: { kind: "confirm", items: [], minConfidence: 0 },
    });
    expect(
        bulk.skipped.filter((skip) => ranges.some((range) => range.id === skip.id)).map((skip) => skip.needs)
    ).toEqual(["listen", "listen"]);
    record.items.push(...ranges);
    expect(correctionsOf(record, config, { withSuggested: true, applyAbove: 0, format: "json" }).ranges).toEqual([]);
    ranges[0]!.status = "confirmed";
    expect(correctionsOf(record, config, { withSuggested: true, applyAbove: 0, format: "json" }).ranges).toHaveLength(
        1
    );
});

test("a live speaking indicator enrols its own line only when the existing rule clears applyAbove", async () => {
    const { opened, record } = await sampledMeeting("indicator-seed-fixture");
    record.seats = { room: ["Owner Example"], remote: [{ name: alice.person }, { name: bob.person }] };
    const presence = [alice, bob].map((stay) => ({ name: stay.person, fromSec: 0, toSec: 30 }));
    spies.push(
        spyOn(opened, "evidence").mockResolvedValue({
            selfName: "Owner Example",
            files: [],
            segments: [
                { startSec: 0, endSec: 5, channel: "system", liveName: alice.person },
                { startSec: 5, endSec: 20, channel: "system" },
            ],
            speaking: [{ tSec: 0, speaking: [alice.person] }],
        }),
        spyOn(opened, "sound").mockResolvedValue({
            tracks: [],
            slice: (line) => ({
                fileFromSec: line.fromSec,
                fileToSec: line.toSec,
                track: "source-call",
                path: "call.wav",
                channel: 0,
                clock: "source",
            }),
        })
    );
    const labelers = meetingsConfigSchema.parse({}).global.speakerLabels;
    labelers.seat.enabled = false;
    const preview = (applyAbove: number) =>
        proposeSpeakerLabels(opened, labelers, presence, { voiceOnly: true, applyAbove });
    const rows = await preview(0.7);
    expect(rows[0]?.person).toBeUndefined();
    expect(rows[1]).toMatchObject({ reason: "named", person: alice.person });
    expect(await preview(0.71)).toEqual([]);
});

test("guarded temporary voice samples require a current reading on the sample line", async () => {
    const { opened, record } = await sampledMeeting("guarded-indicator-seed-fixture");
    const presence = [alice, bob].map((stay) => ({ name: stay.person, fromSec: 0, toSec: 30 }));
    record.seats = { room: [alice.person, bob.person], remote: [] };
    record.items.push({
        id: "i1",
        kind: "speaker-range",
        status: "suggested",
        label: "Speaker 1",
        fromSec: 0,
        toSec: 0,
        speaker: alice.person,
        rules: [MeetingRule.SpeakingIndicator],
        confidence: 0.95,
        suggestedAt: record.start!,
        evidence: { transcriptLine: 0 },
    });
    const labelers = meetingsConfigSchema.parse({}).global.speakerLabels;
    labelers.seat.enabled = false;
    const legacy = await proposeSpeakerLabels(opened, labelers, presence, { voiceOnly: true });
    expect(legacy[1]).toMatchObject({ reason: "named", person: alice.person });
    const guarded = await proposeSpeakerLabels(opened, labelers, presence, {
        voiceOnly: true,
        attributionMode: "guarded",
    });
    expect(guarded).toEqual([]);
});

test("a remote person the call's indicator never shows speaking holds no line back once it shows another remote", async () => {
    const carol = "Carol Example";
    const { opened, record } = await sampledMeeting("never-speaking-fixture");
    record.seats = { room: ["Owner Example"], remote: [{ name: alice.person }, { name: bob.person }, { name: carol }] };
    const callPrint = { ...basePrint, seat: "call" as const, track: "source-call" as const };
    addVoicePrint(record.project!, alice.person, { ...callPrint, embedding: [1, 0, 0] }, "fixture-model");
    addVoicePrint(
        record.project!,
        bob.person,
        { ...callPrint, sourceSha: "bob-training", embedding: [0, 1, 0] },
        "fixture-model"
    );
    const meeting = await opened.meeting();
    meeting.transcript = [0, 15, 30, 45].map((startSec) => ({ speaker: "Speaker 1", startSec, text: "Hello." }));
    const presence = [alice.person, bob.person, carol].map((name) => ({ name, fromSec: 0, toSec: 60 }));
    // Each read shows two people, so no read alone names a line and seeds a temporary sample.
    let speaking: Array<{ tSec: number; speaking: string[] }> = [];
    spies.push(
        spyOn(opened, "evidence").mockImplementation(async () => ({
            selfName: "Owner Example",
            files: [],
            segments: [{ startSec: 0, endSec: 60, channel: "system" }],
            speaking,
        })),
        spyOn(opened, "sound").mockResolvedValue({
            tracks: [],
            slice: (request) => ({
                fileFromSec: request.fromSec,
                fileToSec: request.toSec,
                track: "source-call",
                path: "call.wav",
                channel: 0,
                clock: "source",
            }),
        }),
        // Alice scores 0.5 on every line: past the ordinary gate (0.45), under the one for an unsampled person (0.55).
        spyOn(voice, "embedVoiceLines").mockImplementation(async (input) =>
            input.spans.map((span) => timedLine(span.index, span.fromSec, [0.5, 0, Math.sqrt(0.75)], "call"))
        )
    );
    const config = meetingsConfigSchema.parse({});
    config.global.speakerLabels.seat.enabled = false;
    // Each person has one print; the split of three people at one seat would otherwise wait for more.
    config.global.speakerLabels.voice.minSamples = 1;
    const second = async () =>
        (await proposeSpeakerLabels(opened, config.global.speakerLabels, presence, { voiceOnly: true })).find(
            (row) => row.index === 1
        );

    // The indicator shows Alice and Bob, never Carol: Carol said none of the call's lines.
    const renderSecond = async (attributionMode: "legacy" | "guarded" = "legacy") => {
        const draft = structuredClone(record);
        const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels, presence, {
            voiceOnly: true,
            attributionMode,
        });
        const changes = planSuggestions({
            record: draft,
            meeting,
            labels,
            rules: ["speakers"],
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            now: record.start!,
        });
        applySuggestionChanges(draft, changes);
        const line = correctTranscript({
            record: draft,
            transcript: meeting.transcript,
            config,
            format: "json",
            withSuggested: true,
        }).entries[1]!;
        return {
            reason: labels.find((l) => l.index === 1)?.reason,
            band: line.band,
            speaker: line.speaker,
            at: line.startSec,
            text: line.text,
        };
    };
    const before = await renderSecond();
    speaking = [{ tSec: 0, speaking: [alice.person, bob.person] }];
    const after = await renderSecond();
    expect([after.at, after.text]).toEqual([before.at, before.text]);
    expect(before.reason).toBe("unsampled-present");
    expect(after.reason).toBe("named");
    expect(after.speaker).not.toEqual(before.speaker);
    expect(after.band).not.toBe("confirmed");
    expect(await renderSecond("guarded")).toEqual(before);
    const named = await second();
    expect(named).toMatchObject({ reason: "named", person: alice.person });
    expect(named?.score).toBeCloseTo(0.5);
    config.global.speakerLabels.voice.skipUnsampledNeverSpeaking = false;
    expect(await second()).toMatchObject({ reason: "unsampled-present", next: { person: carol } });
    config.global.speakerLabels.voice.skipUnsampledNeverSpeaking = true;

    // Shown speaking once, Carol may have said any line, so a line under the unsampled gate still waits for her.
    speaking = [
        { tSec: 0, speaking: [alice.person, bob.person] },
        { tSec: 31, speaking: [bob.person, carol] },
    ];
    expect(await second()).toMatchObject({ reason: "unsampled-present", next: { person: carol } });

    // An indicator that shows only the user did not show that it works for the call.
    speaking = [{ tSec: 0, speaking: ["Owner Example"] }];
    expect(await second()).toMatchObject({ reason: "unsampled-present", next: { person: carol } });

    // A meeting with no speaking reads at all is named as before.
    speaking = [];
    expect(await second()).toMatchObject({ reason: "unsampled-present", next: { person: carol } });

    // A real attendance boundary can remove Carol from the target without relying on an indicator anywhere else.
    presence[2]!.fromSec = 30;
    expect(await renderSecond("guarded")).toMatchObject({ reason: "named" });
});

test("guarded voice naming keeps only a measured lead at zero thresholds", () => {
    const gate = { score: 0, margin: 0, unsampledScore: 0, loneScore: 0, strangerScore: 0 };
    const score = (store: VoiceStore, attributionMode: "legacy" | "guarded") =>
        name({ store, gate, attributionMode, applyAbove: 0 })[0];
    const absent = storeOf({ [alice.person]: [[1, 0]] });
    const tied = storeOf({ [alice.person]: [[1, 0]], [bob.person]: [[1, 0]] });
    const clear = storeOf({ [alice.person]: [[1, 0]], [bob.person]: [[0, 1]] });
    expect(score(absent, "legacy")).toMatchObject({ person: alice.person, score: 1 });
    expect(score(tied, "legacy")).toMatchObject({ person: alice.person, score: 1 });
    expect(score(absent, "guarded")).toMatchObject({ person: alice.person, score: 1, reviewOnly: true });
    expect(score(tied, "guarded")).toMatchObject({ reason: "below-gate", score: 1 });
    expect(score(tied, "guarded")?.person).toBeUndefined();
    expect(score(clear, "guarded")).toEqual(score(clear, "legacy"));
});

test("the guarded seat pass keeps a weak sole survivor provisional in every reader after reopening", async () => {
    const config = meetingsConfigSchema.parse({});
    config.global.speakerLabels.voice.enabled = false;
    config.global.suggest.applyAbove = 0;
    const person = alice.person;
    const one = async ({
        activity,
        energy,
        attributionMode,
    }: {
        activity: number;
        energy?: number;
        attributionMode: "legacy" | "guarded";
    }) => {
        const { store, record, opened } = await sampledMeeting(
            `guard-fixture-${attributionMode}-${activity}-${energy}`
        );
        const meeting = await opened.meeting();
        const first = { ...meeting.transcript[0]!, endSec: 10 };
        meeting.transcript = [first];
        const evidence = {
            segments: [
                { startSec: 0, endSec: activity * 10, channel: "mic" as const },
                { startSec: activity * 10, endSec: 10, channel: "system" as const },
            ],
            speaking: [],
            files: [],
        };
        spies.push(spyOn(opened, "evidence").mockResolvedValue(evidence));
        const energyMicShare = () => energy;
        const labels = await proposeSpeakerLabels(opened, config.global.speakerLabels, await opened.presence(), {
            applyAbove: 0,
            energyMicShare,
            attributionMode,
        });
        const changes = planSuggestions({
            record,
            meeting,
            labels,
            evidence,
            energyMicShare,
            attributionMode,
            applyAbove: 0,
            rules: ["speakers"],
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            now: record.start!,
        });
        await store.update(record.id, { command: "suggest", change: "fixture" }, (draft) =>
            applySuggestionChanges(draft, changes)
        );
        const reopened = store.read(record.id)!;
        const range = reopened.items.find(
            (row) => row.kind === "speaker-range" && (row.speaker === person || row.candidates?.includes(person))
        )!;
        const opts = { record: reopened, transcript: meeting.transcript, config, withSuggested: true };
        return {
            label: labels[0],
            range,
            corrected: correctTranscript({ ...opts, format: "json" }).entries[0],
            look: lineSpeakerFacts(reopened, { fromSec: 0, toSec: 10 })({
                index: 0,
                label: first.speaker,
                startSec: 0,
            }),
            polish: speakerRows(reopened, meeting.transcript, { confirmed: "heard" })[0],
            review: reviewRow(reopened, range, undefined, { voices: () => undefined }),
            exported: transcriptMarkdown({ ...opts, frontmatter: false, timestamps: false, playLinks: false }),
        };
    };

    const weak = await one({ activity: 0.51, attributionMode: "legacy" });
    expect(weak.corrected).toMatchObject({ speaker: person, band: "applied" });
    for (const [activity, energy] of [
        [0.51, undefined],
        [0.51, 0.9],
        [0.9, undefined],
    ] as const) {
        const guarded = await one({ activity, energy, attributionMode: "guarded" });
        expect(guarded.label).toMatchObject({ person, reason: "seat-of-one", reviewOnly: true });
        expect(guarded.range).toMatchObject({
            confidence: 0.95,
            evidence: { reviewOnly: true, attributionGuard: "insufficient-support" },
        });
        expect(guarded.corrected?.band).toMatch(/guess|questioned/);
        expect(guarded.corrected?.speaker).not.toBe(person);
        expect(guarded.corrected).toMatchObject({ startSec: weak.corrected?.startSec, text: weak.corrected?.text });
        expect(guarded.look.suggested).toBeUndefined();
        expect(guarded.polish).toMatchObject({ name: null, confidence: null });
        expect(guarded.review.choices).toContainEqual(expect.objectContaining({ label: person, role: "candidate" }));
        expect(guarded.review.what).toContain(`? (${person})`);
        expect(guarded.exported.applied.entries[0]?.speaker).not.toBe(person);
    }

    const strong = await one({ activity: 0.9, energy: 0.9, attributionMode: "guarded" });
    expect(strong.corrected).toMatchObject({ speaker: person, band: "applied" });
    expect(strong.look.suggested).toMatchObject({ speaker: person });
    expect(strong.polish).toMatchObject({ name: person, confidence: 0.95 });
    expect(strong.exported.applied.entries[0]?.speaker).toBe(person);
});

test("only human speaker answers wholly containing a line persist prints; Undo reopens the store", async () => {
    const { record, opened } = await sampledMeeting("answer-voice-fixture");
    const question = {
        id: "i1",
        kind: "question" as const,
        about: "speaker" as const,
        group: "rules" as const,
        question: "Who speaks?",
        choices: [alice.person],
        fromSec: 0,
        toSec: 0,
        evidence: { endSec: 5 },
        status: "confirmed" as const,
        suggestedAt: "2026-11-01T10:00:00Z",
        answer: alice.person,
        rules: [],
    };
    const entry = journalEntrySchema.parse({
        token: "d1",
        at: "2026-11-01T10:00:00Z",
        meeting: record.id,
        question: "i1",
        actor: { kind: "listen" },
        action: { kind: "answer", question: "i1", answer: alice.person },
        changes: [{ id: "i1", after: question }],
    });
    expect(
        await saveAnsweredVoiceSamples({
            opened,
            entry: { ...entry, actor: { kind: "agent", harness: "fixture", session: null } },
        })
    ).toEqual([]);
    const changes = await saveAnsweredVoiceSamples({ opened, entry });
    expect(changes).toHaveLength(1);
    expect(readVoiceStore(record.project!).people[alice.person]?.samples[0]?.fromSec).toBe(0);
    undoAnsweredVoiceSamples(changes);
    expect(readVoiceStore(record.project!).people[alice.person]).toBeUndefined();
    addVoicePrint(
        record.project!,
        alice.person,
        { ...changes[0]!.after, confirmedAt: "2026-11-01T11:00:00Z" },
        "fixture-model"
    );
    undoAnsweredVoiceSamples(changes);
    expect(readVoiceStore(record.project!).people[alice.person]?.samples).toHaveLength(1);
});

test("a person's confirm of a name the voice model gave keeps that line as a sample; a confirm by threshold keeps none", async () => {
    const { record, opened } = await sampledMeeting("confirm-voice-fixture");
    const suggested = {
        id: "i7",
        kind: "speaker-range" as const,
        label: "Speaker 1",
        fromSec: 5,
        toSec: 5,
        speaker: alice.person,
        status: "suggested" as const,
        confidence: 0.71,
        rules: [MeetingRule.VoiceEmbedding],
        evidence: { labeler: "voice", reason: "named", seat: "mic", score: 0.71, transcriptLine: 1, endSec: 10 },
        suggestedAt: "2026-11-01T10:00:00Z",
    };
    const confirmed = {
        ...suggested,
        status: "confirmed" as const,
        decidedAt: "2026-11-01T10:05:00Z",
        decision: { token: "d7", previous: { status: "suggested" as const } },
    };
    const entry = journalEntrySchema.parse({
        token: "d7",
        at: "2026-11-01T10:05:00Z",
        meeting: record.id,
        actor: { kind: "window" },
        action: { kind: "confirm", items: ["i7"] },
        decided: ["i7"],
        changes: [{ id: "i7", before: suggested, after: confirmed }],
    });
    expect(
        await saveAnsweredVoiceSamples({
            opened,
            entry: { ...entry, action: { kind: "confirm", items: ["i7"], minConfidence: 0.5 } },
        })
    ).toEqual([]);
    expect(
        await saveAnsweredVoiceSamples({
            opened,
            entry: { ...entry, changes: [{ id: "i7", before: suggested, after: { ...confirmed, rules: [] } }] },
        })
    ).toEqual([]);
    const changes = await saveAnsweredVoiceSamples({ opened, entry });
    // Only the line the range names (5 s to 10 s), at the voice's seat, under the range's id.
    expect(
        changes.map((change) => [change.person, change.after.fromSec, change.after.toSec, change.after.question])
    ).toEqual([[alice.person, 5, 10, "i7"]]);
    expect(readVoiceStore(record.project!).people[alice.person]?.samples).toHaveLength(1);
    undoAnsweredVoiceSamples(changes);
    expect(readVoiceStore(record.project!).people[alice.person]).toBeUndefined();
});

test("a voice that its own side's samples guess stays that guess when samples of any side name the same person", () => {
    const at = (cosine: number) => [cosine, Math.sqrt(1 - cosine * cosine)];
    const sample = (seat: "mic" | "call", embedding: number[]) => ({
        meeting: "earlier",
        sourceSha: "a".repeat(64),
        seat,
        track: `source-${seat}` as const,
        fromSec: 0,
        toSec: 9,
        embedding,
        confirmedAt: "2026-01-01T00:00:00.000Z",
    });
    const run = (people: VoiceStore["people"]) =>
        nameByVoice({
            naming: "group",
            attended: ["Alice Example", "Bob Example"].map((person) => ({
                person,
                seat: "mic",
                fromSec: 0,
                toSec: 999,
            })),
            gate: { score: 0.99, margin: 0.5, loneScore: 0.99, unsampledScore: 0.99, strangerScore: 0 },
            minSeconds: 1,
            store: { version: 1, model: "test-model", people },
            groups: new Map([
                [
                    "g",
                    {
                        group: "g",
                        vector: at(0.85),
                        seconds: 600,
                        seat: "mic",
                        track: "source-mic",
                        model: "test-model",
                    },
                ],
            ]),
            lines: [{ index: 0, seat: "mic", track: "source-mic", group: "g", fromSec: 10, toSec: 20, channels: [] }],
        })[0]!;
    const same = run({ "Alice Example": { samples: [sample("mic", [1, 0])] } });
    expect(same).toMatchObject({ person: "Alice Example", band: "sure", reviewOnly: true });
    expect(same.score).toBeGreaterThan(0.9);
    // Another person from any side: the wider pass decides as before, and its name is never sure.
    const other = run({
        "Alice Example": { samples: [sample("mic", [1, 0])] },
        "Bob Example": { samples: [sample("call", at(0.85))] },
    });
    expect(other.band).toBe("check");
});

test("group naming adds the group's name as a guess to a line that names nobody, and never overrides a line's own name", () => {
    const store = storeOf({ "Alice Example": [[1, 0]], "Bob Example": [[0, 1]] });
    const lines = [
        line([0.98, 0.05], { index: 0, group: "s1" }),
        line([0.9, 0.2], { index: 1, group: "s1" }),
        // Alone, this line goes to Bob. Its group is Alice, and the line keeps its own name.
        line([0.3, 0.9], { index: 2, group: "s1" }),
        line([0.05, 0.99], { index: 3, group: "s2", fromSec: 10, toSec: 20 }),
        line([0.1, 0.95], { index: 4 }),
        // Alone, this line names nobody. Its group is Alice, so it gets her as a guess.
        line([-0.6, -0.5], { index: 5, group: "s1" }),
        line([1, 0.02], { index: 6, group: "s1" }),
    ];
    const input = { ...settings, store, attended: [alice, bob], lines };
    const alone = nameByVoice(input);
    const grouped = nameByVoice({ ...input, naming: "group" });

    expect(alone.map((label) => label.person)).toEqual([
        "Alice Example",
        "Alice Example",
        "Bob Example",
        "Bob Example",
        "Bob Example",
        undefined,
        "Alice Example",
    ]);
    expect(nameByVoice({ ...input, naming: "line" })).toEqual(alone);
    // Every line that names somebody by itself keeps its own label, also against its group.
    expect(grouped.filter((_, i) => i !== 5)).toEqual(alone.filter((_, i) => i !== 5));
    expect(grouped[5]).toMatchObject({ person: "Alice Example", reason: "named", reviewOnly: true, voiceGroup: "s1" });
    // The guess carries its group's confidence and band.
    expect(grouped[5]!.score).toBeGreaterThan(0.5);
    expect(grouped[5]!.band).toMatch(/^(sure|check)$/);

    const strangers = nameByVoice({
        ...input,
        naming: "group",
        lines: [line([-1, 0.01], { index: 0, group: "s1" }), line([-1, -0.01], { index: 1, group: "s1" })],
    });
    expect(strangers.map((label) => [label.person, label.reason])).toEqual([
        [undefined, "below-gate"],
        [undefined, "below-gate"],
    ]);
});

test("a voice keeps the name that other meetings give it, whatever the answers of this meeting say", () => {
    const named = (options: { answered: string; samples: "other" | "this" }) => {
        const names: { all: Array<[string, string | undefined]>; alone: Array<[string, string | undefined]> } = {
            all: [],
            alone: [],
        };
        const samples = storeOf({ "Alice Example": [[1, 0]], "Bob Example": [[0, 1]] });
        const meeting = Object.values(samples.people)[0]!.samples[0]!.meeting;
        nameByVoice({
            ...settings,
            naming: "group",
            store: samples,
            meeting: options.samples === "this" ? meeting : "a-later-meeting",
            attended: [alice, bob],
            // Every line of the voice is decided, so the run itself has no open line to name.
            lines: [line([0.98, 0.05], { index: 0, group: "s1" }), line([0.97, 0.1], { index: 1, group: "s1" })],
            answered: new Map([
                [0, options.answered],
                [1, options.answered],
            ]),
            groups: new Map([
                ["s1", { vector: [0.98, 0.05], seconds: 60, seat: "mic", track: "source-mic", model: "fixture-model" }],
            ]),
            onGroupNames: (all, alone = []) => {
                names.all.push(...all.map((one) => [one.group, one.person] as [string, string | undefined]));
                names.alone.push(...alone.map((one) => [one.group, one.person] as [string, string | undefined]));
            },
        });
        return names;
    };
    expect(named({ answered: "Bob Example", samples: "other" })).toEqual({ all: [], alone: [["s1", "Alice Example"]] });
    // A sample of this meeting may come from the answer itself, so it names nobody here.
    expect(named({ answered: "Bob Example", samples: "this" }).alone).toEqual([["s1", undefined]]);
});

test("group naming: the lines a person named in this meeting name their voice groups as guesses, and no saved sample is needed", () => {
    const stay = (person: string) => ({ person, seat: "mic" as const, fromSec: 0, toSec: 1000 });
    const at = (index: number) => ({ index, fromSec: index * 40, toSec: index * 40 + 30 });
    const lines = [
        line([1, 0.02], { ...at(0), group: "s1" }),
        line([0.99, 0.05], { ...at(1), group: "s1" }),
        line([0.98, -0.04], { ...at(2), group: "s1" }),
        line([0.97, 0.1], { ...at(3), group: "s1" }),
        line([0.02, 1], { ...at(4), group: "s2" }),
        line([0.05, 0.99], { ...at(5), group: "s2" }),
        line([-0.03, 0.98], { ...at(6), group: "s2" }),
        line([0.01, 0.97], { ...at(7), group: "s2" }),
        // No answer in this group: its voice is the answered Bob's.
        line([0.04, 0.99], { ...at(8), group: "s3" }),
        // In Alice's group, and the line itself sounds like Bob.
        line([0.1, 0.98], { ...at(9), group: "s1" }),
    ];
    const certain = new Map([
        ...[0, 1, 2].map((index): [number, string] => [index, "Alice Example"]),
        ...[4, 5, 6, 7].map((index): [number, string] => [index, "Bob Example"]),
    ]);
    const labels = nameByVoice({
        ...settings,
        store: storeOf({}),
        lines,
        attended: [stay("Alice Example"), stay("Bob Example")],
        naming: "group" as const,
        certain,
        answered: certain,
    });

    expect(
        [3, 8, 9].map((index) => {
            const label = labels[index]!;
            return [label.person, label.reviewOnly, label.band, label.groupBasis, label.next?.person];
        })
    ).toEqual([
        ["Alice Example", true, "sure", "answered", undefined],
        ["Bob Example", true, "sure", "answered", undefined],
        ["Alice Example", true, "check", "answered", "Bob Example"],
    ]);
    // An answered line keeps what the person said: the voice gives it no label of its own.
    expect(labels[0]!.voiceGroup).toBeUndefined();
});

test("group naming: a voice whose own lines are all answered still lends its person to a line it leads", () => {
    const at = (index: number) => ({ index, fromSec: index * 40, toSec: index * 40 + 30 });
    const own = [
        line([1, 0.02], { ...at(0), group: "s1" }),
        line([0.99, 0.05], { ...at(1), group: "s1" }),
        line([0.02, 1], { ...at(2), group: "s2" }),
        line([0.05, 0.99], { ...at(3), group: "s2" }),
    ];
    const led = line([], { ...at(4), channels: [], mainVoice: { group: "s1", share: 0.9, seconds: 9 } });
    const named = (lines: VoiceLine[], people: string[]) => {
        const groups = new Map<string, string | undefined>();
        const answered = new Map(people.map((person, index) => [index, person]));
        const labels = nameByVoice({
            ...settings,
            store: storeOf({}),
            lines,
            attended: ["Alice Example", "Bob Example"].map((person) => ({
                person,
                seat: "mic" as const,
                fromSec: 0,
                toSec: 1000,
            })),
            naming: "group" as const,
            certain: answered,
            answered,
            onGroupNames: (all) => {
                for (const name of all) {
                    groups.set(name.group, name.person);
                }
            },
        });
        return { labels, groups };
    };
    const { labels, groups } = named([...own, led], ["Alice Example", "Alice Example", "Bob Example"]);

    expect(labels[4]).toMatchObject({
        person: "Alice Example",
        reviewOnly: true,
        groupBasis: "answered",
        voiceGroup: "s1",
        mainVoice: 0.9,
    });
    // The words witness hears the name too, else the line would show a number.
    expect(groups.get("s1")).toBe("Alice Example");
    // The other voices read as they do without the line.
    expect(labels.slice(0, 4)).toEqual(named(own, ["Alice Example", "Alice Example", "Bob Example"]).labels);
    // Answers that split evenly say nobody.
    expect(named([...own, led], ["Alice Example", "Bob Example"]).labels[4]!.person).toBeUndefined();
});

test("group naming cuts a line heard as several voices at its turns, each piece a guess of its group's person", () => {
    const stay = (person: string) => ({ person, seat: "mic" as const, fromSec: 0, toSec: 1000 });
    const at = (index: number) => ({ index, fromSec: index * 40, toSec: index * 40 + 30 });
    const answered = new Map([
        ...[0, 1, 2].map((index): [number, string] => [index, "Alice Example"]),
        ...[4, 5, 6].map((index): [number, string] => [index, "Bob Example"]),
    ]);
    const lines = [
        ...[0, 1, 2, 3].map((index) => line([1, 0.02 * index], { ...at(index), group: "s1" })),
        ...[4, 5, 6, 7].map((index) => line([0.02 * index, 1], { ...at(index), group: "s2" })),
    ];
    // Alice from 400 s to 403 s, a breath of Bob's group, Bob from 403.2 s to 406 s.
    const turns = [
        { fromSec: 400, toSec: 403, group: "s1" },
        { fromSec: 403, toSec: 403.3, group: "s2" },
        { fromSec: 403.2, toSec: 406, group: "s2" },
    ];
    const turnLine = {
        index: 10,
        seat: "mic" as const,
        turns,
        text: "Takže to pošleš zítra? Jo, pošlu to ráno.",
        asked: ["Alice Example"],
    };
    const input = {
        ...settings,
        store: storeOf({}),
        lines,
        attended: [stay("Alice Example"), stay("Bob Example")],
        naming: "group" as const,
        certain: answered,
        answered,
    };
    const labels = nameByVoice({ ...input, turnLines: [turnLine] });
    const cut = labels.find((label) => label.index === 10);

    expect(cut).toMatchObject({ person: "Alice Example + Bob Example", reason: "named", reviewOnly: true });
    // No word times: the cut sits at the share of the speech time (3.2 s of 6 s, the letters of "Jo,"), and every
    // piece keeps 80 % of its group's name.
    expect(cut?.turns?.placement).toBe("share");
    expect(cut?.turns?.segments.map((segment) => [segment.fromWord, segment.person])).toEqual([
        [0, "Alice Example"],
        [4, "Bob Example"],
    ]);
    const group = labels.find((label) => label.index === 3)!;
    expect(cut?.turns?.segments[0]?.score).toBeCloseTo(0.8 * group.score!, 5);
    expect(cut?.band).toBe("check");

    // Word times place the cut on the first word whose middle comes after the turn starts: one word a second here,
    // so "zítra?" (403 s to 404 s) is Bob's by its time. The transcript marks its sentences, so the cut moves to the
    // sentence start one word on; without the marks it stays at "zítra?".
    const timedWords = (text: string) =>
        text.split(" ").map((word, i, all) => ({
            range: { location: all.slice(0, i).join(" ").length + (i ? 1 : 0), length: word.length },
            startSec: 400 + i,
            endSec: 400.8 + i,
            sourceId: "fixture",
        }));
    const timedCut = (text: string) =>
        nameByVoice({ ...input, turnLines: [{ ...turnLine, text, words: timedWords(text) }] }).find(
            (label) => label.index === 10
        );
    const timed = timedCut(turnLine.text);
    expect(timed?.turns?.placement).toBe("words");
    expect(timed?.turns?.segments.map((segment) => segment.fromWord)).toEqual([0, 4]);
    expect(timed?.score).toBeCloseTo(Math.min(group.score!, labels.find((label) => label.index === 7)!.score!), 5);
    expect(timedCut("takže to pošleš zítra jo pošlu to ráno")?.turns?.segments.map((one) => one.fromWord)).toEqual([
        0, 3,
    ]);
    // Voices that change more than four words from any sentence end change inside a sentence: the grouping is wrong
    // there, so the line keeps its question.
    expect(timedCut("Takže to pošleš zítra ráno nebo až v pondělí odpoledne, kdy to stihneš.")).toBeUndefined();

    // A turn whose group has no name, or a person the line cannot have, leaves the line to its question.
    const unnamed = [...turns, { fromSec: 406, toSec: 408, group: "s9" }];
    expect(nameByVoice({ ...input, turnLines: [{ ...turnLine, turns: unnamed }] }).some((l) => l.index === 10)).toBe(
        false
    );
    const onlyAlice = { ...turnLine, eligible: ["Alice Example"] };
    expect(nameByVoice({ ...input, turnLines: [onlyAlice] }).some((label) => label.index === 10)).toBe(false);
    // A voice that comes back (Alice, Bob, Alice again) is the grouping hearing a second voice inside one person's
    // speech: no cut.
    const back = [...turns, { fromSec: 406, toSec: 408, group: "s1" }];
    expect(nameByVoice({ ...input, turnLines: [{ ...turnLine, turns: back }] }).some((l) => l.index === 10)).toBe(
        false
    );
    // One voice with a breath of another is no cut.
    const breath = [turns[0]!, turns[1]!];
    expect(nameByVoice({ ...input, turnLines: [{ ...turnLine, turns: breath }] }).some((l) => l.index === 10)).toBe(
        false
    );

    // Only a line an open question asks about is cut, and only when the cut hears every voice of each name asked.
    const askedCut = (asked?: string[]) =>
        nameByVoice({ ...input, turnLines: [{ ...turnLine, asked }] }).find((label) => label.index === 10);
    expect(askedCut(undefined)).toBeUndefined();
    expect(askedCut(["Cleo Example"])).toBeUndefined();
    expect(askedCut(["Alice Example + Cleo Example"])).toBeUndefined();
    expect(askedCut(["Alice Example + Bob Example"])?.person).toBe("Alice Example + Bob Example");
});

test("group naming: a short sound of a voice lowers the certainty of its line, never the name or the voice's own certainty", () => {
    const store = storeOf({ "Alice Example": [[1, 0]], "Bob Example": [[0, 1]] });
    const heard = (seconds: number) => {
        const groups: number[] = [];
        const lines = [1, 2].map((index) =>
            line([1, 0.02 * index], {
                index,
                fromSec: index * 10,
                toSec: index * 10 + 8,
                group: "s1",
                ownVoice: { group: "s1", share: 1, seconds: index === 1 ? 8 : seconds },
            })
        );
        const [long, short] = nameByVoice({
            ...settings,
            // No line names itself here, so each one shows what its group says.
            gate: { ...settings.gate, score: 2, loneScore: 2, unsampledScore: 2 },
            store,
            lines,
            attended: [alice, bob],
            naming: "group" as const,
            onGroupNames: (names) => groups.push(...names.map((name) => name.confidence)),
        });
        return { long: long!, short: short!, group: groups[0]! };
    };
    const { long, short, group } = heard(0.5);
    expect([long.person, short.person]).toEqual(["Alice Example", "Alice Example"]);
    expect(long.score).toBeCloseTo(group, 3);
    expect(short.score! / group).toBeCloseTo(0.537, 2);
    // The voice stays as sure as it was, so a short line opens no question about it.
    expect(short.band).toBe(long.band!);
    expect(heard(6).group).toBe(group);
});

test("group naming: a line where a second voice is heard for a moment takes a guess from its main voice, and changes nothing else", () => {
    const store = storeOf({ "Alice Example": [[1, 0]], "Bob Example": [[0, 1]] });
    const at = (index: number) => ({ index, fromSec: index * 10, toSec: index * 10 + 8 });
    const single = [
        line([-0.6, -0.5], { ...at(0), group: "s1" }),
        line([1, 0.02], { ...at(1), group: "s1" }),
        line([0.98, 0.05], { ...at(2), group: "s1" }),
    ];
    // The grouping hears two voices here, so the reader embeds no vector of the line.
    const shared = (index: number, share: number, fields: Partial<VoiceLine> = {}) =>
        line([], { ...at(index), channels: [], mainVoice: { group: "s1", share, seconds: 5 }, ...fields });
    const input = { ...settings, store, attended: [alice, bob], naming: "group" as const };
    const before = nameByVoice({ ...input, lines: single });
    const labels = nameByVoice({
        ...input,
        lines: [
            ...single,
            shared(3, 0.9),
            shared(4, 0.6),
            shared(5, 0.9, { eligible: ["Bob Example"] }),
            shared(6, 0.9, { mainVoice: { group: "s9", share: 0.9, seconds: 5 } }),
        ],
    });

    // The lines of one voice, and so the group's name, are the same with and without the shared lines.
    expect(labels.slice(0, 3)).toEqual(before);
    const group = labels[0]!;
    expect(labels[3]).toMatchObject({
        person: "Alice Example",
        reason: "named",
        reviewOnly: true,
        voiceGroup: "s1",
        mainVoice: 0.9,
    });
    // Every other voice in the line lowers the certainty, and more than by its own share.
    expect(labels[3]!.score! / group.score!).toBeCloseTo(0.863, 2);
    expect(labels[4]!.score! / group.score!).toBeCloseTo(0.489, 2);
    // Nobody who cannot have spoken the line, and no name from a group that has none.
    expect(labels[5]!.person).toBeUndefined();
    expect(labels[6]!.person).toBeUndefined();

    // Only the sound chose this line's channel: its own names stay out, and the main voice still lends a guess to
    // somebody who can have spoken there.
    const chosen = (index: number, eligible: string[]) =>
        shared(index, 0.9, {
            eligible: [],
            mainVoice: { group: "s1", share: 0.9, seconds: 5, channel: "energy", eligible },
        });
    const byEnergy = nameByVoice({
        ...input,
        lines: [...single, chosen(3, ["Alice Example"]), chosen(4, ["Bob Example"])],
    });
    expect(byEnergy.slice(0, 3)).toEqual(before);
    expect(byEnergy[3]).toMatchObject({
        person: "Alice Example",
        reviewOnly: true,
        mainVoice: 0.9,
        channel: "energy",
    });
    expect(byEnergy[4]!.person).toBeUndefined();
    // The channel can be the wrong one, and the certainty says so.
    expect(byEnergy[3]!.score).toBeCloseTo(labels[3]!.score! * CHANNEL_CONFIDENCE.energy, 6);
    expect(labels[3]!.channel).toBeUndefined();
    // The recorder's words choose the channel better than the sound does, so the same line is more certain.
    const byWords = nameByVoice({
        ...input,
        lines: [
            ...single,
            shared(3, 0.9, {
                eligible: [],
                mainVoice: { group: "s1", share: 0.9, seconds: 5, channel: "words", eligible: ["Alice Example"] },
            }),
        ],
    });
    expect(byWords[3]).toMatchObject({ person: "Alice Example", reviewOnly: true, channel: "words" });
    expect(byWords[3]!.score).toBeCloseTo(labels[3]!.score! * CHANNEL_CONFIDENCE.words, 6);

    // A line a person decided gets no label, and a shared one is no answer for its main voice's group.
    const answered = new Map([[3, "Bob Example"]]);
    const decided = nameByVoice({ ...input, lines: [...single, shared(3, 0.9)], answered });
    expect(decided[3]!.person).toBeUndefined();
    expect(decided.slice(0, 3)).toEqual(before);
    // A line named by itself keeps its name.
    expect(nameByVoice({ ...input, naming: "line", lines: [...single, shared(3, 0.9)] })[3]!.person).toBeUndefined();
});

test("group naming: the source's own label names its lines from the answers on it, and joins the voice group's guess", () => {
    const stay = (person: string) => ({ person, seat: "mic" as const, fromSec: 0, toSec: 1000 });
    const at = (index: number) => ({ index, fromSec: index * 40, toSec: index * 40 + 30 });
    const alices = [0, 1, 2];
    const bobs = [6, 7, 8, 9];
    const lines = [
        ...alices.map((index) => line([1, 0.02 * index], { ...at(index), group: "s1", sourceLabel: "S1" })),
        // No voice group: only the label and its three answers name the line.
        line([0.5, 0.5], { ...at(3), sourceLabel: "S1" }),
        // The voice group and the label agree.
        line([0.97, 0.1], { ...at(4), group: "s1", sourceLabel: "S1" }),
        // Bob's voice group under Alice's label.
        line([0.03, 0.99], { ...at(5), group: "s2", sourceLabel: "S1" }),
        ...bobs.map((index) => line([0.02 * index, 1], { ...at(index), group: "s2", sourceLabel: "S2" })),
    ];
    const answered = new Map([
        ...alices.map((index): [number, string] => [index, "Alice Example"]),
        ...bobs.map((index): [number, string] => [index, "Bob Example"]),
    ]);
    const labels = nameByVoice({
        ...settings,
        store: storeOf({}),
        lines,
        attended: [stay("Alice Example"), stay("Bob Example")],
        naming: "group" as const,
        certain: answered,
        answered,
    });
    const shown = (index: number) => {
        const label = labels[index]!;
        return [label.person, label.band, label.voiceGroup, label.next?.person, label.reviewOnly, label.groupBasis];
    };

    expect(shown(3)).toEqual(["Alice Example", "sure", "source:mic:S1", undefined, true, "answered"]);
    expect(labels[3]!.score).toBeCloseTo(4 / 5);
    expect(shown(4)).toEqual(["Alice Example", "sure", "s1", undefined, true, "answered"]);
    // Each grouping adds to the other: more than the label's own 0.8, and more than the three answers in the group.
    expect(labels[4]!.score).toBeGreaterThanOrEqual(1 - (1 / 5) * (1 / 5));
    expect(shown(5)).toEqual(["Bob Example", "check", "s2", "Alice Example", true, "answered"]);
    // Without an answer no label names anybody.
    const silent = nameByVoice({
        ...settings,
        store: storeOf({}),
        lines,
        attended: [stay("Alice Example"), stay("Bob Example")],
        naming: "group" as const,
    });
    expect(silent[3]!.person).toBeUndefined();
});

test("group naming: room prints name a group, call prints only guess, and the attendee without prints is guessed by elimination", () => {
    // Alice has a print of the room microphone, Bob only one of the call, Carol none.
    const store = storeOf({ "Alice Example": [[1, 0]] });
    store.people["Bob Example"] = {
        samples: [{ ...basePrint, seat: "call", track: "source-call", embedding: [0, 1] }],
    };
    const stay = (person: string) => ({ person, seat: "mic" as const, fromSec: 0, toSec: 1000 });
    const lines = [
        line([1, 0.02], { index: 0, group: "s1", fromSec: 0, toSec: 40 }),
        line([0.99, 0.05], { index: 1, group: "s1", fromSec: 40, toSec: 80 }),
        line([0.02, 1], { index: 2, group: "s2", fromSec: 100, toSec: 170 }),
        line([-1, 0.03], { index: 3, group: "s3", fromSec: 200, toSec: 270 }),
    ];
    const input = {
        ...settings,
        store,
        lines,
        attended: [stay("Alice Example"), stay("Bob Example"), stay("Carol Example")],
        naming: "group" as const,
    };
    const labels = nameByVoice(input);

    expect(labels.map((label) => [label.person, label.reason, label.reviewOnly, label.band])).toEqual([
        // The room prints name these lines by themselves, so they keep their own labels (no band).
        ["Alice Example", "named", undefined, undefined],
        ["Alice Example", "named", undefined, undefined],
        ["Bob Example", "named", true, "check"],
        ["Carol Example", "exclusion", true, "check"],
    ]);
    // The number stays beside the band; a guess by elimination stays under the apply threshold, like the exclusion.
    expect(labels[0]!.score).toBeGreaterThan(0.8);
    expect(labels[3]!.score).toBeLessThan(DEFAULT_APPLY_ABOVE);
    // Without the exclusion setting, nobody is guessed by elimination: the line keeps its own label.
    const off = nameByVoice({ ...input, exclusion: undefined });
    expect([off[3]!.person, off[3]!.reason]).toEqual([undefined, "unsampled-present"]);
    expect(off.slice(0, 3)).toEqual(labels.slice(0, 3));
    // Turned off is the same as absent, for the lines and for the names of the groups.
    const outcomes: Array<[string, string]> = [];
    const disabled = nameByVoice({
        ...input,
        exclusion: { ...settings.exclusion, enabled: false },
        onGroupNames: (names) => outcomes.push(...names.map((name) => [name.group, name.outcome] as [string, string])),
    });
    expect(disabled).toEqual(off);
    expect(outcomes).toContainEqual(["s3", "unknown"]);
});

test("group naming reads the grouping's vector in the library's model only, and the second tier's prints as guesses", () => {
    const store = storeOf({ "Alice Example": [[1, 0]] });
    // The second tier adds Bob's print: it may support a guess for a group, never a name of a line by itself.
    const guess = { store: storeOf({ "Alice Example": [[1, 0]], "Bob Example": [[0, 1]] }) };
    const lines = [
        line([0.2, 0.6], { index: 0, group: "g1", fromSec: 0, toSec: 30 }),
        line([0.15, 0.6], { index: 1, group: "g1", fromSec: 30, toSec: 60 }),
    ];
    const input = { ...settings, store, attended: [alice, bob], lines, naming: "group" as const, guess };
    const voice = { vector: [0.02, 1], seconds: 60, seat: "mic" as const, track: "source-mic" as const };
    const alone = nameByVoice({ ...input, naming: "line" });
    expect(alone.map((label) => label.person)).toEqual([undefined, undefined]);

    const named = nameByVoice({ ...input, groups: new Map([["g1", { ...voice, model: "fixture-model" }]]) });
    expect(named.map((label) => [label.person, label.reviewOnly, label.voiceGroup])).toEqual([
        ["Bob Example", true, "g1"],
        ["Bob Example", true, "g1"],
    ]);
    // A vector of another model compares with no print, so the group adds nothing.
    const other = nameByVoice({ ...input, groups: new Map([["g1", { ...voice, model: "other-model" }]]) });
    expect(other).toEqual(alone);
});
