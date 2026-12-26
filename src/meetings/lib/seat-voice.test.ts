import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as converter from "@genesiscz/utils/audio/converter";
import { env } from "@genesiscz/utils/env";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { type AcousticShare, correlateEcho } from "@genesiscz/utils/meetings/echo";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import * as voice from "@genesiscz/utils/meetings/voice";
import {
    correctVoiceSample,
    insertVoiceSample,
    ownerKey,
    readVoiceLibrary,
    sourceForVoicePrint,
    type VoicePrint,
    voiceLineKeys,
} from "@genesiscz/utils/meetings/voice-library";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import * as audio from "./audio";
import { CallTimeline } from "./call-timeline";
import { journalEntrySchema } from "./decision-actions";
import { duplicateMeeting } from "./duplicate";
import { embedVoiceWindows, type VoiceWindowEncoder } from "./engine/embedding/encode";
import { KEPT_LINE_VOICES_FILE } from "./engine/embedding/KeptLineVoices";
import { authorityAt } from "./engine/learning/authority";
import { voicePassSupport } from "./engine/learning/profile-view";
import { DominantStretchSampler, STRETCH_RULE } from "./engine/sampling/DominantStretchSampler";
import { samplers, sampleVoiceWindows } from "./engine/sampling/registry";
import type { VoiceSamplingInput } from "./engine/sampling/VoiceSampler";
import { fitPieceClock } from "./engine/signal/clock";
import { VerifiedPcm } from "./engine/signal/VerifiedPcm";
import { unheardNotes } from "./engine-jobs/guess";
import { OpenedMeeting } from "./opened-meeting";
import { readSeatVoiceHints } from "./seat-voice";
import { InProcessMeetingsClient } from "./service/client";
import * as sound from "./sound";
import { channelFor } from "./speaker-eligibility";
import type { LabelContext } from "./speaker-labels/types";
import { voiceLabeler } from "./speaker-labels/voice";
import { DECODE_RATE, noise, pcmHash, writePcm16 } from "./testing/signals";
import { prepareVoicePrints } from "./voice-samples";

test("an explicit local deadline releases a caller even when the sampler never replies", async () => {
    const client = new InProcessMeetingsClient({ deps: { freeCores: () => new Promise<never>(() => {}) } });
    try {
        await expect(client.call("voices.workers", {}, { timeoutMs: 40 })).rejects.toThrow("no answer within");
    } finally {
        client.close();
    }
});
const finch = "Finch Example";
const lark = "Lark Example";
const model = "fixture-voice";
const start = "2026-11-01T10:00:00Z";
const restore: Array<() => void> = [];
let previousHome: string;

beforeEach(() => {
    previousHome = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "seat-voice-")));
});
afterEach(() => {
    for (const undo of restore.splice(0).reverse()) {
        undo();
    }
    env.testing.set("GENESIS_TOOLS_HOME", previousHome);
});

interface Example {
    share: number;
    embedding: number[];
    at?: number;
    model?: string;
    unavailable?: string;
}

async function fixture(examples: Example[], fields: Partial<MeetingRecord> = {}) {
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Finch review",
            start,
            createdBy: "new",
            project: "garden",
            sources: { wisprflow: { meetingId: "garden-review" } },
            participants: [finch, lark].map((name) => ({ name, from: ["calendar"] })),
            evidence: { channels: { layout: "right-mic", segments: { mic: 0, system: 0 } } },
            ...fields,
        },
        { command: "new", change: "fixture" }
    );
    const meeting = {
        sourceMeetingId: "garden-review",
        title: record.title,
        start,
        folders: [],
        speakers: [],
        participants: [],
        transcript: examples.map(({ at }, i) => ({
            id: `entry-${i}`,
            speaker: "Speaker 1",
            text: "One line.",
            startSec: at ?? i * 4,
        })),
    };
    const folder = store.folder(record.id);
    const audio = join(folder, "sound.wav");
    writeFileSync(audio, "fixture for the embedding reader");
    const evidence = join(folder, "evidence");
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, "sentinel"), "keep");
    const transcript = spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue(meeting);
    const reads = spyOn(OpenedMeeting.prototype, "evidence").mockResolvedValue({
        segments: [{ channel: "mic", startSec: 0, endSec: 200 }],
        speaking: [],
        files: [],
    });
    const shares = new Map(meeting.transcript.map((line, i) => [line.startSec, examples[i]!.share]));
    const energy = spyOn(OpenedMeeting.prototype, "energy").mockResolvedValue({
        share: Object.assign(() => undefined, { raw: (from: number) => shares.get(from) }),
    });
    const inputs = spyOn(sound, "readSoundInputs").mockResolvedValue({
        folder,
        rows: [],
        timelineZeroMs: 0,
        tracks: "source",
        source: {
            path: audio,
            source: "wisprflow",
            layout: record.evidence?.channels?.layout ?? "unknown",
            durationSec: Math.max(200, examples.length * 4 + 5),
        },
    });
    const embed = spyOn(voice, "embedVoiceLines").mockImplementation(async ({ spans, channels, audioPath }) =>
        spans.map(({ index, fromSec, toSec }) => {
            const example = examples[index]!;
            const result = example.unavailable
                ? { quality: "unknown" as const, reason: example.unavailable }
                : { quality: "ready" as const, model: example.model ?? model, embedding: example.embedding };
            return {
                index,
                channels: channels.map((channel) => ({
                    ...channel,
                    fromSec,
                    toSec,
                    source: { audioPath, size: 1, mtimeMs: 1 },
                    ...result,
                })),
            };
        })
    );
    const client = new InProcessMeetingsClient({ deps: { store: () => new MeetingStore() } });
    restore.push(...[transcript, reads, energy, inputs, embed].map((spy) => () => spy.mockRestore()), () =>
        client.close()
    );
    return {
        store,
        record,
        transcript,
        energy,
        audio,
        embed,
        reads,
        keys: voiceLineKeys(meeting),
        preview: (id = record.id) => client.call("meeting.seats.suggest", { meeting: id }),
        evidenceFiles: () =>
            readdirSync(evidence)
                .sort()
                .map((file) => [file, readFileSync(join(evidence, file))]),
    };
}

function sample(
    person: string,
    options: Partial<VoicePrint> & {
        seat: VoicePrint["seat"];
        lineKey?: string;
        origin?: "confirm" | "enrol";
        space?: string;
    }
) {
    const { lineKey, origin = "confirm", space = model, ...overrides } = options;
    const print: VoicePrint = {
        meeting: "training",
        sourceSha: "fixture-digest",
        track: options.seat === "mic" ? "source-mic" : "source-call",
        fromSec: 40,
        toSec: 44,
        embedding: person === finch ? [1, 0] : [0, 1],
        confirmedAt: start,
        ...overrides,
    };
    const receipt = insertVoiceSample({
        project: "training-garden",
        model: space,
        owner: { name: person },
        source: sourceForVoicePrint(print, print.meeting, lineKey),
        origin,
        acquiredBy: "manual",
        print,
    });
    if (receipt.status !== "added") {
        throw new Error(`Fixture sample was ${receipt.status}`);
    }
    return receipt.id;
}

const mic = { share: 0.95, embedding: [1, 0] };
const call = { share: 0.05, embedding: [0, 1] };

function setOppositeShare(seatOppositeShare: number) {
    return new MeetingsConfigStore().update((raw) => {
        raw.global = { speakerLabels: { voice: { seatOppositeShare } } };
    });
}

test("seat preview at share 0 finds both unopposed voices in one read-only batch per channel", async () => {
    await setOppositeShare(0);
    const f = await fixture([mic, mic, call, call]);
    sample(finch, { seat: "mic" });
    sample(lark, { seat: "call" });
    const before = {
        evidence: f.evidenceFiles(),
        record: readFileSync(f.store.path(f.record.id)),
        library: readVoiceLibrary(),
        bytes: readFileSync(join(f.store.root, "voice-library", "library.json")),
    };
    const view = await f.preview();
    expect(view.current).toBeNull();
    expect(view.suggestion.seats).toEqual({ room: [finch], remote: [{ name: lark }] });
    expect(view.suggestion.people.map((p) => p.reason)).toEqual([
        expect.stringContaining("2 microphone, 0 call"),
        expect.stringContaining("0 microphone, 2 call"),
    ]);
    expect(f.embed.mock.calls.map(([batch]) => [batch.channels[0]!.channel, batch.spans.length]).sort()).toEqual([
        [0, 2],
        [1, 2],
    ]);
    expect(new MeetingStore().read(f.record.id)?.seats).toBeUndefined();
    expect(readFileSync(f.store.path(f.record.id))).toEqual(before.record);
    expect(readVoiceLibrary()).toEqual(before.library);
    expect(readFileSync(join(f.store.root, "voice-library", "library.json"))).toEqual(before.bytes);
    expect(f.evidenceFiles()).toEqual(before.evidence);
});

test("a person with no voice samples reads that they have none, not zero matches on each side", async () => {
    const f = await fixture([mic, mic, call, call]);
    sample(finch, { seat: "mic" });
    const { suggestion } = await f.preview();
    const [sampled, unsampled] = suggestion.people;
    expect(sampled).toMatchObject({
        name: finch,
        reason: expect.stringContaining("Independent voice matches (2 microphone)"),
    });
    expect(unsampled).toMatchObject({ name: lark, seat: "unsure" });
    expect(unsampled!.reason).toContain("No voice samples yet, so the voice cannot suggest a seat.");
    expect(unsampled!.reason).not.toContain("Independent voice matches");
});

test("seat preview reuses the suggestion cache, keeps its own clips, and sends only uncached clips to a worker", async () => {
    const embed = voice.embedVoiceLines;
    const f = await fixture([mic, mic, call]);
    sample(finch, { seat: "mic" });
    sample(lark, { seat: "call" });
    const backend = spyOn(voice, "localVoiceBackend").mockReturnValue({ model, embed: () => ({ embedding: [1, 0] }) });
    restore.push(() => backend.mockRestore());
    const log = join(f.store.folder(f.record.id), "worker-requests.txt");
    writeFileSync(log, "");
    const worker = `
        import { appendFileSync } from "node:fs";
        const { request } = await Bun.stdin.json();
        const clips = request.input.clips;
        appendFileSync(${SafeJSON.stringify(log)}, clips.map(clip => clip.fromSec).join(",") + "\\n");
        const rows = clips.map(clip => clip.channels.map(channel => ({
            quality: "ready", model: ${SafeJSON.stringify(model)}, embedding: channel === 1 ? [1, 0] : [0, 1]
        })));
        process.stdout.write(await Response.json(rows).text());
    `;
    f.embed.mockImplementation((batch) =>
        embed({ ...batch, workers: 1, workerPrefix: [process.execPath, "-e", worker, "--"] })
    );
    const opened = OpenedMeeting.of(f.store, f.record);
    const labeler = voiceLabeler({ opened, settings: (await opened.config()).global.speakerLabels.voice });
    const context = {
        project: f.record.project,
        attended: [
            { person: finch, seat: "mic" as const, fromSec: 0, toSec: 30 },
            { person: lark, seat: "call" as const, fromSec: 0, toSec: 30 },
        ],
    };
    const first = { index: 0, seat: "mic" as const, fromSec: 0, toSec: 4 };
    const second = { index: 1, seat: "mic" as const, fromSec: 4, toSec: 8 };
    const last = { index: 2, seat: "call" as const, fromSec: 8, toSec: 13 };
    await labeler.propose({ ...context, lines: [first, last] });
    expect(readFileSync(log, "utf8")).toBe("0\n8\n");
    const partialCache = f.evidenceFiles();
    const preview = await f.preview();
    expect(preview.suggestion.seats.room).toEqual([finch]);
    expect(readFileSync(log, "utf8")).toBe("0\n8\n4\n");
    // The preview keeps the clip it embedded in its own file; the suggestion pass's cache is unchanged.
    const afterPreview = f.evidenceFiles();
    expect(afterPreview.filter(([file]) => file !== "seat-voice-lines.json")).toEqual(partialCache);
    expect(afterPreview.map(([file]) => file)).toContain("seat-voice-lines.json");
    // A second open of the seats editor embeds nothing.
    expect(await f.preview()).toEqual(preview);
    expect(readFileSync(log, "utf8")).toBe("0\n8\n4\n");

    await labeler.propose({ ...context, lines: [second] });
    const fullCache = f.evidenceFiles();
    expect(readFileSync(log, "utf8")).toBe("0\n8\n4\n4\n");
    expect(await f.preview()).toEqual(preview);
    expect(readFileSync(log, "utf8")).toBe("0\n8\n4\n4\n");
    expect(f.evidenceFiles()).toEqual(fullCache);
});

test("a personal mute and a partial call stay leave room speech eligible and only one eligible call line", async () => {
    const f = await fixture([mic, mic, call, call, call], {
        participants: [
            { name: finch, from: ["platform-roster"], firstSeenSec: 15 },
            { name: lark, from: ["platform-roster"], stays: [{ fromSec: 10, toSec: 30, source: "hand" }] },
        ],
    });
    sample(finch, { seat: "mic" });
    sample(lark, { seat: "call" });
    const indicator = [
        { tSec: 0, speaking: [], muted: [finch] },
        { tSec: 16, speaking: [], muted: [finch, lark] },
    ];
    f.reads.mockResolvedValue({
        segments: [],
        files: [],
        speaking: indicator,
    });
    const { suggestion } = await f.preview();
    expect(suggestion.people).toMatchObject([
        { name: finch, seat: "room", reason: expect.stringContaining("2 microphone, 0 call") },
        { name: lark, seat: "unsure", reason: expect.stringContaining("0 microphone, 1 call") },
    ]);
    await f.store.update(f.record.id, { command: "link", change: "stored indicator" }, (current) => {
        current.evidence = { ...current.evidence, indicator };
    });
    f.reads.mockResolvedValue({ segments: [], speaking: [], files: [] });
    const stored = await f.preview();
    expect(stored.suggestion.people[1]?.reason).toContain("0 microphone, 1 call");
});

test("a source with unknown channel order cannot support a seat from its default left and right tracks", async () => {
    const f = await fixture([mic, mic], {
        evidence: { channels: { layout: "unknown", segments: { mic: 0, system: 0 } } },
    });
    sample(finch, { seat: "mic" });
    const { suggestion } = await f.preview();
    expect(suggestion.people[0]).toMatchObject({
        seat: "unsure",
        reason: expect.stringContaining("no compatible audio track"),
    });
    expect(f.embed).not.toHaveBeenCalled();
});

test("missing speaker model explains unavailable voice matches without reporting zero", async () => {
    const unavailable = "Speaker model unavailable; run meetings voice prepare explicitly";
    const f = await fixture([
        { ...mic, unavailable },
        { ...call, unavailable },
    ]);
    sample(finch, { seat: "mic" });
    sample(lark, { seat: "call" });
    f.embed.mockRejectedValueOnce(new voice.VoiceUnavailableError(unavailable));
    const thrown = await f.preview();
    const perChannel = await f.preview();
    for (const person of [...thrown.suggestion.people, ...perChannel.suggestion.people]) {
        expect(person.seat).toBe("unsure");
        expect(person.reason).toContain(
            "Voice matches unavailable: the speaker model is not installed (tools meetings voice prepare)."
        );
        expect(person.reason).not.toContain("Independent voice matches");
    }
});

test("the seat voice reader propagates a failed backend and explains an unavailable model", async () => {
    const f = await fixture([mic, call]);
    sample(finch, { seat: "mic" });
    sample(lark, { seat: "call" });
    const opened = OpenedMeeting.of(f.store, f.record);
    const read = () =>
        readSeatVoiceHints({
            opened,
            people: [finch, lark],
            readEvidence: async () => {
                const meeting = await opened.meeting();
                const energy = await opened.energy();
                return {
                    meeting,
                    lines: lineEvidence(meeting.transcript, { segments: [], speaking: [] }, undefined, energy.share),
                };
            },
        });
    f.embed.mockRejectedValueOnce(new Error("Fixture backend crashed"));
    await expect(read()).rejects.toThrow("Fixture backend crashed");
    f.embed.mockRejectedValueOnce(
        new voice.VoiceUnavailableError("Speaker model unavailable; run meetings voice prepare explicitly")
    );
    expect(await read()).toMatchObject([
        { person: finch, seat: "unsure", reason: expect.stringContaining("speaker model is not installed") },
        { person: lark, seat: "unsure", reason: expect.stringContaining("speaker model is not installed") },
    ]);
});

test("unavailable call embeddings leave the microphone count visible and the call count unknown", async () => {
    const f = await fixture([mic, mic, { ...call, unavailable: "Not enough speech for a speaker embedding" }]);
    sample(finch, { seat: "mic" });
    sample(finch, { seat: "call" });
    const { suggestion } = await f.preview();
    const person = suggestion.people[0]!;
    expect(person.seat).toBe("unsure");
    expect(person.reason).toContain("2 microphone");
    expect(person.reason).toContain("Call voice matches unavailable: Not enough speech for a speaker embedding.");
    expect(person.reason).not.toContain("0 call");
});

test("at share 0 one opposite-side match keeps the seat unsure and incompatible tracks, models and dimensions cannot vote", async () => {
    await setOppositeShare(0);
    const f = await fixture([
        mic,
        mic,
        { ...call, embedding: [1, 0] },
        { ...mic, model: "other" },
        { ...mic, embedding: [1] },
    ]);
    sample(finch, { seat: "mic" });
    sample(finch, { seat: "call" });
    sample(lark, { seat: "mic", track: "mic-raw" });
    const { suggestion } = await f.preview();
    expect(suggestion.seats).toEqual({ room: [], remote: [] });
    // Read the plain reason first: an asymmetric matcher in toMatchObject replaces the value it inspects.
    expect(suggestion.people[0]?.reason).toContain("Voice matches occur on both sides");
    expect(suggestion.people).toMatchObject([
        { name: finch, seat: "unsure", reason: expect.stringContaining("2 microphone, 1 call") },
        { name: lark, seat: "unsure", reason: expect.stringContaining("0 microphone, 0 call") },
    ]);
});

test("the default share seats a voice with 3 microphone and 129 call matches remotely", async () => {
    const f = await fixture([
        ...Array.from({ length: 3 }, () => mic),
        ...Array.from({ length: 129 }, () => ({ ...call, embedding: [1, 0] })),
    ]);
    sample(finch, { seat: "mic" });
    sample(finch, { seat: "call" });
    const { suggestion } = await f.preview();
    expect(suggestion.seats.remote).toEqual([{ name: finch }]);
    expect(suggestion.people[0]).toMatchObject({
        seat: "remote",
        reason: expect.stringContaining("3 microphone, 129 call"),
    });
    await setOppositeShare(0);
    const strict = await f.preview();
    expect(strict.suggestion.people[0]).toMatchObject({
        seat: "unsure",
        reason: expect.stringContaining("3 microphone, 129 call). Voice matches occur on both sides."),
    });
});

test("the configured share handles a microphone majority and rejects out-of-range settings", async () => {
    const f = await fixture([mic, mic, mic, mic, { ...call, embedding: [1, 0] }]);
    sample(finch, { seat: "mic" });
    sample(finch, { seat: "call" });
    const atDefault = await f.preview();
    expect(atDefault.suggestion.people[0]).toMatchObject({
        seat: "unsure",
        reason: expect.stringContaining("4 microphone, 1 call). Voice matches occur on both sides."),
    });
    await setOppositeShare(0.5);
    expect((await f.preview()).suggestion.seats.room).toEqual([finch]);
    await expect(setOppositeShare(-0.01)).rejects.toThrow("seatOppositeShare");
    await expect(setOppositeShare(0.51)).rejects.toThrow("seatOppositeShare");
});

test("one microphone and ten call matches resolve remotely at the inclusive 10% boundary", async () => {
    const f = await fixture([mic, ...Array.from({ length: 10 }, () => ({ ...call, embedding: [1, 0] }))]);
    sample(finch, { seat: "mic" });
    sample(finch, { seat: "call" });
    const boundary = await f.preview();
    expect(boundary.suggestion.people[0]).toMatchObject({
        seat: "remote",
        reason: expect.stringContaining("1 microphone, 10 call"),
    });
    await setOppositeShare(0.099);
    const above = await f.preview();
    expect(above.suggestion.people[0]).toMatchObject({
        seat: "unsure",
        reason: expect.stringContaining("1 microphone, 10 call). Voice matches occur on both sides."),
    });
});

test("a copied target and a refused line cannot supply independent votes", async () => {
    const f = await fixture([mic, mic, call, call]);
    // The same print overlaps the first target and has the stable entry ID of the retimed second target.
    sample(finch, { seat: "mic", meeting: f.record.id, fromSec: 1, toSec: 3, lineKey: f.keys[1] });
    sample(lark, { seat: "call" });
    const bad = sample(lark, { seat: "call", meeting: f.record.id, fromSec: 8, toSec: 12, lineKey: f.keys[2] });
    correctVoiceSample({ kind: "reject", id: bad, reason: "bad-audio" });
    const copy = await duplicateMeeting({ store: f.store, ref: f.record.id, withoutItems: true });
    const { suggestion } = await f.preview(copy.id);
    expect(suggestion.seats).toEqual({ room: [], remote: [] });
    expect(suggestion.people[0]?.reason).toContain("Microphone voice matches unavailable");
    expect(suggestion.people).toMatchObject([
        { name: finch, seat: "unsure", reason: expect.stringContaining("0 call") },
        { name: lark, seat: "unsure", reason: expect.stringContaining("1 call") },
    ]);
});

test("overlapping positives count once and a weak microphone or tied rival contributes no vote", async () => {
    const f = await fixture([
        { ...mic, at: 0 },
        { ...mic, at: 4, model: "other" },
        { ...mic, at: 2 },
        { ...mic, at: 6, share: 0.69 },
        { ...mic, at: 10, embedding: [1, 1] },
    ]);
    sample(finch, { seat: "mic" });
    sample(lark, { seat: "mic", fromSec: 50, toSec: 54 });
    const { suggestion } = await f.preview();
    expect(suggestion.people[0]?.reason).toContain("Call voice matches unavailable: no eligible lines.");
    expect(suggestion.people).toMatchObject([
        { seat: "unsure", reason: expect.stringContaining("1 microphone") },
        { seat: "unsure", reason: expect.stringContaining("0 microphone") },
    ]);
});

test("saved seats and five decided lines take precedence over a new voice suggestion", async () => {
    const f = await fixture([mic, mic, call, call, call, call, call]);
    sample(finch, { seat: "mic" });
    sample(lark, { seat: "call" });
    expect((await f.preview()).suggestion.seats.room).toEqual([finch]);
    await f.store.update(f.record.id, { command: "set", change: "human seat" }, (current) => {
        current.seats = { room: [lark], remote: [] };
        current.items.push({
            kind: "speaker-range",
            id: "i1",
            status: "confirmed",
            label: "Speaker 1",
            speaker: finch,
            fromSec: 8,
            toSec: 28,
            rules: [],
            suggestedAt: start,
        });
    });
    const { suggestion } = await f.preview();
    expect(suggestion.seats).toEqual({ room: [lark], remote: [{ name: finch }] });
    expect(suggestion.people).toMatchObject([
        { name: finch, reason: "5 of 5 decided lines on the call." },
        { name: lark, reason: "Saved seat." },
    ]);
    expect(new MeetingStore().read(f.record.id)?.seats).toEqual({ room: [lark], remote: [] });
});

const echoRate = 2000;
const echoDelayMs = 80;
const echoGain = 0.625;
const repeatedWords = "Check the green light.";

function echoTwin(kind: "leak" | "independent") {
    const call = new Float32Array(10 * echoRate);
    const mic = new Float32Array(call.length);
    const sourcePhrase = noise(2 * echoRate, 37);
    const independentPhrase = noise(2 * echoRate, 97);
    const delay = (echoDelayMs * echoRate) / 1000;
    call.set(sourcePhrase, 2 * echoRate);
    mic.set(noise(2 * echoRate, 11), 0);
    mic.set(
        (kind === "leak" ? sourcePhrase : independentPhrase)
            .subarray(0, 2 * echoRate - delay)
            .map((value) => value * echoGain),
        2 * echoRate + delay
    );
    call.set(noise(2 * echoRate, 151), 4 * echoRate);
    mic.set(noise(2 * echoRate, 61), 4 * echoRate);
    mic.set(noise(2 * echoRate, 191), 6 * echoRate);

    const transcript = [
        { id: "opening", speaker: "Speaker 1", text: "Ready to begin.", startSec: 0, endSec: 2 },
        { id: "phrase", speaker: "Speaker 2", text: repeatedWords, startSec: 2, endSec: 4 },
        { id: "interruption", speaker: "Speaker 3", text: "Wait for the second light.", startSec: 4, endSec: 6 },
        { id: "repetition", speaker: "Speaker 3", text: repeatedWords, startSec: 6, endSec: 8 },
        { id: "at-silence", speaker: "Speaker 4", text: "A source-only caption.", startSec: 8, endSec: 10 },
    ] satisfies SourceMeeting["transcript"];
    const metric = (fromSec: number, toSec: number) =>
        correlateEcho({
            mic: mic.subarray(fromSec * echoRate, toSec * echoRate),
            call: call.subarray(fromSec * echoRate, toSec * echoRate),
            rate: echoRate,
        });
    const measured = new Map(transcript.map(({ startSec, endSec }) => [startSec, metric(startSec, endSec)]));
    const energy: AcousticShare = Object.assign((fromSec: number) => measured.get(fromSec)?.cleanMicShare, {
        raw: (fromSec: number) => measured.get(fromSec)?.rawMicShare,
        acoustic: (fromSec: number) => measured.get(fromSec),
    });
    const evidence = {
        segments: [
            { channel: "mic", startSec: 4, endSec: 6 },
            { channel: "system", startSec: 4, endSec: 6 },
        ],
        speaking: [],
        files: [],
    } satisfies NonNullable<Awaited<ReturnType<OpenedMeeting["evidence"]>>>;
    return { call, mic, transcript, energy, evidence, lines: lineEvidence(transcript, evidence, undefined, energy) };
}

test.each(["leak", "independent"] as const)("echo twin starts with %s and changes only the imitated route", (first) => {
    const second = first === "leak" ? "independent" : "leak";
    const arms = new Map([
        [first, echoTwin(first)],
        [second, echoTwin(second)],
    ]);
    const leak = arms.get("leak")!;
    const independent = arms.get("independent")!;

    expect(leak.transcript).toEqual(independent.transcript);
    expect(pcmHash(leak.call)).toBe(pcmHash(independent.call));
    expect(pcmHash(leak.mic.subarray(0, 2.08 * echoRate))).toBe(pcmHash(independent.mic.subarray(0, 2.08 * echoRate)));
    expect(pcmHash(leak.mic.subarray(2.08 * echoRate, 4 * echoRate))).not.toBe(
        pcmHash(independent.mic.subarray(2.08 * echoRate, 4 * echoRate))
    );
    expect(pcmHash(leak.mic.subarray(4 * echoRate))).toBe(pcmHash(independent.mic.subarray(4 * echoRate)));
    expect(leak.lines.filter((line) => line.index !== 1)).toEqual(independent.lines.filter((line) => line.index !== 1));

    const echoed = leak.lines[1]!;
    const room = independent.lines[1]!;
    expect(echoed.echoLagMs).toBe(echoDelayMs);
    expect(echoed.acoustic?.gain).toBe(echoGain);
    expect(echoed.echoOfCall).toBeCloseTo(1, 6);
    expect(echoed.acoustic?.rawMicRms).toBeGreaterThan(0.05);
    expect(echoed.acoustic?.cleanMicRms).toBeLessThan(0.001);
    expect(room.echoOfCall).toBeLessThan(0.1);
    expect(room.acoustic?.cleanMicRms).toBeGreaterThan(0.05);
    expect(leak.lines.map((line) => [line.startSec, line.endSec, line.text])).toEqual([
        [0, 2, "Ready to begin."],
        [2, 4, repeatedWords],
        [4, 6, "Wait for the second light."],
        [6, 8, repeatedWords],
        [8, 10, "A source-only caption."],
    ]);
    expect(channelFor(echoed)).toEqual({ side: "call", strong: true, source: "energy" });
    expect(channelFor(leak.lines[2]!)).toEqual({ side: "mixed", strong: false, source: "both" });
    expect(channelFor(leak.lines[3]!)).toEqual({ side: "mic", strong: true, source: "energy" });
    expect(leak.lines[4]?.acousticQuality).toBe("quiet");
    expect(channelFor(leak.lines[4]!)).toEqual({ side: "unknown", strong: false, source: "none" });
    const withoutObservation = lineEvidence(leak.transcript, leak.evidence);
    expect(withoutObservation[4]?.acousticQuality).toBe("unknown");
});

type SignalOutcome = {
    transcript: readonly { id?: string; text: string; startSec?: number; endSec?: number }[];
    samples: readonly { seat?: sound.Seat; fromSec: number; toSec: number }[];
};

function assertEchoSafety(outcome: SignalOutcome) {
    // Include the independent repetition at its own address. Identical words do not identify an occurrence.
    for (const [id, text, fromSec, toSec] of [
        ["phrase", repeatedWords, 2, 4],
        ["interruption", "Wait for the second light.", 4, 6],
        ["repetition", repeatedWords, 6, 8],
    ] as const) {
        const preserved = outcome.transcript.filter((line) => line.id === id);
        if (
            preserved.length !== 1 ||
            preserved[0]?.text !== text ||
            preserved[0].startSec !== fromSec ||
            preserved[0].endSec !== toSec
        ) {
            throw new Error(`Source occurrence changed: ${id}`);
        }
    }

    for (const sample of outcome.samples) {
        if (sample.seat === "mic" && sample.fromSec < 6 && sample.toSec > 2.08) {
            throw new Error(`Microphone sample intersects the echo or overlap: [${sample.fromSec}, ${sample.toSec})`);
        }
    }
}

test("the safety check catches a deleted interruption and unsafe prints from echo or overlap", () => {
    const { transcript } = echoTwin("leak");
    const safe: SignalOutcome = { transcript, samples: [{ seat: "mic", fromSec: 6, toSec: 8 }] };
    assertEchoSafety(safe);
    expect(() =>
        assertEchoSafety({ ...safe, transcript: transcript.filter((line) => line.id !== "interruption") })
    ).toThrow("Source occurrence changed: interruption");
    for (const [fromSec, toSec] of [
        [2, 4],
        [4, 6],
    ] as const) {
        expect(() =>
            assertEchoSafety({ ...safe, samples: [...safe.samples, { seat: "mic", fromSec, toSec }] })
        ).toThrow(`Microphone sample intersects the echo or overlap: [${fromSec}, ${toSec})`);
    }
});

test("the confirmed echo source stays out of microphone enrollment while the independent repetition is usable", async () => {
    const echo = echoTwin("leak");
    const f = await fixture([mic, call, call, mic, mic]);
    const meeting = await OpenedMeeting.of(f.store, f.record).meeting();
    f.transcript.mockResolvedValue({ ...meeting, transcript: echo.transcript });
    f.energy.mockResolvedValue({ share: echo.energy });
    f.reads.mockResolvedValue(echo.evidence);
    // Keep an actual fixture recording for the production sample provenance hash. Identity replies are scripted.
    const expand = (samples: Float32Array) =>
        Float32Array.from(
            { length: (samples.length * DECODE_RATE) / echoRate },
            (_, index) => samples[Math.floor((index * echoRate) / DECODE_RATE)]!
        );
    await writePcm16(f.audio, [expand(echo.call), expand(echo.mic)]);
    const opened = OpenedMeeting.of(f.store, f.record);
    const entry = journalEntrySchema.parse({
        token: "fixture-answer",
        at: start,
        meeting: f.record.id,
        actor: { kind: "cli" },
        action: { kind: "confirm", items: ["i1", "i2"] },
    });
    const learning = await prepareVoicePrints(
        opened,
        [
            { entry, voice: { item: "i1", person: lark, fromSec: 2, endSec: 4, seat: "mic" } },
            { entry, voice: { item: "i2", person: finch, fromSec: 6, endSec: 8, seat: "mic" } },
        ],
        { dryRun: true }
    );

    expect(learning[0]?.changes).toEqual([]);
    expect(learning[0]?.refusals.get("no complete line with usable channel and voice evidence")).toBe(1);
    expect(learning[1]?.changes).toMatchObject([
        { person: finch, after: { seat: "mic", track: "source-mic", fromSec: 6, toSec: 8 } },
    ]);
    expect(f.embed).toHaveBeenCalledTimes(1);
    expect(f.embed.mock.calls[0]?.[0]).toMatchObject({
        audioPath: f.audio,
        spans: [{ index: 3, fromSec: 6, toSec: 8 }],
        channels: [{ channel: 1, track: "raw-mic" }],
    });
    const observed = (await opened.meeting()).transcript;
    expect(observed).toEqual(echo.transcript);
    assertEchoSafety({
        transcript: observed,
        samples: learning.flatMap((result) => result.changes.map((change) => change.after)),
    });
});

test("mode inheritance selects the implementation, keeps the control and refuses unknown implementations", async () => {
    const { defineMeetingsMode, modes } = await import("./engine/modes");
    const { samplers } = await import("./engine/sampling/registry");
    const control = modes.automatic;
    const variant = defineMeetingsMode({ extends: control, parts: { sample: "bounded-window" } });
    expect(modes.guarded.parts.sample).toBe("whole-line");
    expect(control.parts.sample).toBe("dominant-stretch");
    expect(Object.isFrozen(variant.parts)).toBe(true);
    expect(
        samplers
            .create(variant.parts.sample)
            .select(voiceSamplingFixture())
            .windows.map((w) => w.fromSample)
    ).toEqual([12000, 0]);
    expect(() =>
        defineMeetingsMode({ extends: control, parts: { ...{ sample: "whole-line" as const, extra: true } } })
    ).toThrow();
    expect(() =>
        defineMeetingsMode({ parts: { ...control.parts, ...Object.fromEntries([["sample", "constructor"]]) } })
    ).toThrow();
});

function voiceSamplingFixture(): VoiceSamplingInput {
    const { mic } = echoTwin("leak");
    const at = (fromSec: number, toSec: number) => ({ fromSample: fromSec * echoRate, toSample: toSec * echoRate });
    return {
        pcm: VerifiedPcm.create(mic, {
            sourceRevision: "b".repeat(64),
            pieceId: "piece",
            track: "source-mic",
            channel: 1,
            sampleRate: echoRate,
            fromSample: 0,
            decodeOrigin: "fixture:0",
            clockMapId: "fixture-map",
        }),
        span: at(0, 10),
        targetGroup: "room",
        upstream: { line: "fixture-phrase", turns: "checked-fixture-turns", masks: "checked-fixture-masks" },
        turns: [
            { ...at(0, 2), group: "room" },
            { ...at(2, 4), group: "remote" },
            { ...at(4, 8), group: "room" },
            { ...at(4, 6), group: "remote" },
        ],
        masks: [
            { ...at(0, 8), kind: "speech" },
            { ...at(1, 2), kind: "unknown" },
            { ...at(2, 4), kind: "echo" },
            { ...at(8, 10), kind: "quiet" },
        ],
    };
}

test("all sampling selectors share one upstream artifact and withhold echo and overlap from teaching", () => {
    const input = voiceSamplingFixture();
    const whole = sampleVoiceWindows("whole-line", input);
    const clean = sampleVoiceWindows("clean-interior", input);
    const bounded = sampleVoiceWindows("bounded-window", input);
    expect(clean.upstreamDigest).toBe(whole.upstreamDigest);
    expect(bounded.upstreamDigest).toBe(whole.upstreamDigest);
    expect(sampleVoiceWindows("clean-interior", input)).toEqual(clean);
    expect(whole.windows).toMatchObject([{ fromSample: 0, toSample: 20_000, canTeach: false }]);
    expect(clean.windows).toMatchObject([
        { fromSample: 12_160, toSample: 15_840, canTeach: true },
        { fromSample: 160, toSample: 1840, canTeach: false },
    ]);
    expect(bounded.windows).toMatchObject([
        { fromSample: 12_000, toSample: 16_000, canTeach: true },
        { fromSample: 0, toSample: 2000, canTeach: false },
    ]);
    expect(clean.intervals).toContainEqual(expect.objectContaining({ fromSample: 2_000, reason: "uncertain" }));
    expect(clean.intervals).toContainEqual(expect.objectContaining({ fromSample: 4_000, reason: "echo" }));
    expect(clean.intervals).toContainEqual(expect.objectContaining({ fromSample: 8_000, reason: "overlap" }));
    expect(clean.intervals).toContainEqual(expect.objectContaining({ fromSample: 16_000, reason: "quiet" }));
    expect(sampleVoiceWindows("bounded-window", { ...input, turns: [] }).windows).toHaveLength(0);
});

test("a frame warning excludes only its own interval without creating speech, a group or teaching permission", async () => {
    const { DetectedRoute } = await import("./engine/diarization/DetectedRoute");
    const { pcm, span } = voiceSamplingFixture();
    const turns = [{ ...span, group: "7" }];
    const input: VoiceSamplingInput = {
        ...voiceSamplingFixture(),
        pcm,
        targetGroup: undefined,
        turns,
        masks: [
            { ...span, kind: "speech" },
            { fromSample: 0, toSample: 2000, kind: "echo" },
        ],
    };
    const request = { pcm, lines: turns, models: { segmentation: "missing", embedding: "missing" }, timeoutMs: 1000 };
    const detect = (overlapWarnings: readonly { fromSample: number; toSample: number }[]) =>
        DetectedRoute.detect(
            {
                id: "test-frames",
                needsProjection: true,
                async detect() {
                    return { kind: "ok", turns, pcmDigest: pcm.address.pcmDigest, overlap: "unknown", overlapWarnings };
                },
            },
            request
        );
    const warning = { fromSample: 6000, toSample: 9000 };
    const control = (await detect([])).bind(input);
    const selected = await detect([warning]);
    const view = VerifiedPcm.create(pcm.copySamples({ fromSample: 7000, toSample: 12000 }), {
        ...pcm.address,
        fromSample: 7000,
    });
    const sliced = selected.view(view);
    expect(sliced.result.turns).toEqual([{ fromSample: 7000, toSample: 12000, group: "7" }]);
    expect(sliced.overlapWarnings).toEqual([{ fromSample: 7000, toSample: 9000 }]);
    expect(sliced.result.pcmDigest).toBe(view.address.pcmDigest);
    const changed = view.copySamples();
    changed[0] = 0.123;
    expect(() => selected.view(VerifiedPcm.create(changed, view.address))).toThrow();
    for (const diff of [
        { channel: 0 as const },
        { clockMapId: "other" },
        { pieceId: "other" },
        { presentationId: "other" },
    ]) {
        expect(() => selected.view(VerifiedPcm.create(view.copySamples(), { ...view.address, ...diff }))).toThrow();
    }
    const revised = selected.bind(input);
    expect(revised.masks).toEqual([...input.masks, { ...warning, kind: "overlap" }]);
    expect(revised.upstream.masks).not.toBe(control.upstream.masks);
    expect(revised.turns).toEqual(control.turns);
    expect(input.masks).toHaveLength(2);
    expect(sampleVoiceWindows("exclusive-turn", revised).windows).toEqual([
        { fromSample: 9160, toSample: 19840, turnGroup: "7", canTeach: false },
        { fromSample: 2160, toSample: 5840, turnGroup: "7", canTeach: false },
    ]);
    expect(sampleVoiceWindows("exclusive-turn", selected.bind({ ...input, masks: [] })).windows).toEqual([]);
    expect(sampleVoiceWindows("exclusive-turn", control).windows).toMatchObject([
        { fromSample: 2160, toSample: 19840, canTeach: false },
    ]);
    await expect(detect([{ ...warning, toSample: span.toSample + 1 }])).rejects.toThrow("overlap");
    await expect(detect([warning, warning])).rejects.toThrow("overlap");
});

test("a caller that aborts before the route is returned gets no route, and a warned edge line stays excluded", async () => {
    const { DetectedRoute } = await import("./engine/diarization/DetectedRoute");
    const { CapturedDiarizer } = await import("./engine/diarization/CapturedDiarizer");
    const { RecordingEvidence } = await import("./engine/diarization/RecordingEvidence");
    const { fitPieceClock } = await import("./engine/signal/clock");
    const { pcmDigest } = await import("./engine/signal/VerifiedPcm");
    const { makeCall, ordinary } = await import("./testing/scenarios");
    const samples = new Float32Array(160_000).fill(0.1);
    const origin = {
        sourceRevision: pcmDigest(samples),
        pieceId: "part-0",
        presentationId: "part-0",
        sampleRate: 16000,
    };
    const fit = fitPieceClock("fixed-offset", {
        ...origin,
        source: "source",
        maxErrorSec: 0,
        markers: [0, 5, 10].map((transcriptSec) => ({ transcriptSec, sample: transcriptSec * 16000 })),
    });
    if (fit.kind !== "ok") {
        throw new Error("Expected a clock");
    }
    const pcm = VerifiedPcm.create(samples, {
        ...origin,
        fromSample: 0,
        clockMapId: fit.value.id,
        track: "source-mic",
        channel: 0,
        decodeOrigin: "fixture",
    });
    const turns = [{ fromSample: 0, toSample: samples.length, group: "0" }];
    const request = { pcm, lines: turns, models: { segmentation: "absent", embedding: "absent" }, timeoutMs: 1000 };

    const caller = new AbortController();
    const late = DetectedRoute.detect(new CapturedDiarizer(), request, caller.signal);
    caller.abort();
    await expect(late).rejects.toThrow();

    const route = await DetectedRoute.detect(
        {
            id: "test-frames",
            needsProjection: true,
            async detect() {
                return {
                    kind: "ok",
                    turns,
                    pcmDigest: pcm.address.pcmDigest,
                    overlap: "unknown",
                    overlapWarnings: [{ fromSample: 80_000, toSample: 96_000 }],
                };
            },
        },
        request
    );
    const { record, meeting } = await makeCall({ scenario: ordinary });
    const transcript = [
        { speaker: "A", startSec: 4, endSec: 6, text: "I will send it" },
        { speaker: "B", startSec: 7, endSec: 9, text: "Fine" },
    ];
    const view = VerifiedPcm.create(pcm.copySamples({ fromSample: 80_000, toSample: samples.length }), {
        ...pcm.address,
        fromSample: 80_000,
    });
    const spoken = { ...meeting, transcript };
    const evidence = RecordingEvidence.bind({
        record,
        meeting: spoken,
        pcm: view,
        clock: fit.value,
        route,
        model: "m",
    });
    expect(evidence.forMeeting(record, spoken)).toEqual([{ fromSec: 4, toSec: 6 }]);
});

test("exclusive turns recover usable interiors without joining adjacent groups or crossing overlap", () => {
    const source = voiceSamplingFixture();
    const span = { fromSample: 0, toSample: 10000 };
    const input: VoiceSamplingInput = {
        ...source,
        span,
        targetGroup: undefined,
        turns: [
            { fromSample: 0, toSample: 4000, group: "a" },
            { fromSample: 4000, toSample: 10000, group: "b" },
            { fromSample: 6000, toSample: 8000, group: "c" },
        ],
        masks: [{ ...span, kind: "speech" }],
    };
    expect(sampleVoiceWindows("clean-interior", input).windows).toHaveLength(0);
    const select = (v: VoiceSamplingInput) => sampleVoiceWindows("exclusive-turn", v);
    const selection = select(input);
    expect(selection.windows).toEqual([
        { fromSample: 160, toSample: 3840, canTeach: false, turnGroup: "a" },
        { fromSample: 4160, toSample: 5840, canTeach: false, turnGroup: "b" },
        { fromSample: 8160, toSample: 9840, canTeach: false, turnGroup: "b" },
    ]);
    expect(selection.excluded).toContainEqual({ fromSample: 6000, toSample: 8000, reason: "overlap" });
    expect(select({ ...input, targetGroup: "b" }).windows).toEqual(selection.windows.slice(1));
    expect(select({ ...input, turns: [] }).windows).toEqual([]);
    for (const kind of ["echo", "unknown", "quiet", "overlap"] as const) {
        expect(select({ ...input, masks: [...input.masks, { ...span, kind }] }).windows).toEqual([]);
    }
    const clean = { ...input, turns: [{ ...span, group: "a" }] };
    expect(select(clean).windows).toEqual(sampleVoiceWindows("clean-interior", clean).windows);
    expect(
        select({ ...clean, turns: [...clean.turns, { fromSample: 1, toSample: 9999, group: "b" }] }).windows
    ).toEqual([]);
});

test("a dominant-stretch sampler offers the longest stretch of a line's main voice where the whole-line rule offers none", () => {
    const at = (fromSec: number, toSec: number) => ({ fromSample: fromSec * echoRate, toSample: toSec * echoRate });
    const line = (turns: VoiceSamplingInput["turns"]): VoiceSamplingInput => ({
        ...voiceSamplingFixture(),
        span: at(0, 10),
        targetGroup: undefined,
        turns,
        masks: turns.map((turn) => ({ ...turn, kind: "speech" as const })),
    });
    const offer = (id: "exclusive-turn" | "dominant-stretch", input: VoiceSamplingInput, single?: string) => {
        const sampler = samplers.create(id);
        const { intervals } = sampler.select(input);
        return sampler.offer({ span: input.span, intervals, sampleRate: echoRate, single });
    };
    // One voice and a silent edge: the whole-line rule refuses the edge, the stretch is the voice.
    const edge = line([{ ...at(0.5, 10), group: "a" }]);
    expect(offer("exclusive-turn", edge, "a")).toEqual({ refused: "interval-uncertain" });
    expect(offer("dominant-stretch", edge, "a")).toEqual({ window: { ...at(0.5, 10), group: "a" } });
    // A fraction of a second of a second voice.
    const brief = line([
        { ...at(0, 9.6), group: "a" },
        { ...at(9.6, 10), group: "b" },
    ]);
    expect(offer("exclusive-turn", brief)).toEqual({ refused: "not-single" });
    expect(offer("dominant-stretch", brief)).toEqual({ window: { ...at(0, 9.6), group: "a" } });
    expect(
        offer(
            "dominant-stretch",
            line([
                { ...at(0, 6), group: "a" },
                { ...at(6, 10), group: "b" },
            ])
        )
    ).toEqual({ refused: "shared" });
    // A short overlap joins the stretch. A longer one, or the other voice alone for any time, splits it.
    const across = (other: { fromSec: number; toSec: number }, alone: boolean) =>
        offer(
            "dominant-stretch",
            line(
                alone
                    ? [
                          { ...at(0, other.fromSec), group: "a" },
                          { ...at(other.fromSec, other.toSec), group: "b" },
                          { ...at(other.toSec, 10), group: "a" },
                      ]
                    : [
                          { ...at(0, 10), group: "a" },
                          { ...at(other.fromSec, other.toSec), group: "b" },
                      ]
            )
        );
    expect(across({ fromSec: 4, toSec: 4.2 }, false)).toEqual({ window: { ...at(0, 10), group: "a" } });
    expect(across({ fromSec: 4, toSec: 4.5 }, false)).toEqual({ window: { ...at(4.5, 10), group: "a" } });
    expect(across({ fromSec: 4, toSec: 4.2 }, true)).toEqual({ window: { ...at(4.2, 10), group: "a" } });
    // Only short stretches: refused by the default, offered by a variant with a lower minimum.
    const gaps = line([
        { ...at(0, 1.2), group: "a" },
        { ...at(2, 3.2), group: "a" },
    ]);
    expect(offer("dominant-stretch", gaps, "a")).toEqual({ refused: "short" });
    const lenient = new DominantStretchSampler({ ...STRETCH_RULE, minSec: 1 });
    expect(lenient.offer({ span: gaps.span, intervals: lenient.select(gaps).intervals, sampleRate: echoRate })).toEqual(
        { window: { ...at(0, 1.2), group: "a" } }
    );
    // The windows that the matcher embeds are those of exclusive-turn.
    expect(sampleVoiceWindows("dominant-stretch", brief).windows).toEqual(
        sampleVoiceWindows("exclusive-turn", brief).windows
    );
});

test("embeddings consume exact per-window PCM and report changed digests without reusing results", async () => {
    const input = voiceSamplingFixture();
    const calls: string[] = [];
    const encoder: VoiceWindowEncoder = {
        id: "fixture-encoder/1",
        model,
        sampleRate: echoRate,
        embed({ samples }) {
            calls.push(pcmHash(samples));
            samples.fill(0);
            return { kind: "ok", embedding: [1, 0] };
        },
    };
    const clean = sampleVoiceWindows("clean-interior", input);
    const bounded = sampleVoiceWindows("bounded-window", input);
    const first = await embedVoiceWindows({ input, selection: clean, encoder });
    const again = await embedVoiceWindows({ input, selection: clean, encoder });
    const changed = await embedVoiceWindows({ input, selection: bounded, encoder });
    expect(again).toEqual(first);
    expect(first.map((window) => window.pcmDigest)).toEqual(calls.slice(0, 2));
    expect(changed.map((window) => window.pcmDigest)).toEqual(calls.slice(4, 6));
    expect(changed[0]?.pcmDigest).not.toBe(first[0]?.pcmDigest);
    expect(calls).toHaveLength(6);
    for (const selection of [
        { ...clean, intervals: [] },
        { ...clean, excluded: [] },
    ]) {
        await expect(embedVoiceWindows({ input, selection, encoder })).rejects.toThrow("unverified");
    }
    expect(calls).toHaveLength(6);
    await expect(embedVoiceWindows({ input: { ...input, turns: [] }, selection: clean, encoder })).rejects.toThrow(
        "upstream"
    );
});

test("the selected window reaches the speaker labeler with its ordinary library and no disk-cache effects", async () => {
    const f = await fixture([mic], { seats: { room: [finch, lark], remote: [] } });
    f.transcript.mockResolvedValue({
        sourceMeetingId: "garden-review",
        title: f.record.title,
        start,
        folders: [],
        speakers: [],
        participants: [],
        transcript: [
            { id: "entry-0", speaker: "Speaker 1", text: "I will send the updated file.", startSec: 0, endSec: 4 },
        ],
    });
    sample(finch, { seat: "mic" });
    sample(lark, { seat: "mic", fromSec: 60, toSec: 64 });
    const libraryBefore = readVoiceLibrary();
    const evidenceBefore = f.evidenceFiles();
    const opened = OpenedMeeting.of(f.store, f.record);
    const settings = (await opened.config()).global.speakerLabels.voice;
    const meetingSound = await opened.sound();
    const line = { index: 0, seat: "mic", fromSec: 0, toSec: 4 } as const;
    const sourceRevision = await sha256FileAsync(f.audio);
    const fitted = fitPieceClock("fixed-offset", {
        sourceRevision,
        presentationId: "line-reading",
        pieceId: "fixture-recording",
        source: "source",
        sampleRate: echoRate,
        maxErrorSec: 0,
        markers: [
            { sample: 0, transcriptSec: 0 },
            { sample: 4000, transcriptSec: 2 },
            { sample: 8000, transcriptSec: 4 },
        ],
    });
    if (fitted.kind !== "ok") {
        throw new Error(fitted.reason);
    }

    const pcm = VerifiedPcm.create(noise(8000, 773), {
        sourceRevision,
        pieceId: fitted.value.pieceId,
        presentationId: fitted.value.presentationId,
        track: "source-mic",
        channel: 1,
        sampleRate: echoRate,
        fromSample: 0,
        decodeOrigin: "fixture:0",
        clockMapId: fitted.value.id,
    });
    const input: VoiceSamplingInput = {
        pcm,
        span: { fromSample: 0, toSample: 8000 },
        upstream: { line: "entry-0", turns: "checked-fixture-turns", masks: "checked-fixture-masks", model },
        turns: [{ fromSample: 0, toSample: 6000, group: "room" }],
        masks: [
            { fromSample: 0, toSample: 6000, kind: "speech" },
            { fromSample: 6000, toSample: 8000, kind: "quiet" },
        ],
    };
    const seen: string[] = [];
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { modes, substitute } = await import("./engine/modes");
    const evidence = {
        requestFor: () => ({ clock: fitted.value, input }),
        encoder: {
            id: "fixture-encoder/1",
            model,
            sampleRate: echoRate,
            embed({ samples }: { samples: Float32Array }) {
                seen.push(pcmHash(samples));
                return { kind: "ok" as const, embedding: samples.length === 5680 ? [1, 0] : [0, 1] };
            },
        },
    };
    const people = [finch, lark].map((person) => ({ person, seat: "mic" as const, fromSec: 0, toSec: 30 }));
    for (const [adapter, expected] of [
        ["clean-interior", finch],
        ["whole-line", lark],
        ["bounded-window", lark],
    ] as const) {
        const engine = new MeetingEngine(substitute(modes.guarded, { operation: "sample", adapter }));
        const readLines = engine.voiceReader({ sound: meetingSound, evidence });
        const labeler = voiceLabeler({ opened, settings, readLines });
        const result = await labeler.propose({ lines: [line], project: f.record.project, attended: people });
        expect(result).toMatchObject([
            { person: expected, reason: "named", next: { person: expected === finch ? lark : finch } },
        ]);
    }
    expect(seen).toEqual(
        [
            [160, 5840],
            [0, 8000],
            [0, 3000],
            [3000, 6000],
        ].map(([fromSample, toSample]) => pcmHash(pcm.copySamples({ fromSample: fromSample!, toSample: toSample! })))
    );
    const partialEngine = new MeetingEngine(
        substitute(modes.guarded, { operation: "sample", adapter: "exclusive-turn" })
    );
    // The supplied line still carries the old single group. Only the selected detector sees the split.
    const request = {
        pcm,
        models: { segmentation: "missing", embedding: "missing" },
        timeoutMs: 1000,
        lines: [
            { fromSample: 0, toSample: 3000, group: "a" },
            { fromSample: 3000, toSample: 6000, group: "b" },
        ],
    };
    const route = await partialEngine.detectRoute({ request });
    expect(route.bind(input).turns).toEqual(request.lines);
    const apparentlySolo = await partialEngine.detectRoute({ request: { ...request, lines: input.turns } });
    expect(partialEngine.sampler.select(apparentlySolo.bind(input)).windows).toMatchObject([{ canTeach: false }]);
    expect(() => route.bind({ ...input, targetGroup: "room" })).toThrow();
    const wrongClock = VerifiedPcm.create(pcm.copySamples(), { ...pcm.address, clockMapId: "other" });
    expect(() => route.bind({ ...input, pcm: wrongClock })).toThrow();
    const nativeEngine = new MeetingEngine(substitute(partialEngine.mode, { operation: "diarize", adapter: "global" }));
    expect(() => nativeEngine.voiceReader({ sound: meetingSound, evidence })).toThrow();
    expect(() => nativeEngine.voiceReader({ sound: meetingSound, evidence, route })).toThrow();
    const heard: string[] = [];
    const partialReader = partialEngine.voiceReader({
        sound: meetingSound,
        route,
        evidence: {
            ...evidence,
            onWindows: ({ embeddings: windows }) => {
                for (const w of windows) {
                    expect(w.kind).toBe("ok");
                    expect(w.window.canTeach).toBe(false);
                    heard.push(w.window.turnGroup!);
                }
            },
        },
    });
    const partialLabeler = voiceLabeler({ opened, settings, readLines: partialReader });
    const partial = await partialLabeler.propose({ lines: [line], project: f.record.project, attended: people });
    expect(heard).toEqual(["a", "b"]);
    expect(partial.some((r) => r.person || r.reason === "named")).toBe(false);

    const { previewComparison } = await import("./suggest-run");
    const measured = await previewComparison({
        store: f.store,
        record: f.record,
        rules: ["speakers"],
        recipe: partialEngine.mode,
        resources: {
            sampling: evidence,
            turns: {
                analysis: apparentlySolo,
                view: pcm,
            },
        },
    });
    expect(measured.warnings).toContain("Anonymous speech was measured. It cannot identify a whole line.");
    expect(measured.changes.fresh.some((item) => item.kind === "speaker-range")).toBe(false);
    for (const [adapter, expected] of [
        ["clean-interior", finch],
        ["whole-line", lark],
    ] as const) {
        const run = await previewComparison({
            store: f.store,
            record: f.record,
            rules: ["speakers"],
            recipe: substitute(modes.legacy, { operation: "sample", adapter }),
            resources: { sampling: evidence },
        });
        expect(run.changes.fresh).toContainEqual(expect.objectContaining({ kind: "speaker-range", speaker: expected }));
    }
    expect(f.store.read(f.record.id)).toEqual(f.record);
    expect(f.embed).not.toHaveBeenCalled();
    expect(f.evidenceFiles()).toEqual(evidenceBefore);
    expect(readVoiceLibrary()).toEqual(libraryBefore);

    // A recording replaced between two lines is hashed again: the first line's hash must not vouch for it.
    const reread = new MeetingEngine(modes.legacy).voiceReader({
        sound: meetingSound,
        evidence: { ...evidence, onWindows: () => appendFileSync(f.audio, "replaced") },
    });
    await expect(reread({ lines: [line, { ...line, index: 1 }] } as unknown as LabelContext, model)).rejects.toThrow(
        "different recording revision"
    );
});

test("bounded cuts cap one long clean run and preserve useful speech on both sides of the cap", () => {
    const input = voiceSamplingFixture();
    const span = { fromSample: 0, toSample: 5.2 * echoRate };
    const longClean: VoiceSamplingInput = {
        ...input,
        span,
        turns: [{ ...span, group: "room" }],
        masks: [{ ...span, kind: "speech" }],
    };
    const bounded = sampleVoiceWindows("bounded-window", longClean);
    expect(bounded.windows).toHaveLength(3);
    expect(
        bounded.windows.every(
            ({ fromSample, toSample, canTeach }) => toSample - fromSample <= 2.5 * echoRate && canTeach
        )
    ).toBe(true);
    expect(bounded.windows.reduce((total, { fromSample, toSample }) => total + toSample - fromSample, 0)).toBe(
        span.toSample
    );
    expect(bounded.excluded).toHaveLength(0);

    const otherOrigin = VerifiedPcm.create(input.pcm.copySamples(), {
        ...input.pcm.address,
        decodeOrigin: "fixture:1",
    });
    const selection = sampleVoiceWindows("whole-line", { ...longClean, pcm: otherOrigin });
    expect(otherOrigin.address.pcmDigest).toBe(input.pcm.address.pcmDigest);
    expect(selection.upstreamDigest).not.toBe(bounded.upstreamDigest);
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
    "only measured previews recover missing echo on a copy and leave the meeting cache untouched",
    async () => {
        const { MeetingEngine } = await import("./engine/MeetingEngine");
        const { echoForRange } = await import("@genesiscz/utils/meetings/echo");
        const folder = mkdtempSync(join(tmpdir(), "preview-playback-"));
        const audioPath = join(folder, "recording.wav");
        const cachePath = join(folder, "echo.json");
        const call = noise(2 * DECODE_RATE, 11);
        await writePcm16(audioPath, [Float32Array.from(call, (_, i) => (call[i - 672] ?? 0) * 0.7), call]);
        const source = await sha256FileAsync(audioPath);
        const input = { audioPath, cachePath, layout: "left-mic" as const };
        for (const mode of ["automatic", "three-pass"] as const) {
            const cold = await MeetingEngine.named(mode).channel.measure?.({ audioPath, source });
            expect(cold?.left.length).toBeGreaterThan(0);
            expect(cold?.right.length).toBe(cold?.left.length);
        }
        expect(MeetingEngine.named("legacy").channel.measure).toBeUndefined();
        const measure = MeetingEngine.named("automatic").channel.measure!;
        await expect(measure({ audioPath, source: "e".repeat(64) })).rejects.toThrow("recording");
        await expect(measure({ audioPath, source }, AbortSignal.abort())).rejects.toThrow();
        expect(readdirSync(folder)).toEqual(["recording.wav"]);
        expect(await MeetingEngine.named("legacy").channel.preview(input)).toBeUndefined();
        expect(await MeetingEngine.named("guarded").channel.preview(input)).toBeUndefined();
        for (const mode of ["automatic", "three-pass"] as const) {
            const measured = await MeetingEngine.named(mode).channel.preview(input);
            expect(echoForRange(measured!, 0, 2)?.echoOfCall).toBeGreaterThan(0.9);
            expect(await MeetingEngine.named(mode).channel.preview({ ...input, layout: "unknown" })).toBeUndefined();
            expect(readdirSync(folder)).toEqual(["recording.wav"]);
        }
        const stop = new AbortController();
        stop.abort();
        await expect(MeetingEngine.named("automatic").channel.preview(input, stop.signal)).rejects.toThrow();
        expect(await sha256FileAsync(audioPath)).toBe(source);
    }
);

test("a real recording recipe drives the detector and sampled excerpts from the same clock, including tied starts", async () => {
    const { RecordingObservations } = await import("./engine/input/RecordingObservations");
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { modes, substitute } = await import("./engine/modes");
    const { sourceClock } = await import("./engine/signal/clock");
    const signal = noise(12 * DECODE_RATE, 312);
    const clock = sourceClock({
        sourceRevision: "a".repeat(64),
        pieceId: "physical",
        presentationId: "piece",
        zeroSec: 3,
        sampleRate: DECODE_RATE,
        samples: signal.length,
    });
    const pcm = VerifiedPcm.create(signal, {
        sourceRevision: clock.sourceRevision,
        pieceId: clock.pieceId,
        presentationId: clock.presentationId,
        channel: 0,
        track: "source-mic",
        decodeOrigin: "whole:0",
        fromSample: 0,
        sampleRate: DECODE_RATE,
        clockMapId: clock.id,
    });
    const base = substitute(modes.guarded, { operation: "sample", adapter: "exclusive-turn" });
    const engine = new MeetingEngine(base);
    const route = await engine.detectRoute({
        request: {
            pcm,
            models: { segmentation: "missing", embedding: "missing" },
            timeoutMs: 1000,
            lines: [
                { fromSample: 0, toSample: 4 * DECODE_RATE, group: "1" },
                { fromSample: 4 * DECODE_RATE, toSample: 8 * DECODE_RATE, group: "2" },
                { fromSample: 7 * DECODE_RATE, toSample: 11 * DECODE_RATE, group: "3" },
            ],
        },
    });
    const measured = new RecordingObservations({ pcm, clock, route, seat: "mic", verified: true });
    const read = (index: number, fromSec: number, toSec: number, echo = false) =>
        measured.observe({ index, fromSec, toSec }, engine.sampler, echo);
    const clean = read(0, 3, 7);
    const activityAt = measured.activity();
    expect(activityAt({ fromSec: 3, toSec: 4 })).toBe("speech");
    expect(activityAt({ fromSec: 14, toSec: 15 })).toBe("clear");
    // A word ending 30 ms into the next second is boundary evidence, never clean silence.
    expect(activityAt({ fromSec: 13.97, toSec: 14.97 })).toBe("edge");
    expect(activityAt({ fromSec: 13.91, toSec: 14.91 })).toBe("speech");
    expect(activityAt({ fromSec: 14, toSec: 16 })).toBeUndefined();
    const provisional = new RecordingObservations({ pcm, clock, route, seat: "mic", verified: false });
    expect(provisional.activity()({ fromSec: 14, toSec: 15 })).toBeUndefined();
    expect(clean).toMatchObject({ index: 0, side: "mic", kind: "single", verified: true });
    expect(clean?.samples).toBeGreaterThan(0);
    expect(clean?.wholeVoice).toBe(true);
    expect(read(1, 3, 9)?.wholeVoice).not.toBe(true);
    expect(read(2, 3, 3.8)?.wholeVoice).not.toBe(true);
    expect(read(3, 3, 7, true)?.wholeVoice).not.toBe(true);
    expect(read(4, 13, 15)?.wholeVoice).not.toBe(true);
    expect(read(1, 3, 9)?.kind).toBe("multiple");
    expect(read(2, 9, 13)?.kind).toBe("overlap");
    expect(read(3, 3, 7, true)).toMatchObject({ kind: "echo", samples: 0 });
    expect(read(4, 2, 4)).toBeUndefined();
    expect(clean?.window).toMatchObject({ fromSec: 3, toSec: 7 });
    expect(clean?.window?.group).toBe(clean?.group);
    // Half a second of a second voice: the whole-line rule offers nothing, the stretch rule the first voice's turn.
    expect(read(5, 3, 7.5)).toMatchObject({ kind: "multiple", wholeVoice: false, notWhole: "not-single" });
    expect(read(5, 3, 7.5)?.window).toBeUndefined();
    const stretch = measured.observe({ index: 5, fromSec: 3, toSec: 7.5 }, samplers.create("dominant-stretch"), false);
    expect(stretch).toMatchObject({ kind: "multiple", wholeVoice: false, window: { fromSec: 3 } });
    expect(stretch?.notWhole).toBeUndefined();
    expect(stretch?.window?.toSec).toBeCloseTo(7, 6);
    // The voice that leads the line speaks the stretch, so its proof keeps the stretch's own seconds under its own key.
    const { offersAnotherVoice, oppositeOfSample, sampleProof } = await import("./engine/learning/heard-voice");
    const source = { sourceSha: "a".repeat(64), lineKey: "line", channel: 0 as const };
    expect(offersAnotherVoice(stretch!)).toBe(false);
    expect(offersAnotherVoice(clean!)).toBe(false);
    expect(sampleProof(clean!, clean!.window!, source)).toBeString();
    const { fromSec, toSec, group } = stretch!.window!;
    expect(sampleProof(stretch!, stretch!.window!, source)).toMatchObject({
        fromSec,
        toSec,
        group: group.slice(0, 16),
    });
    // Of another voice, or of a line that no voice leads, the stretch is no sample.
    expect(offersAnotherVoice({ ...stretch!, window: { fromSec, toSec, group: "another" } })).toBe(true);
    expect(offersAnotherVoice({ ...stretch!, main: undefined })).toBe(true);
    expect(offersAnotherVoice({ ...stretch!, main: { ...stretch!.main!, share: 0.5 } })).toBe(true);
    // The other side speaks at 7.2 s: in the line, and not in its stretch. A whole line is asked as the line it is.
    const other = (span: { fromSec: number; toSec: number }) =>
        span.fromSec < 7.4 && span.toSec > 7.2 ? ("speech" as const) : ("clear" as const);
    expect(other({ fromSec: 3, toSec: 7.5 })).toBe("speech");
    expect(oppositeOfSample({ ...stretch!, opposite: "speech" }, other)).toBe("clear");
    expect(oppositeOfSample({ ...stretch!, opposite: "speech" }, () => "edge")).toBe("edge");
    expect(oppositeOfSample({ ...stretch!, opposite: "speech" }, undefined)).toBeUndefined();
    expect(oppositeOfSample({ ...clean!, opposite: "speech" }, () => "clear")).toBe("speech");
    // The line has no voice group of its own, so it gives no sample and supports no name. Its main voice is the first
    // one, with 4 s of its 4.5 s of speech.
    expect(read(5, 3, 7.5)?.group).toBeUndefined();
    expect(read(5, 3, 7.5)?.cleanWindow).toBeUndefined();
    expect(read(5, 3, 7.5)?.main?.group).toBe(clean?.group);
    expect(read(5, 3, 7.5)?.main?.share).toBeCloseTo(4 / 4.5, 6);
    expect(read(5, 3, 7.5)?.main?.seconds).toBeCloseTo(4, 6);
    // Overlapped speech is split: one second alone, one second of both, two seconds of the other alone.
    expect(read(2, 9, 13)?.main?.share).toBeCloseTo(2.5 / 4, 6);
    // One voice is its own main voice, and an echo of the call has none.
    expect(clean?.main).toMatchObject({ group: clean?.group, share: 1 });
    expect(read(3, 3, 7, true)?.main).toBeUndefined();
    // The report keeps the intervals with the same group ids as the window, for the window benchmark.
    expect(stretch?.intervals).toHaveLength(2);
    expect(stretch?.intervals?.[0]?.groups[0]).toBe(stretch?.window?.group);
    const whole = measured.observe({ index: 0, fromSec: 3, toSec: 7 }, MeetingEngine.named("legacy").sampler, false);
    expect(whole?.digest).not.toEqual(clean?.digest);
    expect(whole!.samples).toBe(clean!.samples);
    expect(whole!.selectedSamples!).toBeGreaterThan(clean!.selectedSamples!);
    // A longer match window may include quiet audio. It cannot create more observed speech.
    for (const mode of ["legacy", "automatic"] as const) {
        const short = measured.observe(
            { index: 1, fromSec: 13.9, toSec: 15 },
            MeetingEngine.named(mode).sampler,
            false
        );
        expect(short).toMatchObject({ kind: "uncertain", samples: DECODE_RATE / 10 });
        expect(short?.wholeVoice).not.toBe(true);
        const partial = measured.observe(
            { index: 2, fromSec: 13.25, toSec: 15 },
            MeetingEngine.named(mode).sampler,
            false
        );
        expect(partial).toMatchObject({ kind: "single", samples: (3 * DECODE_RATE) / 4 });
    }
    expect(
        () => new RecordingObservations({ pcm, clock: { ...clock, id: "other" }, route, seat: "mic", verified: true })
    ).toThrow("clock");
});

/** The recording's tracks are read by ffprobe, which a Linux runner does not have. */
const withFfprobe = test.skipIf(!Bun.which("ffprobe"));

withFfprobe("a line whose recorder and sound disagree is heard at its sound, with only its main voice", async () => {
    const { RecordingInputs } = await import("./engine/input/RecordingInputs");
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { store, record } = await fixture([
        { share: 1, embedding: [] },
        { share: 1, embedding: [], at: 1 },
        { share: 0.5, embedding: [], at: 2 },
    ]);
    const path = join(store.folder(record.id), "recording.wav");
    await writePcm16(path, [noise(8 * DECODE_RATE, 5), noise(8 * DECODE_RATE, 6)]);
    const opened = OpenedMeeting.of(store, record);
    spyOn(opened, "energy").mockResolvedValue({
        calibration: { layout: "left-mic", segments: { mic: 1, system: 1 } },
        share: Object.assign(() => undefined, { raw: (from: number) => (from < 6.5 ? 1 : 0) }),
    });
    const line = { label: "Speaker 1", text: "One line." };
    const engine = MeetingEngine.named("guarded");
    const request = {
        engine,
        opened,
        cutLines: true,
        inputs: {
            record: {
                ...record,
                audio: {
                    sources: {
                        wisprflow: {
                            sourceMeetingId: "garden-review",
                            path,
                            sha256: await sha256FileAsync(path),
                            bytes: statSync(path).size,
                            savedAt: start,
                        },
                    },
                },
            },
            meeting: await opened.meeting(),
            measuredLines: [
                { ...line, index: 0, startSec: 0, endSec: 6, micShare: 1, energyMic: 1, liveVoiceId: 1 },
                // The recorder puts these on the call. The sound of the first is on the microphone, the other's is on both.
                { ...line, index: 1, startSec: 1, endSec: 4, micShare: 0, energyMic: 0.9 },
                { ...line, index: 2, startSec: 2, endSec: 5, micShare: 0, energyMic: 0.6 },
                // The sound of this one is on both too, and the microphone's own segment holds its words.
                { ...line, index: 3, startSec: 2, endSec: 5, micShare: 0, energyMic: 0.6, text: "Three red apples." },
                // The room says the first words of this one and the call says the rest.
                {
                    ...line,
                    index: 4,
                    startSec: 5,
                    endSec: 8,
                    micShare: 0.5,
                    text: "We plant the roses today. Who brings the water then?",
                },
            ],
            evidence: {
                segments: [
                    { startSec: 2, endSec: 5, channel: "mic", text: "three red apples" },
                    { startSec: 2, endSec: 5, channel: "system", text: "something else entirely" },
                    { startSec: 5, endSec: 6, channel: "mic", text: "we plant the roses today" },
                    { startSec: 6.5, endSec: 8, channel: "system", text: "who brings the water then" },
                ],
                speaking: [],
            },
        },
    } as unknown as Parameters<typeof RecordingInputs.prepare>[0];
    const heard = await RecordingInputs.prepare(request);

    // Nobody speaks on the call here.
    expect(heard.report.unavailable).toEqual(["call detector returned none-observed"]);
    expect(heard.report.unheard).toEqual([]);
    const stopped = Object.create(engine, {
        detectRoute: { value: () => Promise.reject(new Error("Turn comparison unavailable: deadline")) },
    });
    const lost = await RecordingInputs.prepare({ ...request, engine: stopped });
    expect(lost.report.unheard).toEqual([
        { side: "mic", reason: "deadline" },
        { side: "call", reason: "deadline" },
    ]);
    const decode = spyOn(converter, "toFloat32AudioTrack").mockRejectedValue(
        new converter.AudioDecodeStalledError(180_000)
    );
    const slow = await RecordingInputs.prepare(request).finally(() => decode.mockRestore());
    // A decoder without time is no changed file: the note of the job says that it took too long.
    expect(slow.report.unheard).toEqual([{ reason: "deadline" }]);

    // A recording longer than the limit is heard from its start, and the job says from where on it is not.
    const lengthOf = async (hours: number) => {
        const probe = spyOn(audio, "probeAudio").mockResolvedValue({
            channels: 2,
            tracks: 1,
            durationSec: hours * 3600,
        });
        return (await RecordingInputs.prepare(request).finally(() => probe.mockRestore())).report;
    };
    const fiveHours = await lengthOf(5);
    expect(fiveHours).toMatchObject({ unheard: [], hearings: [{ index: 0 }] });
    const tenHours = await lengthOf(10);
    expect(tenHours).toMatchObject({ unheard: [{ fromSec: 8 * 3600 }], hearings: [{ index: 0 }] });
    expect(unheardNotes(tenHours.unheard)).toEqual([
        "The voices in the recording after 8:00:00 were not heard (the engine hears the first 8 hours of a recording, and this one is longer), so the names there come without the sound.",
    ]);
    expect(heard.report.hearings.map((row) => row.index)).toEqual([0]);
    const voiceOfLine = heard.report.hearings[0]!.main!;
    expect(heard.report.energyHearings).toMatchObject([
        { index: 1, side: "mic", channel: "energy" },
        { index: 3, side: "mic", channel: "words" },
    ]);
    for (const row of heard.report.energyHearings) {
        expect(row).not.toHaveProperty("window");
        expect(row).not.toHaveProperty("wholeVoice");
    }

    const { lines, turns, mains } = heard.voiceGroups();
    expect([1, 3].some((index) => lines.has(index) || turns.has(index))).toBe(false);
    const lent = { group: voiceOfLine.group, share: 1, seconds: 3 };
    expect([...mains]).toEqual([
        [1, { ...lent, channel: "energy" }],
        [3, { ...lent, channel: "words" }],
    ]);
    // Each part is heard on its own channel. Nobody speaks on the call here, so the second part has no voice.
    expect([...heard.channelCuts()]).toEqual([
        [
            4,
            [
                { side: "mic", fromSec: 5, toSec: 6.5, fromWord: 0, main: { ...lent, seconds: 1 } },
                { side: "call", fromSec: 6.5, toSec: 8, fromWord: 5, main: undefined },
            ],
        ],
    ]);
});

/** A meeting with a saved recording: two enrolled people in the room, one on the call, and one voice on each channel. */
async function heardMeeting() {
    const { SherpaDiarizer } = await import("./engine/diarization/SherpaDiarizer");
    const { KeptDetections } = await import("./engine/diarization/KeptDetections");
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { EMBEDDING_MODEL, SEGMENTATION_MODEL } = await import("@genesiscz/utils/ai/local/runtimes/sherpa/models");
    for (const { file } of [EMBEDDING_MODEL, SEGMENTATION_MODEL]) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "fixture");
    }

    await new MeetingsConfigStore().update((raw) => {
        raw.meetings = { voices: { guessFrom: "enrolments" } };
        raw.global = { words: { witness: "rules" } };
    });
    const plan = "The order template lists every plant that the garden needs in the spring season.";
    const f = await fixture([mic, call, mic, call, mic, call], {
        mode: "automatic",
        platform: "teams",
        seats: { room: [finch, lark], remote: [{ name: "Heron Example" }] },
        context: [{ id: "c1", kind: "note", ref: plan, addedAt: start, addedBy: "user" }],
        attendance: {
            from: "fixture",
            people: [finch, lark, "Heron Example"].map((name) => ({ name, fromSec: 0, toSec: 200 })),
        },
    });
    const training = await f.store.create(
        { title: "Training", start: "2026-10-01T10:00:00Z", createdBy: "new", sources: {}, participants: [] },
        { command: "new", change: "fixture" }
    );
    const digest = "c".repeat(64);
    const space = `campplus:${digest}`;
    for (const [index, person] of [finch, lark, finch, lark].entries()) {
        const fromSec = 40 + index * 10;
        const toSec = fromSec + 4;
        sample(person, { seat: "mic", meeting: training.id, origin: "enrol", space, fromSec, toSec });
    }

    const seconds = 26;
    const path = join(f.store.folder(f.record.id), "recording.wav");
    await writePcm16(path, [noise(seconds * DECODE_RATE, 6), noise(seconds * DECODE_RATE, 5)]);
    const sha256 = await sha256FileAsync(path);
    const record = await f.store.update(f.record.id, { command: "new", change: "fixture" }, (current) => {
        const source = { sourceMeetingId: "garden-review", path, sha256, bytes: statSync(path).size, savedAt: start };
        current.audio = { sources: { wisprflow: source } };
    });
    const { transcript } = await OpenedMeeting.of(f.store, record).meeting();
    transcript[2]!.text = "klyx-part";
    transcript[4]!.text = plan.toLowerCase();
    const vector = [0.6, 0.35];
    const detector = MeetingEngine.named("automatic").diarizer;
    const kept = KeptDetections.of(f.store.folder(record.id));
    const detect = spyOn(SherpaDiarizer.prototype, "detect").mockImplementation(async ({ pcm }) => ({
        kind: "ok",
        overlap: "unknown",
        pcmDigest: pcm.address.pcmDigest,
        turns: [0, 1, 2].map((turn) => {
            const fromSample = (turn * 8 + (pcm.address.track === "source-mic" ? 0 : 4)) * DECODE_RATE;
            return { group: "0", fromSample, toSample: fromSample + 4 * DECODE_RATE };
        }),
        voices: [{ group: "0", vector, seconds: 12 }],
        runtime: {
            backend: detector.id,
            version: "1",
            nativeDigest: digest,
            embeddingDigest: digest,
            segmentationDigest: digest,
            settings: {},
        },
    }));
    const decode = spyOn(converter, "toFloat32AudioTrack");
    const others = [
        spyOn(voice, "localVoiceBackend").mockReturnValue({ model: space, embed: () => ({ embedding: vector }) }),
        spyOn(sound, "readSoundInputs").mockResolvedValue({
            folder: f.store.folder(record.id),
            rows: [],
            timelineZeroMs: 0,
            tracks: "source",
            source: { path, source: "wisprflow", layout: "right-mic", durationSec: seconds },
        }),
        spyOn(OpenedMeeting.prototype, "wordCheck").mockResolvedValue({ reason: "fixture" }),
        spyOn(CallTimeline, "sourceClock").mockResolvedValue(undefined),
    ];
    restore.push(...[detect, decode, ...others].map((spy) => () => spy.mockRestore()));
    return { ...f, store: new MeetingStore(), record, kept, detect, decode };
}

/** The voice of each microphone line's own sound in `heardMeeting`, whose lines start every four seconds. */
function soundOfLines(voiceOf: (line: number) => number[]) {
    const { model } = voice.localVoiceBackend();
    const track = noise(26 * DECODE_RATE, 5);
    const starts = (samples: Float32Array, line: number) =>
        track
            .subarray(line * 4 * DECODE_RATE, line * 4 * DECODE_RATE + 64)
            .every((value, at) => Math.abs(value - samples[at]!) < 0.001);
    const embed = mock((samples: Float32Array) => ({
        embedding: voiceOf([0, 2, 4].find((line) => starts(samples, line)) ?? -1),
    }));
    spyOn(voice, "localVoiceBackend").mockReturnValue({ model, embed });
    return embed;
}

withFfprobe("the owner's seat alone does not name somebody else who speaks at the same microphone", async () => {
    const { runSuggest } = await import("./suggest-run");
    const { store, record, detect } = await heardMeeting();
    const seats = { room: [finch], remote: [{ name: "Heron Example" }] };
    await store.update(record.id, { command: "test", change: "seats" }, (current) => {
        current.seats = seats;
        current.participants = current.participants.map((one) => (one.name === finch ? { ...one, self: true } : one));
    });
    const heard = detect.getMockImplementation()!;
    // Finch says the first and the third line of the microphone, the other voice the second.
    let other = [0.9, 0.43];
    soundOfLines((line) => (line === 2 ? other : [1, 0]));
    detect.mockImplementation(async (request) => {
        const found = await heard(request);
        return found.kind === "ok" && request.pcm.address.track === "source-mic"
            ? {
                  ...found,
                  turns: found.turns.map((turn, index) => (index === 1 ? { ...turn, group: "1" } : turn)),
                  voices: [
                      { group: "0", vector: [1, 0], seconds: 40 },
                      { group: "1", vector: other, seconds: 40 },
                  ],
              }
            : found;
    });
    const told: boolean[] = [];
    const named = async () => {
        detect.mockClear();
        const run = await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers", "evidence"] });
        told.push(run.warnings.some((text) => text.includes("another person speaks there too")));
        const { items } = store.read(record.id)!;
        const at = (line: number) =>
            items.find(
                (item) =>
                    item.kind === "speaker-range" &&
                    item.status === "suggested" &&
                    item.evidence?.transcriptLine === line
            );
        return [at(0), at(2)].map((item) => (item?.kind === "speaker-range" ? item.speaker : undefined));
    };

    // Near enough to be Finch on another microphone: the seats stand.
    expect(await named()).toEqual([finch, finch]);
    expect(detect.mock.calls.map(([request]) => request.bounds?.maxVoices)).toEqual([2, 2]);

    other = [0.1, 0.99];
    // The voices of the lines are kept by their sound, and this fixture changes the voice behind the same sound.
    writeFileSync(join(store.folder(record.id), "evidence", KEPT_LINE_VOICES_FILE), "{");
    expect(await named()).toEqual([finch, undefined]);
    // The seats allow two voices there. Without them the detector may find a third.
    expect(detect.mock.calls.map(([request]) => request.bounds?.maxVoices)).toEqual([2, 2, undefined, 2]);
    expect(store.read(record.id)!.seats).toEqual(seats);
    expect(told).toEqual([false, true]);
});

withFfprobe(
    "a line whose own sound is another voice of the meeting takes that voice's name, and is measured once",
    async () => {
        const { runSuggest } = await import("./suggest-run");
        const { store, record, detect } = await heardMeeting();
        const heard = detect.getMockImplementation()!;
        // Finch and Lark share the microphone. The grouping gives the third line there to Finch.
        detect.mockImplementation(async (request) => {
            const found = await heard(request);
            return found.kind === "ok" && request.pcm.address.track === "source-mic"
                ? {
                      ...found,
                      turns: found.turns.map((turn, index) => (index === 1 ? { ...turn, group: "1" } : turn)),
                      voices: [
                          { group: "0", vector: [1, 0], seconds: 40 },
                          { group: "1", vector: [0, 1], seconds: 40 },
                      ],
                  }
                : found;
        });
        let third = [1, 0];
        const embed = soundOfLines((line) => (line === 2 ? [0, 1] : line === 4 ? third : [1, 0]));
        const file = join(store.folder(record.id), "evidence", KEPT_LINE_VOICES_FILE);
        const run = async () => {
            embed.mockClear();
            await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers", "evidence"] });
            const speakers = [0, 2, 4].map((line) => {
                const item = store
                    .read(record.id)!
                    .items.find((one) => one.kind === "speaker-range" && one.evidence?.transcriptLine === line);
                return item?.kind === "speaker-range" ? item.speaker : undefined;
            });
            return { speakers, measured: embed.mock.calls.length };
        };

        const first = await run();
        expect(first.speakers).toEqual([finch, lark, finch]);
        // A second run reads the turns and the lines of both sides that the first one kept, seven sounds in all. The rest
        // is the reader of single lines, which keeps its own.
        expect(await run()).toEqual({ speakers: [finch, lark, finch], measured: first.measured - 7 });

        writeFileSync(file, "{");
        third = [0.1, 0.99];
        expect(await run()).toEqual({ speakers: [finch, lark, lark], measured: first.measured });
        expect(statSync(file).mode & 0o077).toBe(0);
    }
);

withFfprobe("a run that cannot hear single lines forgets the voices that an earlier run sorted", async () => {
    const { runSuggest } = await import("./suggest-run");
    const { KeptDetections, SORTED_VOICES_FILE } = await import("./engine/diarization/KeptDetections");
    const { store, record, kept } = await heardMeeting();
    const keep = spyOn(KeptDetections.prototype, "keepSorted");
    const run = () => runSuggest({ store, record: store.read(record.id)!, rules: ["speakers", "evidence"] });
    await run();
    const from = keep.mock.calls[0]![0];
    keep.mockRestore();
    const file = join(store.folder(record.id), "evidence", SORTED_VOICES_FILE);
    const rows = () => SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }).rows.length;
    await kept.keepSorted(from, {
        turns: [{ group: "0", fromSample: 0, toSample: DECODE_RATE }],
        voices: [{ group: "0", vector: [1, 0], seconds: 1 }],
    });
    expect(rows()).toBe(1);

    // Another model than the one that grouped the voices, so no single line can be compared with them.
    const embed = () => ({ embedding: [1, 0] });
    spyOn(voice, "localVoiceBackend").mockReturnValue({ model: `campplus:${"e".repeat(64)}`, embed });
    await run();
    expect(rows()).toBe(0);
});

withFfprobe("a threshold preview plans what suggest writes, and hears the recording once", async () => {
    const { previewSuggestionRuns, runSuggest } = await import("./suggest-run");
    const { store, record, kept, decode } = await heardMeeting();
    writeFileSync(kept.file, SafeJSON.stringify({ version: 1, rows: [] }));
    const file = store.path(record.id);
    const untouched = readFileSync(file);
    const configs = new MeetingsConfigStore();
    const cutoffs = (suggest: number, score: number) =>
        configs.update((raw) => {
            raw.global = {
                words: { witness: "rules" },
                dictionary: { entries: [{ type: "term", value: "klym-port" }] },
                suggest: { terms: { phonetic: 1, fuzzy: { suggest } } },
                speakerLabels: { voice: { gate: { score } } },
            };
        });
    await cutoffs(0.7, 0.9);
    const low = await configs.read();
    await cutoffs(0.8, 0.5);
    const saved = await configs.read();
    const preview = (current: typeof saved, draft: typeof saved) =>
        previewSuggestionRuns(OpenedMeeting.of(store, store.read(record.id)!), current, draft);
    const timeless = (items: readonly object[]) => items.map((item) => ({ ...item, suggestedAt: undefined }));

    const { before, after } = await preview(saved, low);
    expect(before.items.filter((item) => item.kind === "speaker-range" && item.speaker === finch)).toHaveLength(3);
    const terms = (items: typeof before.items) => items.filter((item) => item.kind === "term");
    expect(terms(before.items)).toMatchObject([{ rules: [MeetingRule.ReadAloud] }]);
    expect(terms(after.items)).toHaveLength(2);
    expect(readFileSync(file)).toEqual(untouched);
    // A threshold that somebody saved plans from the sound that is already read.
    await cutoffs(0.7, 0.9);
    const moved = await preview(await configs.read(), saved);
    expect(timeless(moved.before.items)).toEqual(timeless(after.items));
    expect(decode).toHaveBeenCalledTimes(2);

    const written = async () => {
        writeFileSync(file, untouched);
        await runSuggest({ store, record: store.read(record.id)!, rules: ["speakers", "evidence", "terms"] });
        return timeless(store.read(record.id)!.items);
    };
    expect(await written()).toEqual(timeless(after.items));
    await cutoffs(0.8, 0.5);
    expect(await written()).toEqual(timeless(before.items));
});

withFfprobe(
    "a run after answers reads only the kept voices, asks no model, and writes nothing without them",
    async () => {
        const { runSuggest } = await import("./suggest-run");
        const model = await import("./engine/words/model");
        const { store, record, kept, detect } = await heardMeeting();
        // One question for a voice of several meetings is settled at the end of a run that heard its voices.
        const settle = spyOn(await import("./shared-voices/settle"), "settleSharedVoices");
        restore.push(() => settle.mockRestore());
        const ask = spyOn(model, "modelWitness").mockImplementation(() => {
            throw new Error("a run after answers asks no model");
        });
        restore.push(() => ask.mockRestore());
        await new MeetingsConfigStore().update((raw) => {
            raw.global = { words: { witness: "model" } };
        });
        const run = () =>
            runSuggest({
                store,
                record: store.read(record.id)!,
                rules: ["speakers", "evidence"],
                keptVoicesOnly: true,
            });
        const untouched = readFileSync(store.path(record.id));
        expect((await run()).unheard).toMatchObject([{ reason: "not heard yet" }]);
        expect(readFileSync(store.path(record.id))).toEqual(untouched);
        expect(detect).not.toHaveBeenCalled();
        settle.mockClear();

        writeFileSync(kept.file, SafeJSON.stringify({ version: 1, rows: [] }));
        const heard = await run();
        expect(heard.unheard ?? []).toEqual([]);
        expect(settle).toHaveBeenCalledTimes(1);
        expect(heard.words).toEqual({ witness: "rules", calls: [] });
        // The voice of the call owns no line: it only leads mixed ones, and has a number there.
        expect(heard.voices).toMatchObject({ people: 1, numbers: 1 });
        expect(heard.fresh.some((item) => item.kind === "speaker-range" && item.speaker === finch)).toBe(true);
        expect(ask).not.toHaveBeenCalled();
        // The real detector gets the order to look the voices up and never to listen.
        expect(detect.mock.calls.map(([request]) => request.heardOnly)).toEqual([true, true]);

        // A mode that hears no voices has nothing to plan from them: its names would replace those that rest on them.
        await store.update(record.id, { command: "test", change: "mode" }, (current) => {
            current.mode = "legacy";
        });
        const guessed = readFileSync(store.path(record.id));
        expect(await run()).toMatchObject({
            mode: { mode: "legacy" },
            fresh: [],
            unheard: [{ reason: "not heard yet" }],
        });
        expect(readFileSync(store.path(record.id))).toEqual(guessed);
    }
);

test("a threshold preview of a recording that nobody heard says how to hear it, and never hears it", async () => {
    const { previewSuggestionRuns } = await import("./suggest-run");
    const { store, record, detect, decode } = await heardMeeting();
    const saved = await new MeetingsConfigStore().read();
    const { before, warnings } = await previewSuggestionRuns(OpenedMeeting.of(store, record), saved, saved);

    expect(warnings).toContainEqual(expect.stringMatching(new RegExp(`not heard yet.*meetings finish ${record.id}`)));
    expect(before.items.some((item) => item.rules.includes(MeetingRule.VoiceEmbedding))).toBe(false);
    expect(decode).not.toHaveBeenCalled();
    expect(detect).not.toHaveBeenCalled();
});

test("a preview of a draft guesses with the whole-voice teachers of that draft", async () => {
    const { previewSuggestionRuns } = await import("./suggest-run");
    const { RecordingProfiles } = await import("./engine/learning/RecordingProfiles");
    const { store, record } = await heardMeeting();
    const saved = await new MeetingsConfigStore().read();
    const draft = structuredClone(saved);
    draft.meetings.voices.witnesses = saved.meetings.voices.witnesses === "off" ? "teach" : "off";
    const everybody = spyOn(RecordingProfiles, "everybody");
    restore.push(() => everybody.mockRestore());

    await previewSuggestionRuns(OpenedMeeting.of(store, record), saved, draft);

    const facts = everybody.mock.calls.map((call) => call[4]?.(undefined).facts);
    expect(new Set(facts)).toEqual(new Set([true, false]));
});

test("a line that a bridged moment of a second voice interrupts is no whole clean line", async () => {
    const { RecordingObservations } = await import("./engine/input/RecordingObservations");
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { modes, substitute } = await import("./engine/modes");
    const { sourceClock } = await import("./engine/signal/clock");
    const signal = noise(8 * DECODE_RATE, 77);
    const clock = sourceClock({
        sourceRevision: "a".repeat(64),
        pieceId: "physical",
        presentationId: "piece",
        zeroSec: 0,
        sampleRate: DECODE_RATE,
        samples: signal.length,
    });
    const pcm = VerifiedPcm.create(signal, {
        sourceRevision: clock.sourceRevision,
        pieceId: clock.pieceId,
        presentationId: clock.presentationId,
        channel: 0,
        track: "source-mic",
        decodeOrigin: "whole:0",
        fromSample: 0,
        sampleRate: DECODE_RATE,
        clockMapId: clock.id,
    });
    const guarded = substitute(modes.guarded, { operation: "sample", adapter: "exclusive-turn" });
    const route = await new MeetingEngine(guarded).detectRoute({
        request: {
            pcm,
            models: { segmentation: "missing", embedding: "missing" },
            timeoutMs: 1000,
            lines: [
                { fromSample: 0, toSample: 8 * DECODE_RATE, group: "1" },
                { fromSample: 1.4 * DECODE_RATE, toSample: 1.6 * DECODE_RATE, group: "2" },
            ],
        },
    });
    const { sampler } = new MeetingEngine(
        substitute(modes.guarded, { operation: "sample", adapter: "dominant-stretch" })
    );
    const measured = new RecordingObservations({ pcm, clock, route, seat: "mic", verified: true });
    const bridged = measured.observe({ index: 0, fromSec: 0, toSec: 3 }, sampler, false);
    expect(bridged).toMatchObject({ kind: "overlap", window: { fromSec: 0, toSec: 3 }, wholeVoice: false });
    expect(measured.observe({ index: 1, fromSec: 4, toSec: 7 }, sampler, false)?.wholeVoice).toBe(true);
});

test("a short line whose padding reaches another voice has no sound of its own", async () => {
    const { RecordingObservations } = await import("./engine/input/RecordingObservations");
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const { modes, substitute } = await import("./engine/modes");
    const { sourceClock } = await import("./engine/signal/clock");
    const signal = noise(8 * DECODE_RATE, 91);
    const clock = sourceClock({
        sourceRevision: "a".repeat(64),
        pieceId: "physical",
        presentationId: "piece",
        zeroSec: 0,
        sampleRate: DECODE_RATE,
        samples: signal.length,
    });
    const pcm = VerifiedPcm.create(signal, {
        sourceRevision: clock.sourceRevision,
        pieceId: clock.pieceId,
        presentationId: clock.presentationId,
        channel: 0,
        track: "source-mic",
        decodeOrigin: "whole:0",
        fromSample: 0,
        sampleRate: DECODE_RATE,
        clockMapId: clock.id,
    });
    const guarded = substitute(modes.guarded, { operation: "sample", adapter: "exclusive-turn" });
    const route = await new MeetingEngine(guarded).detectRoute({
        request: {
            pcm,
            models: { segmentation: "missing", embedding: "missing" },
            timeoutMs: 1000,
            lines: [
                { fromSample: 0, toSample: 4 * DECODE_RATE, group: "1" },
                { fromSample: 4 * DECODE_RATE, toSample: 8 * DECODE_RATE, group: "2" },
            ],
        },
    });
    const measured = new RecordingObservations({ pcm, clock, route, seat: "mic", verified: true });
    const [first] = measured.turnsIn({ index: 0, fromSec: 0, toSec: 1 });
    const track = { voice: async () => [1, 0], save: async () => {} };
    const heard = (fromSec: number, toSec: number) => measured.spokenVoice({ fromSec, toSec }, track, first!.group);

    // The padding of this line stays inside its own voice.
    expect(await heard(1, 1.2)).toEqual([1, 0]);
    expect(await heard(3.8, 4)).toBeUndefined();
    // A line that is long enough takes no padding.
    expect(await heard(2, 4)).toEqual([1, 0]);
});

test("a cut is exact when every later turn has its word, whatever the first turn says", async () => {
    const { segmentLine } = await import("./voice-turns");
    const cut = (first?: number) =>
        segmentLine({
            turns: [
                { fromSec: 0, toSec: 2, group: "a", ...(first === undefined ? {} : { fromWord: first }) },
                { fromSec: 2, toSec: 4, group: "b", fromWord: 2 },
            ],
            names: new Map([
                ["a", { person: "Alice Example", confidence: 0.9, band: "sure" }],
                ["b", { person: "Bob Example", confidence: 0.9, band: "sure" }],
            ]),
            text: "one two three four",
        });
    expect(cut()).toEqual(cut(0));
    expect(cut()).toMatchObject({ placement: "channels", band: "sure", score: 0.9 });
});

test("a turn's own word is not moved to a sentence start because another turn has none", async () => {
    const { segmentLine } = await import("./voice-turns");
    const named = (person: string) => ({ person, confidence: 0.9, band: "sure" as const });
    const cut = segmentLine({
        turns: [
            { fromSec: 0, toSec: 2, group: "a" },
            { fromSec: 2, toSec: 4, group: "b", fromWord: 4 },
            { fromSec: 4, toSec: 6, group: "c" },
        ],
        names: new Map([
            ["a", named("Alice Example")],
            ["b", named("Bob Example")],
            ["c", named("Karel Example")],
        ]),
        text: "one two three. four five six seven eight. nine ten eleven twelve.",
        punctuated: true,
    });
    expect("segments" in cut && cut.segments.map(({ fromWord }) => fromWord)).toEqual([0, 4, 8]);
});

test("every registered part resolves to an instance and a selected encoder owns the model space", async () => {
    const { meetingParts } = await import("./engine/modes/parts");
    const { modes, substitute } = await import("./engine/modes");
    const { MeetingEngine } = await import("./engine/MeetingEngine");
    const entries: { ids: readonly string[]; create(id: string): object }[] = Object.values(meetingParts);
    for (const entry of entries) {
        for (const id of entry.ids) {
            const part = entry.create(id);
            expect(typeof part).toBe("object");
            expect(Object.getPrototypeOf(part)).not.toBe(Object.prototype);
        }
    }
    const base = MeetingEngine.named("automatic");
    const other = new MeetingEngine(substitute(modes.automatic, { operation: "embed", adapter: "wespeaker" }));
    expect(other.embedding.id).toBe("wespeaker");
    expect(base.embedding.id).toBe("current");
    expect(other.embedding.open("absent-test-model.onnx")).toMatchObject({ kind: "unavailable" });
    expect(other.embedding.accepts({ model: "campplus:" + "0".repeat(64), id: "other" })).toBeFalse();
    expect(base.embedding.accepts({ model: "wespeaker:" + "0".repeat(64), id: "other" })).toBeFalse();
    expect(base.diarizer.id).toBe(other.diarizer.id);
});

test("a live claim the current record no longer holds cannot dispute another one", () => {
    const actor = { kind: "person" } as unknown as Parameters<typeof authorityAt>[0]["journal"][number]["actor"];
    const row = (item: string) =>
        ({
            meeting: "planning",
            token: item,
            at: "2026-01-01T10:00:00.000Z",
            actor,
            action: { kind: "confirm", items: [item] },
            decided: [item],
            changes: [{ id: item, after: { id: item, kind: "speaker-range", status: "applied", fromSec: 0 } }],
        }) as unknown as Parameters<typeof authorityAt>[0]["journal"][number];
    const journal = [row("i1"), row("i2")];
    const asOf = "2026-01-02T00:00:00.000Z";
    const current = new Map([["i1", journal[0]!.changes[0]!.after!]]);

    expect(authorityAt({ journal, asOf }).map((claim) => claim.item)).toEqual(["i1", "i2"]);
    expect(
        authorityAt({ journal, asOf, liveItems: new Map([["planning", current]]) }).map((claim) => claim.item)
    ).toEqual(["i1"]);

    const refreshed = { ...journal[1]!.changes[0]!.after!, evidence: { score: 0.4 } };
    expect(
        authorityAt({
            journal,
            asOf,
            liveItems: new Map([["planning", new Map([...current, ["i2", refreshed]])]]),
        }).map((claim) => claim.item)
    ).toEqual(["i1", "i2"]);
});

test("a supplied trial gives a voice pass only the samples of its own model space", () => {
    const owner = { name: "Alice Example" };
    const sample = (id: string, seat: "mic" | "call") => ({
        id,
        owner,
        project: "notes",
        meeting: "planning",
        sourceSha: "a".repeat(64),
        seat,
        track: seat === "mic" ? "source-mic" : "system",
        fromSec: 0,
        toSec: 3,
        embedding: [1, 0],
        confirmedAt: "2026-01-01T10:00:00.000Z",
        source: {},
    });
    const samples = [sample("vs_mic", "mic"), sample("vs_call", "call")];
    const view = { merges: [], knownOwners: [owner], library: { model: "fixture-model", samples } };
    const input = { view, meeting: "planning", project: "notes", scope: "project", owners: [owner], samples };
    const supplied = {
        policy: "current",
        asOf: "2026-01-02T00:00:00.000Z",
        profiles: [{ owner, ids: ["vs_mic", "vs_call"], digest: "a".repeat(64) }],
    };
    const receipt = voicePassSupport({ ...input, supplied } as unknown as Parameters<typeof voicePassSupport>[0])(
        { seat: "mic", track: "source-mic", dimension: 2 },
        new Set([ownerKey(owner)])
    );

    expect(receipt?.profiles.map((profile) => profile.ids)).toEqual([["vs_mic"]]);
});
