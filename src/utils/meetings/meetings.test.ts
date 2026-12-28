import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { DEFAULT_OCR_TILE_PX } from "@genesiscz/utils/macos/ocr";
import { FILLER_WORDS } from "@genesiscz/utils/recording-editor/transcript-cuts";
import * as atomicFile from "@genesiscz/utils/storage/atomic-file";
import { Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import { channelCut } from "./channel-cut";
import {
    fillerListsOf,
    languageSettings,
    listenPads,
    MEETINGS_CONFIG_VERSION,
    MeetingsConfigStore,
    matchProjects,
    meetingsConfigSchema,
    migrateMeetingsConfig,
    polishedPhrasesOf,
    recorderSettings,
    resolveDictionary,
    sourceFolders,
    TONE_PRESETS,
    voiceWorkerCount,
} from "./config";
import { collectEcho, correlateEcho, echoForRange, readEchoCache } from "./echo";
import { calibrateChannels, calibrateRange, channelEnergy, micShare } from "./energy";
import { sampleItemIn } from "./join-items";
import { meetingNamer } from "./meeting-names";
import {
    aliasRenames,
    participantNamer,
    sameParticipant,
    unifyParticipants,
    withoutRosterControls,
} from "./participant-names";
import { joinsTwoPeople } from "./people";
import type { PeopleMerge } from "./people-book";
import { DEFAULT_POLISHED_PHRASES, POLISHED_PHRASES_BY_LANGUAGE } from "./polished";
import {
    evidenceSources,
    fuseConfidence,
    fusedConfidence,
    RangeStrength,
    rangeStrength,
    showsAsGuess,
    strongestFirst,
    strongestRange,
    weakestFirst,
} from "./range-strength";
import {
    JOIN_PART_FILE,
    JOINED_RECORD_VERSION,
    joinAliases,
    joinedAway,
    MEETING_UNCHANGED,
    type MeetingJoin,
    MeetingStore,
    meetingAddress,
    meetingRecordSchema,
    missingMeetingText,
    nextId,
    printOffsetMs,
    titleSlug,
    toJoinedSec,
} from "./record";
import { remoteSeatNames, renameSeats, roomSeatNames, storedMeetingSeatsSchema } from "./seats";
import { alignSegments } from "./segment-clock";
import { readVoiceSamples, saveVoiceSample, scoreVoice } from "./voice";
import { inScope } from "./voice-library";

let stores = 0;

/** Each test gets its own config file: a tool name of its own inside the sandboxed home. */
function store(): MeetingsConfigStore {
    stores += 1;
    return new MeetingsConfigStore(new Storage(`meetings-test-${stores}`));
}

describe("meetings config", () => {
    test("old files load term cutoffs without being rewritten and each dictionary can override one fuzzy cutoff", async () => {
        const config = store();
        await config.storage.setConfig({ version: 7, global: { language: "cs" } });
        const bytes = fs.readFileSync(config.path);
        expect((await config.read()).global.suggest.terms).toEqual({
            applyAbove: 0.7,
            phonetic: 0.7,
            unknownCandidate: 0.8,
            fuzzy: { apply: 0.95, suggest: 0.8 },
        });
        expect(fs.readFileSync(config.path)).toEqual(bytes);
        await config.update((raw) => {
            raw.global = {
                suggest: { terms: { fuzzy: { apply: 0.9, suggest: 0.7 } } },
                dictionary: { fuzzy: { apply: 0.92 } },
            };
            raw.projects = { example: { dictionary: { fuzzy: { suggest: 0.75 } } } };
        });
        const read = await new MeetingsConfigStore(config.storage).read();
        expect(resolveDictionary(read).fuzzy).toEqual({ apply: 0.92, suggest: 0.7 });
        expect(resolveDictionary(read, { project: "example" }).fuzzy).toEqual({ apply: 0.92, suggest: 0.75 });
        expect(
            resolveDictionary(read, { project: "example", meeting: { fuzzy: { apply: 0.98 }, entries: [] } }).fuzzy
        ).toEqual({ apply: 0.98, suggest: 0.75 });
    });

    test("the term cutoff inherits a version 7 saved cutoff once and survives later general edits", async () => {
        const config = store();
        await config.storage.setConfig({
            version: 7,
            global: { suggest: { applyAbove: 0.9, terms: { phonetic: 0.81 } } },
        });
        const original = fs.readFileSync(config.path);
        expect((await config.read()).global.suggest.terms).toMatchObject({ applyAbove: 0.9, phonetic: 0.81 });
        expect(fs.readFileSync(config.path)).toEqual(original);
        await config.update((raw) => {
            const global = raw.global as { suggest: { applyAbove: number } };
            global.suggest.applyAbove = 0.75;
        });
        expect(await config.storage.getConfig()).toMatchObject({
            version: MEETINGS_CONFIG_VERSION,
            global: { suggest: { applyAbove: 0.75, terms: { applyAbove: 0.9, phonetic: 0.81 } } },
        });
        const explicit = meetingsConfigSchema.parse({
            version: 7,
            global: { suggest: { applyAbove: 0.9, terms: { applyAbove: 0.72 } } },
        });
        expect(explicit.global.suggest.terms.applyAbove).toBe(0.72);
        expect(
            meetingsConfigSchema.parse({
                version: MEETINGS_CONFIG_VERSION,
                global: { suggest: { applyAbove: 0.9 } },
            }).global.suggest.terms.applyAbove
        ).toBe(0.7);
    });

    test("native sound defaults to a session and preserves an explicitly selected mode", async () => {
        expect(meetingsConfigSchema.parse({}).global.capture.recorders.native.audio.mode).toBe("session");
        const config = store();
        const setMode = (mode: string) =>
            config.update((raw) => {
                raw.global = { capture: { recorders: { native: { audio: { mode } } } } };
            });
        await setMode("session");
        expect((await new MeetingsConfigStore(config.storage).read()).global.capture.recorders.native.audio.mode).toBe(
            "session"
        );
        expect(SafeJSON.parse(fs.readFileSync(config.path, "utf8"))).toMatchObject({
            global: { capture: { recorders: { native: { audio: { mode: "session" } } } } },
        });
        const before = fs.readFileSync(config.path, "utf8");
        await expect(setMode("other")).rejects.toThrow(/pieces.*session/);
        expect(fs.readFileSync(config.path, "utf8")).toBe(before);
        await setMode("pieces");
        expect((await new MeetingsConfigStore(config.storage).read()).global.capture.recorders.native.audio.mode).toBe(
            "pieces"
        );
    });

    test("reading legacy settings migrates in memory without rewriting the config file", async () => {
        const config = store();
        mkdirSync(dirname(config.path), { recursive: true });
        const original =
            '{ "version": 5, "global": { "playback": { "listen": { "repeat": false, "repeatGapSec": 2.5 } } } }\n';
        writeFileSync(config.path, original);
        const before = fs.statSync(config.path).mtimeMs;
        const read = await new MeetingsConfigStore(config.storage).read();
        expect(read.version).toBe(MEETINGS_CONFIG_VERSION);
        expect(read.global.playback.listen.repeat).toEqual({ enabled: false, gapSec: 2.5 });
        expect(fs.readFileSync(config.path, "utf8")).toBe(original);
        expect(fs.statSync(config.path).mtimeMs).toBe(before);
        await config.update((raw) => {
            raw.futureKey = { keep: true };
        });
        const reopened = await config.storage.getConfig();
        expect(reopened).toMatchObject({
            version: MEETINGS_CONFIG_VERSION,
            global: { playback: { listen: { repeat: false, repeatGapSec: 2.5 } } },
            futureKey: { keep: true },
        });
    });
    test("invalid legacy migration preserves the original bytes", async () => {
        const config = store();
        mkdirSync(dirname(config.path), { recursive: true });
        const original = '{"version":1,"global":{"playback":{"listen":{"budget":-1}}}}\n';
        writeFileSync(config.path, original);
        await expect(config.read()).rejects.toThrow();
        expect(fs.readFileSync(config.path, "utf8")).toBe(original);
    });

    test("tone fallback defaults to beep and an explicit strict choice survives reopening", async () => {
        const config = store();
        expect((await config.read()).global.playback.listen.tone.onMissing).toBe("beep");
        await config.update((value) => {
            value.global = { playback: { listen: { tone: { onMissing: "error" } } } };
        });
        const reopened = new MeetingsConfigStore(new Storage(`meetings-test-${stores}`));
        expect((await reopened.read()).global.playback.listen.tone.onMissing).toBe("error");
    });

    test("an empty file is every default, with autoRecord off", () => {
        const config = meetingsConfigSchema.parse({});

        expect(config.global.dictionary).toEqual({ entries: [] });
        expect(config.global.capture).toMatchObject({
            displays: "follow-focus",
            activeFps: 1,
            idleFps: 0.1,
            retentionDays: 365,
            soundWithoutScreen: true,
        });
        expect(config.sources.wisprflow.autoRecord).toEqual({
            enabled: false,
            liveWithinSec: 30,
            notify: true,
            permissionCard: true,
        });
        expect(config.projects).toEqual({});
        expect(config.global.playback.listen.roundCap).toBe(12);
        expect(config.global.suggest.questionCap).toBe(12);
        expect(languageSettings(config).ocr).toEqual(["cs-CZ", "en-US"]);
        expect(languageSettings(config, "sk").render.readAloudLabel).toBe("číta z");
        expect(recorderSettings(config.global.capture)).toEqual({
            audio: { sources: ["mic", "system"], mode: "session", follow: "call" },
            neverCapture: {
                action: "fallback",
                quitApps: ["com.pointum.hazeover", "com.pointum.hazeover-setapp"],
                relaunch: true,
            },
        });
    });

    test("capture.ocr: an old file gains the tile default; explicit read choices are kept", () => {
        const old = meetingsConfigSchema.parse({ version: 3, global: { capture: { threshold: 0.05 } } });
        expect(old.global.capture.threshold).toBe(0.05);
        expect(old.global.capture.ocr).toEqual({
            threshold: 0,
            skipTextless: false,
            region: "frame",
            read: "tiles",
            tilePx: DEFAULT_OCR_TILE_PX,
        });

        const set = meetingsConfigSchema.parse({
            global: { capture: { ocr: { threshold: 0.1, skipTextless: true, region: "changed" } } },
        });
        expect(set.global.capture.ocr).toEqual({
            threshold: 0.1,
            skipTextless: true,
            region: "changed",
            read: "tiles",
            tilePx: DEFAULT_OCR_TILE_PX,
        });
        expect(
            meetingsConfigSchema.parse({ global: { capture: { ocr: { read: "tiles" } } } }).global.capture.ocr.read
        ).toBe("tiles");
        expect(
            meetingsConfigSchema.parse({ global: { capture: { ocr: { read: "frame" } } } }).global.capture.ocr.read
        ).toBe("frame");
        expect(() => meetingsConfigSchema.parse({ global: { capture: { ocr: { read: true } } } })).toThrow();
        expect(() => meetingsConfigSchema.parse({ global: { capture: { ocr: { region: "crop" } } } })).toThrow();
    });

    test("a recording's piece length defaults to 30 s and stays within one capture's 5 to 180 s", () => {
        expect(meetingsConfigSchema.parse({}).global.capture.pieceSec).toBe(30);
        expect(meetingsConfigSchema.parse({ global: { capture: { pieceSec: 10 } } }).global.capture.pieceSec).toBe(10);

        for (const pieceSec of [4, 181, 10.5]) {
            expect(meetingsConfigSchema.safeParse({ global: { capture: { pieceSec } } }).success).toBe(false);
        }
    });

    const shipped = (code: string) => ({
        sounds: [...FILLER_WORDS[code].sounds],
        words: [...FILLER_WORDS[code].words],
    });

    test("fillers per language: an old file without the key keeps the shipped lists, a changed one replaces its own language", () => {
        const old = meetingsConfigSchema.parse({ version: 3, languages: { cs: { ocr: ["cs-CZ"] } } });
        expect(languageSettings(old, "cs").fillers).toEqual(shipped("cs"));
        expect(languageSettings(old, "sk").fillers).toEqual(shipped("sk"));
        expect(fillerListsOf(old.languages)).toEqual(FILLER_WORDS);

        const changed = meetingsConfigSchema.parse({
            languages: {
                cs: { fillers: { sounds: ["ehm", "ach"] } },
                de: {
                    ocr: ["de-DE"],
                    render: { unclearLabel: "unklar", readAloudLabel: "liest aus", lineLabel: "Z." },
                    fillers: { sounds: ["äh"], words: ["also"] },
                },
            },
        });
        const lists = fillerListsOf(changed.languages);

        expect(lists.cs).toEqual({ sounds: ["ehm", "ach"], words: [...FILLER_WORDS.cs.words] });
        expect(lists.de).toEqual({ sounds: ["äh"], words: ["also"] });
        expect(lists.sk).toEqual(FILLER_WORDS.sk);
        expect(lists.en).toEqual(FILLER_WORDS.en);

        const withoutKey = meetingsConfigSchema.parse({
            languages: {
                en: {
                    ocr: ["en-US"],
                    render: { unclearLabel: "unclear", readAloudLabel: "reads from", lineLabel: "l." },
                },
            },
        });
        expect(fillerListsOf(withoutKey.languages).en).toEqual(FILLER_WORDS.en);
        expect(withoutKey.languages.en.fillers).toEqual(shipped("en"));

        const oneLevel = meetingsConfigSchema.parse({
            languages: {
                en: {
                    ocr: ["en-US"],
                    render: { unclearLabel: "unclear", readAloudLabel: "reads from", lineLabel: "l." },
                    fillers: { sounds: ["um"] },
                },
                de: {
                    ocr: ["de-DE"],
                    render: { unclearLabel: "unklar", readAloudLabel: "liest aus", lineLabel: "Z." },
                    fillers: { sounds: ["äh"] },
                },
            },
        });
        expect(oneLevel.languages.en.fillers).toEqual({ sounds: ["um"], words: [...FILLER_WORDS.en.words] });
        expect(oneLevel.languages.de.fillers).toEqual({ sounds: ["äh"], words: [] });
    });

    test("polished-file phrases per language: an old file reads its language's shipped ones, a set key is kept, a custom language falls back to its shipped or the English ones", () => {
        const old = meetingsConfigSchema.parse({
            version: MEETINGS_CONFIG_VERSION,
            languages: { cs: { ocr: ["cs-CZ"] } },
        });
        expect(polishedPhrasesOf(old)).toEqual({
            code: "cs",
            phrases: POLISHED_PHRASES_BY_LANGUAGE.cs,
            from: "config",
        });
        expect(polishedPhrasesOf(old, "sk").phrases.somethingElse).toBe("niečo iné");
        expect(polishedPhrasesOf(old, "en")).toEqual({
            code: "en",
            phrases: DEFAULT_POLISHED_PHRASES,
            from: "shipped",
        });
        expect(polishedPhrasesOf(old, "de").from).toBe("english");
        expect(migrateMeetingsConfig({ version: MEETINGS_CONFIG_VERSION, languages: {} })).toBe(false);

        const raw = {
            languages: {
                cs: { render: { polished: { confirmed: "potvrzeno obsahem" } } },
                de: {
                    ocr: ["de-DE"],
                    render: {
                        unclearLabel: "unklar",
                        readAloudLabel: "liest aus",
                        lineLabel: "Z.",
                        polished: { somethingElse: "etwas anderes" },
                    },
                },
                en: {
                    ocr: ["en-US"],
                    render: { unclearLabel: "unclear", readAloudLabel: "reads from", lineLabel: "l." },
                },
            },
        };
        const changed = meetingsConfigSchema.parse(raw);
        expect(polishedPhrasesOf(changed).phrases).toEqual({
            ...POLISHED_PHRASES_BY_LANGUAGE.cs,
            confirmed: "potvrzeno obsahem",
        });
        expect(polishedPhrasesOf(changed, "de").phrases).toEqual({
            ...DEFAULT_POLISHED_PHRASES,
            somethingElse: "etwas anderes",
        });
        expect(polishedPhrasesOf(changed, "en")).toEqual({
            code: "en",
            phrases: DEFAULT_POLISHED_PHRASES,
            from: "config",
        });
        expect(meetingsConfigSchema.parse(SafeJSON.parse(SafeJSON.stringify(raw)))).toEqual(changed);
    });

    test("an empty file has the three assign timings of today, and a changed one is read", () => {
        const defaults = meetingsConfigSchema.parse({}).global.assign;
        expect(defaults).toMatchObject({ calendarLookbehindHours: 3, folderWaitDays: 14, retryFailedMin: 10 });

        const changed = meetingsConfigSchema.parse({
            global: { assign: { calendarLookbehindHours: 6, folderWaitDays: 30, retryFailedMin: 20 } },
        }).global.assign;
        expect(changed).toMatchObject({ calendarLookbehindHours: 6, folderWaitDays: 30, retryFailedMin: 20 });
        expect(() => meetingsConfigSchema.parse({ global: { assign: { folderWaitDays: 0 } } })).toThrow();
    });

    test("a legacy file with no word, speaker label, sound or track keys reads their defaults", () => {
        const config = meetingsConfigSchema.parse({ version: 7, global: { language: "cs" } });

        expect(config.version).toBe(MEETINGS_CONFIG_VERSION);
        expect(config.global.suggest.words).toEqual({ minOccurrences: 2 });
        expect(config.global.speakerLabels).toEqual({
            channels: { minSeparation: 0.3 },
            seat: { enabled: true, deviceOfferMinMeetings: 2, retire: "calibration" },
            fusion: { mode: "independent", voiceMargin: 0.15 },
            voice: {
                enabled: true,
                gate: { score: 0.45, margin: 0.1, loneScore: 0.7, unsampledScore: 0.55, strangerScore: 0.3 },
                exclusion: { enabled: true, margin: 0.15, maxConfidence: 0.69, minLines: 3, coherence: 0.82 },
                minSeconds: 1.5,
                minSamples: 2,
                compute: { priority: "normal", workers: "auto" },
                sampleScope: "all",
                prepareCorrectionDrafts: false,
                outlierBelow: 0.5,
                supportOnSeatLines: true,
                skipUnsampledNeverSpeaking: true,
                seatOppositeShare: 0.1,
            },
        });
        expect(config.global.capture.audioRetentionDays).toBeUndefined();
        expect(config.global.playback.tracks).toBe("best");
        expect(config.global.capture.recorders.native.audio.sources).toEqual(["mic", "system"]);

        const set = meetingsConfigSchema.parse({
            global: {
                suggest: { words: { minOccurrences: 5 } },
                speakerLabels: {
                    seat: { enabled: false },
                    voice: { gate: { score: 0.55 }, minSeconds: 3, exclusion: { enabled: false, minLines: 5 } },
                },
                capture: { audioRetentionDays: 90 },
                playback: { tracks: "source" },
            },
        }).global;
        expect(set.suggest.words.minOccurrences).toBe(5);
        expect(set.speakerLabels.seat.enabled).toBe(false);
        expect(set.speakerLabels.voice).toEqual({
            enabled: true,
            gate: { score: 0.55, margin: 0.1, loneScore: 0.7, unsampledScore: 0.55, strangerScore: 0.3 },
            exclusion: { enabled: false, margin: 0.15, maxConfidence: 0.69, minLines: 5, coherence: 0.82 },
            minSeconds: 3,
            minSamples: 2,
            compute: { priority: "normal", workers: "auto" },
            sampleScope: "all",
            prepareCorrectionDrafts: false,
            outlierBelow: 0.5,
            supportOnSeatLines: true,
            skipUnsampledNeverSpeaking: true,
            seatOppositeShare: 0.1,
        });
        expect(set.capture.audioRetentionDays).toBe(90);
        expect(set.playback.tracks).toBe("source");
    });

    test("private correction drafts require an explicit boolean and round trip in the existing voice policy", () => {
        for (const prepareCorrectionDrafts of [true, false]) {
            const raw = { global: { speakerLabels: { voice: { prepareCorrectionDrafts } } } };
            const first = meetingsConfigSchema.parse(raw);
            expect(first.global.speakerLabels.voice.prepareCorrectionDrafts).toBe(prepareCorrectionDrafts);
            expect(meetingsConfigSchema.parse(first)).toEqual(first);
        }
    });

    test("each new key refuses a value outside its bound", () => {
        const refused = [
            { suggest: { words: { minOccurrences: 0 } } },
            { suggest: { words: { minOccurrences: 51 } } },
            { suggest: { words: { minOccurrences: 2.5 } } },
            { speakerLabels: { seat: { enabled: "yes" } } },
            { speakerLabels: { channels: { minSeparation: -0.01 } } },
            { speakerLabels: { channels: { minSeparation: 1.01 } } },
            { speakerLabels: { voice: { enabled: 1 } } },
            { speakerLabels: { voice: { prepareCorrectionDrafts: "true" } } },
            { speakerLabels: { voice: { gate: { score: -0.1 } } } },
            { speakerLabels: { voice: { gate: { score: 1.1 } } } },
            { speakerLabels: { voice: { gate: { margin: 1.5 } } } },
            { speakerLabels: { voice: { gate: { loneScore: -1 } } } },
            { speakerLabels: { voice: { gate: { unsampledScore: 2 } } } },
            { speakerLabels: { voice: { gate: { strangerScore: -0.01 } } } },
            { speakerLabels: { voice: { gate: { strangerScore: 1.01 } } } },
            { speakerLabels: { voice: { exclusion: { margin: -0.1 } } } },
            { speakerLabels: { voice: { exclusion: { minLines: 0 } } } },
            { speakerLabels: { voice: { exclusion: { coherence: 1.1 } } } },
            { speakerLabels: { voice: { exclusion: { maxConfidence: 1.1 } } } },
            { speakerLabels: { voice: { minSeconds: -1 } } },
            { speakerLabels: { voice: { minSeconds: 61 } } },
            { speakerLabels: { voice: { minSamples: 0 } } },
            { speakerLabels: { voice: { minSamples: 1.5 } } },
            { speakerLabels: { voice: { compute: { priority: "low" } } } },
            { speakerLabels: { voice: { compute: { workers: 0 } } } },
            { speakerLabels: { voice: { compute: { workers: 17 } } } },
            { speakerLabels: { voice: { compute: { workers: 2.5 } } } },
            { capture: { audioRetentionDays: 0 } },
            { capture: { audioRetentionDays: 1.5 } },
            { playback: { tracks: "mic" } },
        ];
        for (const global of refused) {
            expect(meetingsConfigSchema.safeParse({ global }).success, SafeJSON.stringify(global)).toBe(false);
        }

        const edges = meetingsConfigSchema.parse({
            global: {
                suggest: { words: { minOccurrences: 50 } },
                speakerLabels: { voice: { gate: { score: 0, margin: 1, strangerScore: 1 }, minSeconds: 0 } },
                capture: { audioRetentionDays: 1 },
            },
        }).global;
        expect(edges.suggest.words.minOccurrences).toBe(50);
        expect(edges.speakerLabels.voice.gate).toMatchObject({ score: 0, margin: 1, strangerScore: 1 });
        expect(edges.speakerLabels.voice.minSeconds).toBe(0);
        expect(edges.capture.audioRetentionDays).toBe(1);
    });

    test("auto voice workers are the idle cores, no more than the performance cores, 1 to 4; a number is kept", () => {
        const auto = (performanceCores: number, idleCores: number) =>
            voiceWorkerCount("auto", { performanceCores, idleCores });
        expect([auto(12, 7.9), auto(12, 3.6), auto(12, 1.4), auto(12, 0.2), auto(12, 0), auto(2, 16)]).toEqual([
            4, 3, 1, 1, 1, 2,
        ]);
        expect(voiceWorkerCount(6, { performanceCores: 12, idleCores: 0 })).toBe(6);
    });

    test("a version 1 file moves each key to its axis, and the old places still read", () => {
        const v1 = {
            version: 1,
            global: {
                render: { unclearLabel: "unclear" },
                playback: { listen: { budget: 7, padSec: 2 } },
                capture: { retentionDays: 9 },
            },
            projects: { work: { match: { wisprflow: { folders: ["Work"] }, calendar: { titles: ["Wiki"] } } } },
        };
        const raw: Record<string, unknown> = structuredClone(v1);

        expect(migrateMeetingsConfig(raw)).toBe(true);
        expect(raw).toEqual({
            version: MEETINGS_CONFIG_VERSION,
            global: {
                playback: { listen: { padBeforeSec: 2, padAfterSec: 2, roundCap: 7 } },
                suggest: { questionCap: 7 },
                capture: { retentionDays: 9 },
            },
            projects: { work: { match: { title: { words: ["Wiki"] } } } },
            languages: { cs: { render: { unclearLabel: "unclear" } } },
            sources: { wisprflow: { match: { work: { folders: ["Work"] } } } },
        });
        expect(migrateMeetingsConfig(raw)).toBe(false);

        const config = meetingsConfigSchema.parse(v1);
        expect(languageSettings(config).render).toEqual({
            unclearLabel: "unclear",
            readAloudLabel: "čte z",
            lineLabel: "ř.",
            polished: POLISHED_PHRASES_BY_LANGUAGE.cs,
        });
        expect(config.global.suggest.questionCap).toBe(7);
        expect(sourceFolders(config, "work")).toEqual([{ source: "wisprflow", folder: "Work" }]);
    });

    test("a version 2 file moves calendar.titles to title.words; a current file round-trips; a newer one reads", () => {
        const v2 = {
            version: 2,
            projects: {
                work: {
                    match: { calendar: { calendars: ["Work"], titles: ["Wiki", "Sync"] }, title: { words: ["Sync"] } },
                },
                side: { match: { calendar: { titles: ["Side"] } } },
            },
        };
        const raw: Record<string, unknown> = structuredClone(v2);

        expect(migrateMeetingsConfig(raw)).toBe(true);
        expect(raw).toEqual({
            version: MEETINGS_CONFIG_VERSION,
            projects: {
                work: { match: { calendar: { calendars: ["Work"] }, title: { words: ["Sync", "Wiki"] } } },
                side: { match: { title: { words: ["Side"] } } },
            },
        });

        const again = structuredClone(raw);
        expect(migrateMeetingsConfig(again)).toBe(false);
        expect(again).toEqual(raw);

        const config = meetingsConfigSchema.parse(v2);
        expect(config.projects.work?.match?.title?.words).toEqual(["Sync", "Wiki"]);
        expect(config.projects.work?.labels).toEqual([]);
        expect(config.projects.work?.match?.people).toEqual([]);
        expect(config.global.assign).toEqual({
            ask: true,
            lookbackHours: 48,
            maxProposals: 5,
            calendarSlackMin: 15,
            calendarLookbehindHours: 3,
            folderWaitDays: 14,
            retryFailedMin: 10,
        });
        expect(matchProjects(config, { title: "Side quest" })).toEqual(["side"]);
        expect(meetingsConfigSchema.parse({ version: 99, future: { key: 1 } }).version).toBe(99);
    });

    test("pairing receipts and Undo preserve existing and later independent sources on disk", async () => {
        const config = store();
        const existing = { name: "Alice Example", email: "alice@example.com" };
        const fresh = { name: "Bob Example", email: "bob@example.com" };
        const first = { kind: "manual" as const, at: "2026-11-04T10:00:00.000Z", note: "first" };
        const added = { kind: "calendar" as const, from: "calendar", entryId: "new", at: "2026-11-04T11:00:00.000Z" };
        const later = { kind: "calendar" as const, from: "calendar", entryId: "later", at: "2026-11-04T12:00:00.000Z" };
        await config.addProject("work");
        await config.pairPeople({ project: "work", people: [existing], by: first });
        const receipt = await config.pairUnpairedPeople({
            project: "work",
            people: [
                { person: existing, by: added },
                { person: fresh, by: added },
                { person: { name: "Owner", self: true }, by: added },
            ],
        });
        expect(receipt).toEqual([{ ...fresh, by: added }]);
        await config.pairPeople({ project: "work", people: [fresh], by: later });
        expect(await config.unpairSource("work", fresh, added)).toEqual([{ ...fresh, left: false }]);
        expect(await config.unpairSource("work", fresh, added)).toEqual([]);
        const reopened = new MeetingsConfigStore(config.storage);
        expect((await reopened.read()).projects.work?.match?.people).toEqual([
            { ...existing, pairedBy: [first] },
            { ...fresh, pairedBy: [later] },
        ]);
        const changed = { ...added, title: "Changed after pairing" };
        await config.pairPeople({ project: "work", people: [fresh], by: changed });
        await expect(config.unpairSource("work", fresh, added)).rejects.toThrow("changed after it was added");
        expect((await reopened.read()).projects.work?.match?.people[1]?.pairedBy).toEqual([later, changed]);
    });

    test("concurrent first-time pairings return one committed receipt", async () => {
        const config = store();
        await config.addProject("work");
        const person = { name: "Alice Example" };
        const receipts = await Promise.all(
            ["first", "second"].map((note) =>
                config.pairUnpairedPeople({
                    project: "work",
                    people: [{ person, by: { kind: "manual", note, at: "2026-11-04T10:00:00.000Z" } }],
                })
            )
        );
        expect(receipts.flat()).toHaveLength(1);
        const reopened = new MeetingsConfigStore(config.storage);
        const saved = (await reopened.read()).projects.work?.match?.people;
        expect(saved).toHaveLength(1);
        expect(saved?.[0]?.pairedBy).toEqual([receipts.flat()[0]?.by]);
    });

    test("labels and people pairings: many projects per person, unpairing an entry keeps other sources", async () => {
        const config = store();
        const entry = (entryId: string) => ({
            kind: "calendar" as const,
            from: "wisprflow",
            entryId,
            title: "Planning",
            at: "2026-11-04T10:00:00.000Z",
        });
        const alice = { name: "Alice Novak", email: "alice@example.com" };
        const bob = { name: "Bob Smith" };

        expect(await config.setProjectLabels("work", { add: ["Offers 2.0", "offers 2.0", "Wiki"] })).toEqual([
            "Offers 2.0",
            "Wiki",
        ]);
        expect(await config.setProjectLabels("work", { remove: ["wiki"] })).toEqual(["Offers 2.0"]);

        await config.pairPeople({ project: "work", people: [alice, bob, { name: "Me", self: true }], by: entry("e1") });
        await config.pairPeople({ project: "work", people: [{ name: "alice.novak" }], by: entry("e2") });
        await config.pairPeople({ project: "side", people: [alice], by: entry("e1") });
        await config.pairPeople({
            project: "side",
            people: [bob],
            by: { kind: "manual", at: "2026-11-04T11:00:00.000Z" },
        });
        let read = await config.read();

        expect(read.projects.work?.match?.people.map((person) => [person.name, person.pairedBy.length])).toEqual([
            ["Alice Novak", 2],
            ["Bob Smith", 1],
        ]);
        expect(read.projects.side?.match?.people.map((person) => person.name)).toEqual(["Alice Novak", "Bob Smith"]);

        const removed = await config.unpairEntry("e1");
        read = await config.read();

        expect(removed).toEqual([
            { project: "work", name: "Alice Novak", email: "alice@example.com", left: false },
            { project: "work", name: "Bob Smith", left: true },
            { project: "side", name: "Alice Novak", email: "alice@example.com", left: true },
        ]);
        expect(read.projects.work?.match?.people.map((person) => person.name)).toEqual(["Alice Novak"]);
        expect(read.projects.side?.match?.people.map((person) => person.name)).toEqual(["Bob Smith"]);
        expect(await config.unpairPerson("side", { name: "Smith Bob" })).toBe(true);
        expect(await config.addSourceFolder("wisprflow", "work", "Work")).toBe(true);
        expect(await config.addSourceFolder("wisprflow", "work", "work")).toBe(false);
        expect(sourceFolders(await config.read(), "work")).toEqual([{ source: "wisprflow", folder: "Work" }]);
    });

    test("saved repeat settings still parse in an older build after migration and edits", async () => {
        const config = store();
        const legacyListen = z.object({
            repeat: z.boolean().default(true),
            repeatGapSec: z.number().min(0).max(10).default(1),
        });
        const legacyConfig = z.object({ global: z.object({ playback: z.object({ listen: legacyListen }) }) });
        await config.storage.setConfig({
            version: 6,
            global: { playback: { listen: { repeat: { enabled: false, gapSec: 2.5 } } } },
            futureKey: { keep: true },
        });
        const original = fs.readFileSync(config.path, "utf8");
        expect((await config.read()).global.playback.listen.repeat).toEqual({ enabled: false, gapSec: 2.5 });
        expect(fs.readFileSync(config.path, "utf8")).toBe(original);
        await config.setListenPads({ beforeSec: 3, afterSec: 4 });
        const saved = await config.storage.getConfig();
        expect(legacyConfig.parse(saved).global.playback.listen).toEqual({ repeat: false, repeatGapSec: 2.5 });
        const bytes = fs.readFileSync(config.path, "utf8");
        await new MeetingsConfigStore(config.storage).read();
        expect(fs.readFileSync(config.path, "utf8")).toBe(bytes);
        await config.update((raw) => {
            raw.global = { playback: { listen: { repeat: { enabled: true, gapSec: 0.5 } } } };
        });
        const edited = await config.storage.getConfig();
        expect(legacyConfig.parse(edited).global.playback.listen).toEqual({ repeat: true, repeatGapSec: 0.5 });
        expect(edited).toHaveProperty("futureKey.keep", true);
        expect((await new MeetingsConfigStore(config.storage).read()).global.playback.listen.repeat).toEqual({
            enabled: true,
            gapSec: 0.5,
        });
    });

    test("version 7 preserves repeat and its gap in the API and the older saved shape", async () => {
        const config = store();
        await config.storage.setConfig({
            version: 5,
            global: { playback: { listen: { repeat: false, repeatGapSec: 2.5 } } },
        });
        const read = await config.read();
        expect(read.global.playback.listen.repeat).toEqual({ enabled: false, gapSec: 2.5 });
        expect(await config.storage.getConfig()).toMatchObject({ version: 5 });
        await config.setListenPads({ beforeSec: 3, afterSec: 4 });
        const reopened = await config.storage.getConfig();
        expect(reopened).toMatchObject({
            version: MEETINGS_CONFIG_VERSION,
            global: { playback: { listen: { repeat: false, repeatGapSec: 2.5 } } },
        });
        const nested = meetingsConfigSchema.parse({
            version: 5,
            global: { playback: { listen: { repeat: { enabled: true, gapSec: 3 }, repeatGapSec: 9 } } },
        });
        expect(nested.global.playback.listen.repeat).toEqual({ enabled: true, gapSec: 3 });
    });

    test("a version 3 file nests the tone under listen.tone, and a key already there wins", async () => {
        const v3 = { version: 3, global: { playback: { listen: { beep: false, beepLeadSec: 0.8, repeat: false } } } };
        const raw: Record<string, unknown> = structuredClone(v3);

        expect(migrateMeetingsConfig(raw)).toBe(true);
        expect(raw).toEqual({
            version: MEETINGS_CONFIG_VERSION,
            global: { playback: { listen: { tone: { enabled: false, leadSec: 0.8 }, repeat: false } } },
        });
        expect(migrateMeetingsConfig(raw)).toBe(false);
        expect(meetingsConfigSchema.parse(v3).global.playback.listen.tone).toEqual({
            enabled: false,
            leadSec: 0.8,
            sound: { hz: 880, sec: 0.15, volume: 0.6 },
            onMissing: "beep",
        });

        const both = { version: 3, global: { playback: { listen: { beep: false, tone: { enabled: true } } } } };
        expect(meetingsConfigSchema.parse(both).global.playback.listen.tone.enabled).toBe(true);

        const config = store();
        await config.storage.setConfig(v3);
        expect((await config.read()).global.playback.listen.tone.leadSec).toBe(0.8);
        expect(await config.storage.getConfig()).toEqual(v3);
        await config.update(() => {});
        expect(await config.storage.getConfig()).toEqual({
            version: MEETINGS_CONFIG_VERSION,
            global: { playback: { listen: { tone: { enabled: false, leadSec: 0.8 }, repeat: false } } },
        });
    });

    test("a version 1 file stays unchanged on read and an explicit edit saves the new shape", async () => {
        const config = store();
        await config.storage.setConfig({ version: 1, global: { playback: { listen: { budget: 5 } } } });

        expect((await config.read()).global.playback.listen.roundCap).toBe(5);
        expect(await config.storage.getConfig()).toEqual({
            version: 1,
            global: { playback: { listen: { budget: 5 } } },
        });
        await config.setListenPads({ beforeSec: 3, afterSec: 4 });
        expect(await config.storage.getConfig()).toEqual({
            version: MEETINGS_CONFIG_VERSION,
            global: {
                playback: { listen: { padBeforeSec: 3, padAfterSec: 4, roundCap: 5 } },
                suggest: { questionCap: 5 },
            },
        });
    });

    test("a version 4 file splits listen.padSec into padBeforeSec and padAfterSec, and a key already there wins", async () => {
        const v4 = { version: 4, global: { playback: { listen: { padSec: 7, tone: { sound: { hz: 440 } } } } } };
        const raw: Record<string, unknown> = structuredClone(v4);

        expect(migrateMeetingsConfig(raw)).toBe(true);
        expect(raw).toEqual({
            version: MEETINGS_CONFIG_VERSION,
            global: { playback: { listen: { padBeforeSec: 7, padAfterSec: 7, tone: { sound: { hz: 440 } } } } },
        });
        expect(migrateMeetingsConfig(raw)).toBe(false);
        // The version 4 sine reads as it is.
        expect(meetingsConfigSchema.parse(v4).global.playback.listen.tone.sound).toEqual({
            hz: 440,
            sec: 0.15,
            volume: 0.6,
        });

        const both = { version: 4, global: { playback: { listen: { padSec: 7, padAfterSec: 2 } } } };
        expect(listenPads(meetingsConfigSchema.parse(both).global.playback.listen)).toEqual({
            beforeSec: 7,
            afterSec: 2,
        });

        const config = store();
        await config.storage.setConfig(v4);
        expect(listenPads((await config.read()).global.playback.listen)).toEqual({ beforeSec: 7, afterSec: 7 });
        expect(await config.storage.getConfig()).toEqual(v4);
        await config.update(() => {});
        expect(await config.storage.getConfig()).toEqual({
            version: MEETINGS_CONFIG_VERSION,
            global: { playback: { listen: { padBeforeSec: 7, padAfterSec: 7, tone: { sound: { hz: 440 } } } } },
        });
    });

    test("the pads: none saved until the first listen, one side set stands for both", () => {
        const listen = (settings: Record<string, unknown>) =>
            meetingsConfigSchema.parse({ version: 5, global: { playback: { listen: settings } } }).global.playback
                .listen;

        expect(listenPads(listen({}))).toBeUndefined();
        expect(listenPads(listen({ padAfterSec: 4 }))).toEqual({ beforeSec: 4, afterSec: 4 });
        expect(listenPads(listen({ padBeforeSec: 1, padAfterSec: 9 }))).toEqual({ beforeSec: 1, afterSec: 9 });
        expect(() => listen({ padBeforeSec: 61 })).toThrow();
    });

    test("the tone's sound is a sine, a preset or a sound file; each reads with its volume", () => {
        const sound = (value: unknown) =>
            meetingsConfigSchema.parse({ version: 5, global: { playback: { listen: { tone: { sound: value } } } } })
                .global.playback.listen.tone.sound;

        expect(sound(undefined)).toEqual({ hz: 880, sec: 0.15, volume: 0.6 });
        // A preset without a volume plays at its own (resolveToneSound reads TONE_PRESETS).
        expect(sound({ preset: "tink" })).toEqual({ preset: "tink" });
        expect(sound({ preset: "soft", volume: 0.1 })).toEqual({ preset: "soft", volume: 0.1 });
        expect(() => sound({ file: "sounds/chime.wav" })).toThrow("absolute path");
        expect(sound({ file: "/sounds/chime.wav", volume: 0.2 })).toEqual({ file: "/sounds/chime.wav", volume: 0.2 });
        expect(sound({ hz: 440, sec: 0.2 })).toEqual({ hz: 440, sec: 0.2, volume: 0.6 });
        // A misspelt preset names the presets, not an unknown key.
        expect(() => sound({ preset: "gong" })).toThrow("with a preset of beep, soft, click, tink");
        expect(() => sound({ hz: 440, sec: 3 })).toThrow();
        expect(Object.keys(TONE_PRESETS).slice(0, 3)).toEqual(["beep", "soft", "click"]);
        // The sines are the Meetings window's presets (SidePanelSections.swift TonePreset).
        expect(TONE_PRESETS.soft).toMatchObject({ volume: 0.35, sound: { hz: 523, sec: 0.3 } });
        expect(TONE_PRESETS.click).toMatchObject({ volume: 0.7, sound: { hz: 2000, sec: 0.03 } });
    });

    test("tone files accept POSIX, Windows drive and UNC absolute paths without rewriting them", () => {
        for (const file of [
            "/sounds/chime.wav",
            "C:\\Sounds\\chime.wav",
            "D:/Sounds/chime.wav",
            "\\\\fileserver\\sounds\\chime.wav",
        ]) {
            const config = meetingsConfigSchema.parse({
                global: { playback: { listen: { tone: { sound: { file } } } } },
            });
            expect(config.global.playback.listen.tone.sound).toEqual({ file, volume: 0.6 });
        }
        for (const file of ["sounds/chime.wav", "sounds\\chime.wav", "C:chime.wav", ".\\chime.wav"]) {
            expect(() =>
                meetingsConfigSchema.parse({ global: { playback: { listen: { tone: { sound: { file } } } } } })
            ).toThrow("absolute path");
        }
    });

    test("a meeting language needs its block in languages", () => {
        expect(() => meetingsConfigSchema.parse({ version: 2, global: { language: "de" } })).toThrow(
            "no block languages.de"
        );
        const config = meetingsConfigSchema.parse({
            version: 2,
            global: { language: "de" },
            languages: {
                de: {
                    ocr: ["de-DE"],
                    render: { unclearLabel: "unklar", readAloudLabel: "liest aus", lineLabel: "Z." },
                },
            },
        });
        expect(languageSettings(config).render.lineLabel).toBe("Z.");
    });

    test("a change that would break the config is refused and nothing is written", async () => {
        const config = store();
        await config.putDictionaryEntry({ kind: "global" }, { type: "fix", value: "UVČ", substitution: "UIčko" });

        await expect(
            config.putDictionaryEntry({ kind: "global" }, { type: "abbr", value: "MOO", substitution: "Moje Oddělení" })
        ).rejects.toThrow('the substitution must contain "MOO" itself');
        await expect(
            config.putDictionaryEntry({ kind: "global" }, { type: "abbr", value: "MOO", substitution: "Moje Oddělení" })
        ).rejects.toThrow("The change would make the meetings config invalid, so nothing was written");
        expect((await config.read()).global.dictionary.entries).toEqual([
            { type: "fix", value: "UVČ", substitution: "UIčko" },
        ]);
    });

    test("a renamed dictionary entry replaces the old one in one write, and a refused one keeps the old", async () => {
        const config = store();
        const scope = { kind: "project", project: "work" } as const;
        await config.addProject("work");
        await config.putDictionaryEntries(scope, [
            { type: "fix", value: "Viky", substitution: "wiki" },
            { type: "abbr", value: "NWD", substitution: "NWD (Northwind)" },
        ]);

        await expect(
            config.replaceDictionaryEntry(scope, "NWD", { type: "abbr", value: "MOP", substitution: "MOPsuffix" })
        ).rejects.toThrow('the substitution must contain "MOP" itself');
        expect((await config.read()).projects.work?.dictionary?.entries.map((entry) => entry.value)).toEqual([
            "Viky",
            "NWD",
        ]);

        const read = await config.replaceDictionaryEntry(scope, "NWD", {
            type: "abbr",
            value: "HBR",
            substitution: "HBR (Harbor)",
        });
        expect(read.projects.work?.dictionary?.entries).toEqual([
            { type: "fix", value: "Viky", substitution: "wiki" },
            { type: "abbr", value: "HBR", substitution: "HBR (Harbor)" },
        ]);
    });

    test("an Undo's restore puts the entry back only while nobody made it again in that level", async () => {
        const config = store();
        const scope = { kind: "project", project: "work" } as const;
        await config.addProject("work");

        await config.putDictionaryEntry(
            scope,
            { type: "fix", value: "Viky", substitution: "wiki" },
            { ifAbsent: true }
        );
        await expect(
            config.putDictionaryEntry(scope, { type: "fix", value: "Viky", substitution: "Wiki" }, { ifAbsent: true })
        ).rejects.toMatchObject({ code: "dictionary-exists" });
        const read = await config.read();
        expect(read.projects.work?.dictionary?.entries).toEqual([{ type: "fix", value: "Viky", substitution: "wiki" }]);
        expect(read.global.dictionary.entries).toEqual([]);
    });

    test("a project gets its dictionary and its expansion; the merged dictionary takes the project's", async () => {
        const config = store();
        expect(await config.addProject("work")).toBe(true);
        expect(await config.addProject("work")).toBe(false);
        await config.putDictionaryEntry(
            { kind: "project", project: "work" },
            {
                type: "abbr",
                value: "MOP",
                substitution: "MOP (Obchodní partner podnikatel)",
            }
        );
        const read = await config.setAbbrExpansion({ kind: "project", project: "work" }, "first");

        expect(resolveDictionary(read, { project: "work" }).abbrExpansion).toBe("first");
        expect(resolveDictionary(read).abbrExpansion).toBe("every");
        expect(
            resolveDictionary(read, { project: "work", meeting: { abbrExpansion: "off", entries: [] } }).abbrExpansion
        ).toBe("off");
    });

    test("projects match by a source's folder, calendar name or a title word", () => {
        const config = meetingsConfigSchema.parse({
            projects: {
                work: { match: { wisprflow: { folders: ["Work"] }, title: { words: ["Wiki"] } } },
                side: { match: { calendar: { calendars: ["Side"] } } },
                bare: {},
            },
        });

        expect(matchProjects(config, { source: { id: "wisprflow", folders: ["work"] } })).toEqual(["work"]);
        expect(matchProjects(config, { title: "Změny ve wiki" })).toEqual(["work"]);
        expect(matchProjects(config, { calendar: "Side" })).toEqual(["side"]);
        expect(matchProjects(config, { title: "Lunch" })).toEqual([]);
    });
});

describe("a GENESIS_TOOLS_HOME one level too deep", () => {
    test("no meeting says where the records are and what to set", async () => {
        const home = join(mkdtempSync(join(tmpdir(), "gt-layout-")), ".genesis-tools");
        mkdirSync(join(home, "meetings", "2026-11-02_15-00-planning"), { recursive: true });
        writeFileSync(join(home, "meetings", "2026-11-02_15-00-planning", "meeting.json"), "{}");

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const records = new MeetingStore();

            expect(records.layoutHint()).toContain(`set it to ${dirname(home)}`);
            expect(() => records.resolve("last-week")).toThrow(`the records are in ${join(home, "meetings")}`);
        });
    });

    test("the usual layout gives no hint", () => {
        expect(new MeetingStore().layoutHint()).toBeUndefined();
    });
});

describe("meeting records", () => {
    test("preserved source-audio metadata survives creation, reopening and unrelated edits", async () => {
        stores += 1;
        const store = new MeetingStore(new Storage(`meetings-source-audio-${stores}`));
        const audio = {
            sources: {
                wisprflow: {
                    sourceMeetingId: "source-one",
                    path: "/private/fixture/source-audio/one.ogg",
                    sha256: "a".repeat(64),
                    bytes: 18,
                    savedAt: "2026-11-13T00:00:00.000Z",
                },
            },
        };
        const fields = {
            title: "Planning",
            start: "2026-11-12T14:00:00.000Z",
            createdBy: "new" as const,
            sources: { wisprflow: { meetingId: "source-one" } },
            audio,
        };
        const created = await store.create(fields, { command: "test", change: "preserved audio" });
        const reopened = new MeetingStore(store.storage);
        expect(reopened.read(created.id)).toHaveProperty("audio", audio);
        expect(SafeJSON.parse(fs.readFileSync(store.path(created.id), "utf8"))).toHaveProperty("audio", audio);
        await reopened.update(created.id, { command: "test", change: "rename" }, (record) => {
            record.title = "Planning again";
        });
        expect(new MeetingStore(store.storage).read(created.id)).toHaveProperty("audio", audio);
        expect(new MeetingStore(store.storage).read(created.id)?.sources).toEqual(fields.sources);
    });

    test("a read counts each voice of a doubled several-voices name once", async () => {
        stores += 1;
        const store = new MeetingStore(new Storage(`meetings-joined-voices-${stores}`));
        const created = await store.create(
            { title: "Planning", start: "2026-11-12T14:00:00.000Z", createdBy: "new" as const },
            { command: "test", change: "create" }
        );
        const doubled = "Alice Example + Bob Example + Alice Example + Bob Example";
        const raw = SafeJSON.parse(fs.readFileSync(store.path(created.id), "utf8"));
        raw.items = [
            {
                id: "i1",
                kind: "speaker-range",
                status: "confirmed",
                label: "Speaker 1",
                fromSec: 0,
                toSec: 0,
                speaker: doubled,
                voices: ["Alice Example", "Bob Example", "Alice Example + Bob Example"],
                rules: [],
                suggestedAt: "2026-11-12T14:00:00.000Z",
            },
            {
                id: "i2",
                kind: "question",
                status: "confirmed",
                about: "speaker",
                fromSec: 0,
                toSec: 5,
                question: "Who speaks?",
                choices: ["Alice Example", "Bob Example"],
                decides: ["i1"],
                answer: doubled,
                rules: [],
                suggestedAt: "2026-11-12T14:00:00.000Z",
            },
        ];
        fs.writeFileSync(store.path(created.id), SafeJSON.stringify(raw));

        const items = new MeetingStore(store.storage).read(created.id)?.items;
        expect(items?.[0]).toMatchObject({
            speaker: "Alice Example + Bob Example",
            voices: ["Alice Example", "Bob Example"],
        });
        expect(items?.[1]).toMatchObject({ answer: "Alice Example + Bob Example" });
    });

    test("preserved source-audio metadata validates its source identity, digest and size", () => {
        const base = {
            id: "fixture",
            title: "Planning",
            start: "2026-11-12T14:00:00.000Z",
            createdAt: "2026-11-12T14:00:00.000Z",
            createdBy: "new",
        };
        expect(meetingRecordSchema.parse(base)).not.toHaveProperty("audio");
        const held = {
            sourceMeetingId: "source-one",
            path: "/private/fixture/source-audio/one.ogg",
            sha256: "a".repeat(64),
            bytes: 18,
            savedAt: "2026-11-13T00:00:00.000Z",
        };
        for (const invalid of [{ sha256: "not-a-digest" }, { bytes: -1 }, { sourceMeetingId: "" }]) {
            expect(
                meetingRecordSchema.safeParse({ ...base, audio: { sources: { wisprflow: { ...held, ...invalid } } } })
                    .success
            ).toBe(false);
        }
    });

    test("creation publishes its record only after companion files are prepared", async () => {
        const meetings = records();
        const order: string[] = [];
        let folder = "";
        const created = await meetings.createWithFiles({
            fields: { title: "Planning", start: "2026-11-05T11:00:00.000Z", createdBy: "new" },
            change: { command: "test", change: "prepared creation" },
            beside: {
                write(record) {
                    folder = meetings.folder(record.id);
                    expect(new MeetingStore(meetings.storage).read(record.id)).toBeUndefined();
                    expect(new MeetingStore(meetings.storage).list()).toEqual([]);
                    writeFileSync(join(folder, "capture.txt"), "prepared bytes");
                    order.push("files");
                },
                undo() {
                    throw new Error("A successful create must not roll back");
                },
                saved(record) {
                    expect(new MeetingStore(meetings.storage).read(record.id)?.title).toBe("Planning");
                    order.push("published");
                },
            },
        });
        expect(order).toEqual(["files", "published"]);
        expect(fs.readFileSync(join(folder, "capture.txt"), "utf8")).toBe("prepared bytes");
        expect(new MeetingStore(meetings.storage).read(created.id)?.history).toEqual(created.history);
        expect(created.history).toHaveLength(1);
        expect(created.history[0]?.change).toBe("prepared creation");
    });

    test("a speaker renamed back to its own label loses the rename", async () => {
        const meetings = new MeetingStore(new Storage(`meetings-rename-${process.pid}`));
        const created = await meetings.create(
            { title: "Harbor sync", start: "2026-11-05T11:00:00.000Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );

        await meetings.renameSpeaker(created.id, "S1", "Alice Example");
        expect(meetings.read(created.id)?.speakers.labels).toEqual({ S1: "Alice Example" });
        const reset = await meetings.renameSpeaker(created.id, "S1", " S1 ");
        expect(reset.speakers.labels).toEqual({});
    });

    function records(): MeetingStore {
        stores += 1;
        return new MeetingStore(new Storage(`meetings-test-${stores}`));
    }

    test("a saved edit makes legacy interrupted spans readable by older builds", async () => {
        const store = records();
        const created = await store.create(
            { title: "Recovered recorder", start: "2026-11-05T11:00:00.000Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const span = { from: created.start, to: created.start, stopReason: "interrupted" };
        fs.writeFileSync(
            store.path(created.id),
            SafeJSON.stringify({
                ...created,
                recording: {
                    stopReason: "interrupted",
                    spans: [span],
                    displaySpans: [{ ...span, displayId: 1 }],
                },
            })
        );
        await store.update(created.id, { command: "set", change: "title" }, (record) => {
            record.title = "Recovered meeting";
        });
        const legacyReason = z.enum(["requested", "paused", "failed", "error"]);
        const legacy = z.object({
            recording: z.object({
                stopReason: legacyReason,
                spans: z.array(z.object({ stopReason: legacyReason })),
                displaySpans: z.array(z.object({ stopReason: legacyReason, displayId: z.number() })),
            }),
        });
        expect(legacy.parse(SafeJSON.parse(fs.readFileSync(store.path(created.id), "utf8"))).recording).toEqual({
            stopReason: "error",
            spans: [{ stopReason: "error" }],
            displaySpans: [{ stopReason: "error", displayId: 1 }],
        });
        const saved = new MeetingStore(store.storage).read(created.id)!;
        expect(saved.recording?.interrupted).toBe(true);
        expect(saved.recording?.spans?.[0]).toMatchObject({ stopReason: "error", interrupted: true });
        expect(saved.recording?.displaySpans?.[0]).toMatchObject({ stopReason: "error", interrupted: true });
    });

    test("future recording stop reasons stay readable and survive a saved edit", async () => {
        const store = records();
        const created = await store.create(
            { title: "Future recorder", start: "2026-11-05T11:00:00.000Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const recording = {
            stopReason: "future-stop",
            spans: [
                { from: created.start, to: created.start, stopReason: "future-span", futureDetail: { keep: true } },
            ],
        };
        fs.writeFileSync(store.path(created.id), SafeJSON.stringify({ ...created, recording }));
        expect(new MeetingStore(store.storage).read(created.id)?.recording).toMatchObject(recording);
        await store.update(created.id, { command: "set", change: "title" }, (record) => {
            record.title = "Edited future recorder";
        });
        expect(new MeetingStore(store.storage).read(created.id)?.recording).toMatchObject(recording);
    });

    test("the id is the local start and a whole-word title slug; a second one gets -2", async () => {
        const store = records();
        const start = new Date(2026, 10, 2, 15, 0).toISOString();
        const first = await store.create(
            { title: "Změny ve wiki", start, createdBy: "new" },
            { command: "new", change: "x" }
        );
        const second = await store.create(
            { title: "Změny ve wiki", start, createdBy: "new" },
            { command: "new", change: "x" }
        );

        expect(first.id).toBe("2026-11-02_15-00-zmeny-ve-wiki");
        expect(second.id).toBe("2026-11-02_15-00-zmeny-ve-wiki-2");
        expect(titleSlug("Změny ve wiki a zadání - konzultace nad změnani")).toBe(
            "zmeny-ve-wiki-a-zadani-konzultace-nad"
        );
    });

    test("a meeting is found by id, prefix, last or source reference; an ambiguous prefix throws", async () => {
        const store = records();
        const older = await store.create(
            {
                title: "Planning",
                start: "2026-11-01T09:00:00.000Z",
                createdBy: "new",
                sources: { wisprflow: { meetingId: "1a2b3c4d-aaaa" } },
            },
            { command: "new", change: "x" }
        );
        const newer = await store.create(
            { title: "Planning", start: "2026-11-02T09:00:00.000Z", createdBy: "new" },
            { command: "new", change: "x" }
        );

        expect(store.resolve("last")?.id).toBe(newer.id);
        expect(store.resolve(older.id)?.id).toBe(older.id);
        expect(store.resolve("wisprflow:1a2b3c4d")?.id).toBe(older.id);
        expect(store.resolve("wisprflow:ffff")).toBeUndefined();
        expect(() => store.resolve("2026-11")).toThrow("fits 2 meetings");
    });

    test("resolve reads an exact id alone, and lists the store for anything else", async () => {
        const store = records();
        const created = await store.create(
            { title: "Planning", start: "2026-11-01T09:00:00.000Z", createdBy: "new" },
            { command: "new", change: "x" }
        );
        const listed = spyOn(store, "listBounded");

        expect(store.resolve(created.id)?.id).toBe(created.id);
        expect(listed).not.toHaveBeenCalled();
        expect(store.resolve(created.id.slice(0, 10))?.id).toBe(created.id);
        expect(store.resolve(`../${basename(store.root)}/${created.id}`)).toBeUndefined();
        expect(listed).toHaveBeenCalledTimes(2);
    });

    test("an update appends one history line, and an invalid change writes nothing", async () => {
        const store = records();
        const record = await store.create(
            { title: "Review", start: "2026-11-02T09:00:00.000Z", createdBy: "new" },
            { command: "new", change: "created" }
        );
        await store.update(record.id, { command: "context add", change: "note" }, (current) => {
            current.context.push({
                id: nextId("c", current.context),
                kind: "note",
                ref: "Agreed",
                addedAt: "2026-11-02T10:00:00.000Z",
                addedBy: "user",
            });
        });

        await expect(
            store.update(record.id, { command: "set", change: "bad" }, (current) => {
                current.project = "not a name!";
            })
        ).rejects.toThrow();

        const read = store.read(record.id)!;
        expect(read.context.map((entry) => entry.id)).toEqual(["c1"]);
        expect(read.project).toBeUndefined();
        expect(read.history.map((entry) => entry.command)).toEqual(["new", "context add"]);
    });

    test("only MEETING_UNCHANGED skips a change: a mutate whose expression is false still saves", async () => {
        const store = records();
        const record = await store.create(
            {
                title: "Review",
                start: "2026-11-02T09:00:00.000Z",
                createdBy: "new",
                participants: [{ name: "Dana Example", self: true, from: ["user"] }],
            },
            { command: "new", change: "created" }
        );

        // An arrow body that is an assignment returns the assigned value: `false` here, which is no answer.
        await store.update(
            record.id,
            { command: "set", change: "not me" },
            (current) => (current.participants[0]!.self = false)
        );
        expect(store.read(record.id)?.participants[0]?.self).toBe(false);

        const unchanged = await store.update(record.id, { command: "set", change: "nothing" }, () => MEETING_UNCHANGED);
        expect(unchanged.history.map((entry) => entry.command)).toEqual(["new", "set"]);
        expect(store.read(record.id)?.history.map((entry) => entry.command)).toEqual(["new", "set"]);
    });

    test("files beside a record are taken back when the record is not saved, and written after it when it is", async () => {
        const store = records();
        const record = await store.create(
            { title: "Review", start: "2026-11-02T09:00:00.000Z", createdBy: "new" },
            { command: "new", change: "created" }
        );
        const calls: string[] = [];
        const beside = {
            write: () => calls.push("write"),
            undo: () => calls.push("undo"),
            saved: () => calls.push("saved"),
        };
        const write = spyOn(atomicFile, "atomicWriteFileSync").mockImplementationOnce(() => {
            throw new Error("ENOSPC: no space left on device");
        });

        try {
            await expect(
                store.update(
                    record.id,
                    { command: "set", change: "labels" },
                    (current) => {
                        current.labels = ["demo"];
                    },
                    beside
                )
            ).rejects.toThrow("ENOSPC");
            expect(calls).toEqual(["write", "undo"]);
            expect(store.read(record.id)?.labels).toEqual([]);

            calls.length = 0;
            await store.update(
                record.id,
                { command: "set", change: "labels" },
                (current) => {
                    current.labels = ["demo"];
                },
                beside
            );
            expect(calls).toEqual(["write", "saved"]);
            expect(store.read(record.id)?.labels).toEqual(["demo"]);
        } finally {
            write.mockRestore();
        }
    });

    test("a decision a newer build wrote, with an actor kind and an action this build does not know, still loads", async () => {
        const store = records();
        const record = await store.create(
            { title: "Review", start: "2026-11-02T09:00:00.000Z", createdBy: "new" },
            { command: "new", change: "created" }
        );
        const raw = SafeJSON.parse(fs.readFileSync(store.path(record.id), "utf8"), { strict: true });
        raw.items = [
            {
                id: "i1",
                kind: "term",
                heard: "dana",
                proposed: "Dana",
                status: "confirmed",
                suggestedAt: "2026-11-02T09:10:00.000Z",
                decidedAt: "2026-11-02T09:20:00.000Z",
                decision: {
                    token: "t-future",
                    previous: { status: "suggested" },
                    actor: { kind: "person", name: "Dana Example" },
                    entry: { action: "regroup", reason: "her voice" },
                },
            },
        ];
        writeFileSync(store.path(record.id), SafeJSON.stringify(raw, null, 2));

        const decision = store.read(record.id)?.items[0]?.decision;
        expect(decision?.actor).toEqual({ kind: "unknown" });
        expect(decision?.entry).toEqual({ action: "unknown", reason: "her voice" });
        expect(decision?.token).toBe("t-future");
    });
});

describe("alignSegments", () => {
    /** Turns of 4 s without a period, so no second offset fits as well. */
    const onMic = (i: number) => {
        const mixed = Math.imul(i + 1, 374761393);
        return (Math.imul(mixed ^ (mixed >>> 13), 1274126177) >>> 16) % 5 < 2;
    };
    const turns = Array.from({ length: 600 }, (_, i) => ({
        startSec: i * 4,
        endSec: i * 4 + 4,
        channel: onMic(i) ? "mic" : "system",
    }));
    const sound = (side: "left" | "right" = "left") => {
        const loud = new Float32Array(24_000).fill(10);
        const other = new Float32Array(24_000).fill(10);
        for (const { startSec, endSec, channel } of turns) {
            (channel === "mic" ? loud : other).fill(500, startSec * 10, endSec * 10);
        }

        return side === "left" ? { left: loud, right: other } : { left: other, right: loud };
    };
    type Turn = (typeof turns)[number];
    const early = (sec: number, when: (turn: Turn) => boolean) =>
        turns.map((turn) =>
            when(turn) ? { ...turn, startSec: turn.startSec - sec, endSec: turn.endSec - sec } : { ...turn }
        );

    test("segments that run 14 s early from the middle on go back to the clock of the sound", () => {
        const saved = early(14, (turn) => turn.startSec >= 1200);
        const { segments, shifts } = alignSegments(saved, sound(), "left-mic");
        expect(shifts).toHaveLength(1);
        expect(shifts[0]).toMatchObject({ channel: "both", shiftSec: 14, agreementAfter: 1 });
        expect(Math.abs(shifts[0]!.fromSec - 1186)).toBeLessThan(40);
        expect(segments.slice(320)).toEqual(turns.slice(320));
        expect(segments.slice(0, 290)).toEqual(turns.slice(0, 290));
    });

    test("one channel that left its clock moves alone, and the other keeps its times", () => {
        const saved = early(24, (turn) => turn.channel === "mic" && turn.startSec >= 300);
        const { segments, shifts } = alignSegments(saved, sound("right"), "right-mic");
        expect(shifts).toMatchObject([{ channel: "mic", shiftSec: 24 }]);
        expect(segments.filter((turn) => turn.channel === "system")).toEqual(
            turns.filter((turn) => turn.channel === "system")
        );
        expect(segments.slice(100)).toEqual(turns.slice(100));
    });

    /** Each piece of sound that never reached the recorder's recognizer: 48 s in all, between 996 s and 1400 s. */
    const lostPieces = [
        [996, 1000],
        [1052, 1060],
        [1096, 1100],
        [1168, 1180],
        [1232, 1240],
        [1292, 1300],
        [1396, 1400],
    ] as const;
    const reached = turns.filter(({ startSec }) => !lostPieces.some(([from, to]) => startSec >= from && startSec < to));
    /** The recorder counts only the sound that reached the recognizer. */
    const losing = reached.map((turn) => {
        const lost = lostPieces.reduce((sum, [from, to]) => (turn.startSec >= to ? sum + to - from : sum), 0);
        return { ...turn, startSec: turn.startSec - lost, endSec: turn.endSec - lost };
    });

    test("while the recorder loses sound piece by piece, each segment moves by what was lost until then", () => {
        const short = { startSec: 2399.5 - 48, endSec: 2399.9 - 48, channel: "mic" };
        const { segments, shifts } = alignSegments([...losing, short], sound(), "left-mic");
        expect(shifts).toMatchObject([{ channel: "both", shiftSec: 0 }, { channel: "both" }]);
        expect(shifts[0]!.toShiftSec).toBe(shifts[1]!.shiftSec);
        expect(Math.abs(shifts[1]!.shiftSec - 48)).toBeLessThanOrEqual(1);
        const errors = reached.map((turn, i) => Math.abs(segments[i]!.startSec - turn.startSec));
        expect(Math.max(...errors)).toBeLessThan(8);
        const starts = segments.map((turn) => turn.startSec);
        expect(starts).toEqual(starts.toSorted((a, b) => a - b));
        // A segment too short to check moves with the ones before it, so the end of the speech is right too.
        expect(Math.abs(segments.at(-1)!.endSec - 2399.9)).toBeLessThanOrEqual(1);
    });

    test("between two certain offsets, tags that no growing offset explains stay as saved", () => {
        const wrong = losing.map((turn, i) =>
            turn.startSec >= 1000 && turn.startSec < 1350
                ? { ...turn, channel: (i * 7919) % 13 < 6 ? "mic" : "system" }
                : turn
        );
        const { segments, shifts } = alignSegments(wrong, sound(), "left-mic");
        expect(shifts).toHaveLength(1);
        expect(shifts[0]!.toShiftSec).toBeUndefined();
        expect(segments.slice(260, 330)).toEqual(wrong.slice(260, 330));
    });

    test("without a certain offset the segments stay the same array", () => {
        const right = early(0, () => false);
        expect(alignSegments(right, sound(), "left-mic").segments).toBe(right);
        const lagging = early(1.5, () => true);
        expect(alignSegments(lagging, sound(), "left-mic").segments).toBe(lagging);
        const shifted = early(14, () => true);
        expect(alignSegments(shifted, sound(), "unknown").segments).toBe(shifted);
        // Tags that no offset explains, as while the clock slides.
        const wrong = turns.map((turn, i) => ({ ...turn, channel: (i * 7919) % 13 < 6 ? "mic" : "system" }));
        expect(alignSegments(wrong, sound(), "left-mic").segments).toBe(wrong);
        // One side talks alone for the whole time but a few turns: many offsets fit, so none is certain.
        const alone = { left: new Float32Array(24_000).fill(500), right: new Float32Array(24_000).fill(10) };
        const few = turns.map((turn, i) => ({ ...turn, channel: i % 6 ? "mic" : "system" }));
        expect(alignSegments(few, alone, "left-mic").segments).toBe(few);
        expect(alignSegments([], sound(), "left-mic").shifts).toEqual([]);
    });
});

describe("quiet microphone", () => {
    /** Speech, loud and soft in turn, in stretches of `[seconds, micDb, system]`; the spans it gave. */
    async function spans(...stretches: Array<[number, number, number | null, "zero pauses"?]>) {
        const { QuietMicrophone } = await import("./quiet-microphone");
        const quiet = new QuietMicrophone();
        const found = [];
        let block = 0;

        for (const [seconds, db, system, pauses] of stretches) {
            for (let index = 0; index < seconds * 10; index++, block++) {
                const mic = pauses && index % 5 >= 3 ? 0 : 10 ** ((index % 10 < 5 ? db : db - 30) / 20);
                found.push(quiet.observe({ atMs: block * 100, mic, system, input: "Mac", output: null }));
            }
        }

        return [...found, quiet.end()].filter((span) => span !== undefined);
    }

    test("an unmeasured call sound is no silent call, and a measured silence is one", async () => {
        expect(await spans([240, -20, 0], [180, -45, null])).toEqual([]);
        expect((await spans([240, -20, 0], [180, -45, 0])).length).toBeGreaterThan(0);
    });

    test("a level of 0 is measured silence, so a window of speech with silent pauses still counts", async () => {
        expect((await spans([240, -20, 0], [180, -45, 0, "zero pauses"])).length).toBeGreaterThan(0);
    });

    test("the loud speech before a quiet stretch does not count as an interruption of it", async () => {
        const found = await spans([240, -20, 0], [30, -45, 0], [5, -20, 0], [145, -45, 0]);
        expect(found[0]?.from).toBe(new Date(240_000).toISOString());
    });
});

describe("calibrateChannels", () => {
    test("live stereo levels use dBFS, RMS share and the last minute of source calibration", async () => {
        const { MeetingLevels } = await import("./levels");
        const levels = new MeetingLevels();
        for (let i = 0; i < 600; i++) {
            levels.observe({
                atMs: i * 100,
                mic: i < 300 ? 0.5 : 0.125,
                system: i < 300 ? 0.125 : 0.5,
                input: "Desk mic",
                output: "Headphones",
            });
        }
        const row = levels.snapshot(59_900);
        expect(row.mic.dbfs).toBeCloseTo(-18.062, 2);
        expect(row.system.dbfs).toBeCloseTo(-6.021, 2);
        expect(row.micShare).toBeCloseTo(0.2);
        expect(row.calibration.layout).toBe("left-mic");
        expect(row.voiceMicShare).toBeCloseTo(0.8);
        levels.observe({ atMs: 120_000, mic: 0, system: 0, input: "Desk mic", output: "Headphones" });
        const quiet = levels.snapshot(120_000);
        expect(quiet.mic).toMatchObject({ sampled: true, dbfs: null });
        expect(quiet.micShare).toBeNull();
        expect(quiet.calibration.layout).toBe("unknown");
        expect(levels.snapshot(125_000).mic.sampled).toBe(false);
    });
    test("a short guided test of 8 s speech and 8 s playback verifies the layout", async () => {
        const { MeetingLevels } = await import("./levels");
        const levels = new MeetingLevels();
        for (let i = 0; i < 160; i++) {
            const speaking = i < 80;
            levels.observe({
                atMs: i * 100,
                mic: speaking ? 0.5 : 0.05,
                system: speaking ? 0.05 : 0.5,
                input: "Desk mic",
                output: "Headphones",
            });
        }
        const row = levels.snapshot(15_900);
        expect(row.calibration.layout).toBe("left-mic");
        expect(row.voiceMicShare).toBeGreaterThan(0.8);
    });
    // 30 mic segments (2 s each) then 30 call segments, 10 blocks per second.
    const segments = Array.from({ length: 60 }, (_, index) => ({
        startSec: index * 2,
        endSec: index * 2 + 2,
        channel: index < 30 ? "mic" : "system",
    }));
    const energyOf = (micSide: "left" | "right" | "both", bleed = 5) => {
        const left = new Float32Array(1200);
        const right = new Float32Array(1200);

        for (let block = 0; block < 1200; block += 1) {
            const mic = block < 600;
            const loudLeft = micSide === "both" || (micSide === "left") === mic;
            const loudRight = micSide === "both" || (micSide === "right") === mic;
            left[block] = loudLeft ? 500 : mic ? 5 : bleed;
            right[block] = loudRight ? 500 : mic ? 5 : bleed;
        }

        return { left, right };
    };

    test("one stretch is calibrated on its own blocks and the tags inside it, in its own time", () => {
        // The first 60 s hold only the microphone tags: one-sided, no call tag to compare with.
        expect(calibrateRange(energyOf("left"), segments, { fromSec: 0, toSec: 60 })).toMatchObject({
            layout: "unknown",
            micMedian: 0.99,
            segments: { mic: 30, system: 0 },
        });
        // A joined piece like that takes the order its source declares.
        const declared = { sourceLayout: "left-mic" } as const;
        expect(calibrateRange(energyOf("left"), segments, { fromSec: 0, toSec: 60 }, declared).layout).toBe("left-mic");
        expect(calibrateRange(energyOf("right"), segments, { fromSec: 0, toSec: 60 }, declared).layout).toBe("unknown");
        expect(calibrateRange(energyOf("left"), segments, { fromSec: 0, toSec: Infinity }).layout).toBe("left-mic");
        expect(calibrateRange(energyOf("left"), segments, { fromSec: 60, toSec: 120 }).segments).toEqual({
            mic: 0,
            system: 30,
        });
    });

    test("a stretch that starts inside a block reads each tag on the blocks the tag covers", () => {
        const left = new Float32Array(620).fill(0);
        const right = new Float32Array(620).fill(500);
        const tags = Array.from({ length: 20 }, (_, index) => {
            const startSec = 0.5 + index * 3;
            left.fill(450, startSec * 10, startSec * 10 + 15);
            right.fill(50, startSec * 10, startSec * 10 + 15);
            return { startSec, endSec: startSec + 1.5, channel: "mic" };
        });
        const read = (fromSec: number) =>
            calibrateRange({ left, right }, tags, { fromSec, toSec: 62 }, { sourceLayout: "left-mic" });
        expect(read(0.25)).toMatchObject({ layout: "left-mic", micMedian: 0.9 });
        expect(read(0)).toMatchObject({ layout: "left-mic", micMedian: 0.9 });
    });

    test("the side the tagged microphone segments are loud on is the microphone", () => {
        expect(calibrateChannels(energyOf("left"), segments).layout).toBe("left-mic");
        expect(calibrateChannels(energyOf("right"), segments).layout).toBe("right-mic");
        expect(micShare(energyOf("right"), "right-mic", 0, 2)).toBeCloseTo(0.99, 2);
    });

    test("the call can bleed onto the microphone while the two tagged distributions still separate", () => {
        // The call at a third of its loudness on the microphone's side: the call segments' left share is 0.25.
        expect(calibrateChannels(energyOf("left", 167), segments)).toMatchObject({
            layout: "left-mic",
            systemMedian: 0.25,
        });
        expect(calibrateChannels(energyOf("right", 167), segments).layout).toBe("right-mic");
        expect(calibrateChannels(energyOf("left", 400), segments).layout).toBe("left-mic");
    });

    function taggedShares(mic: number, system: number) {
        const left = new Float32Array(1200).fill(1000 * mic, 0, 600).fill(1000 * system, 600);
        return { left, right: left.map((rms) => 1000 - rms) };
    }

    test("mic 0.55 and call 0.10 identify the channel in either order", () => {
        expect(calibrateChannels(taggedShares(0.55, 0.1), segments)).toMatchObject({
            layout: "left-mic",
            micMedian: 0.55,
            systemMedian: 0.1,
        });
        expect(calibrateChannels(taggedShares(0.45, 0.9), segments).layout).toBe("right-mic");
        expect(calibrateChannels(taggedShares(0.55, 0.1), segments, { minSeparation: 0.5 }).layout).toBe("unknown");
    });

    test("mic 0.50 and call 0.45 stay unknown until their measured gap meets the configured minimum", () => {
        const energy = taggedShares(0.5, 0.45);
        expect(calibrateChannels(energy, segments, { sourceLayout: "left-mic" }).layout).toBe("unknown");
        expect(calibrateChannels(energy, segments, { minSeparation: 0.04 }).layout).toBe("left-mic");
        expect(calibrateChannels(energyOf("both"), segments, { minSeparation: 0 }).layout).toBe("unknown");
    });

    test("duplicate and overlapping same-source tags cannot inflate the independent vote count", () => {
        const tags = Array.from({ length: 24 }, (_, i) => [
            { startSec: i % 2, endSec: (i % 2) + 2, channel: "mic" },
            { startSec: 60 + (i % 2), endSec: 62 + (i % 2), channel: "system" },
        ]).flat();
        expect(calibrateChannels(energyOf("left"), tags.reverse())).toMatchObject({
            layout: "unknown",
            segments: { mic: 1, system: 1 },
        });
    });

    test("a block tagged simultaneously as mic and call cannot vote for either channel", () => {
        // In each 8 s exchange the remote voice interrupts at 2 s, while the mic tag continues until 5 s.
        const tagged = Array.from({ length: 24 }, (_, i) => [
            { startSec: 8 * i, endSec: 8 * i + 5, channel: "mic" },
            { startSec: 8 * i + 2, endSec: 8 * i + 8, channel: "system" },
        ]).flat();
        const left = Float32Array.from({ length: 24 * 80 }, (_, i) => (i % 80 < 20 ? 1000 : 100));
        const right = left.map((_, i) => (i % 80 < 20 ? 0 : 4000));
        expect(calibrateChannels({ left, right }, tagged)).toMatchObject({
            layout: "left-mic",
            micMedian: 1,
            systemMedian: 0.024,
            segments: { mic: 24, system: 24 },
        });
    });

    test("without tags, dominant windows verify the source channel order; one active side or mono cannot", () => {
        const energy = energyOf("left");
        for (const sourceLayout of ["left-mic", "right-mic"] as const) {
            expect(calibrateChannels(energy, [], { sourceLayout })).toMatchObject({
                layout: sourceLayout,
                segments: { mic: 0, system: 0 },
            });
            expect(calibrateChannels(energyOf("both"), [], { sourceLayout }).layout).toBe("unknown");
            expect(calibrateChannels({ ...energy, right: new Float32Array(1200) }, [], { sourceLayout }).layout).toBe(
                "unknown"
            );
        }
        expect(calibrateChannels(energy, []).layout).toBe("unknown");
    });

    /** `mic` microphone and `call` call passages of 5 s, each side loud on the channel its own share names. */
    function passages({
        mic,
        call,
        micLeft = 1,
        callLeft = 0,
    }: Record<"mic" | "call", number> & Partial<Record<"micLeft" | "callLeft", number>>) {
        const sides = [...Array<string>(mic).fill("mic"), ...Array<string>(call).fill("system")];
        const tags = sides.map((channel, i) => ({ startSec: 8 * i, endSec: 8 * i + 5, channel }));
        const share = (i: number) => (sides[Math.floor(i / 80)] === "mic" ? micLeft : callLeft);
        const left = Float32Array.from({ length: sides.length * 80 }, (_, i) => (i % 80 < 50 ? 1000 * share(i) : 1));
        const right = left.map((_, i) => (i % 80 < 50 ? 1000 * (1 - share(i)) : 1));
        return [{ left, right }, tags] as const;
    }

    test("one readable side on its declared channel keeps the declared order, and says why", () => {
        const left = { sourceLayout: "left-mic" } as const;
        const right = { sourceLayout: "right-mic" } as const;
        const micOnly = calibrateChannels(...passages({ mic: 40, call: 0 }), left);
        expect(micOnly).toMatchObject({ layout: "left-mic", segments: { mic: 40, system: 0 } });
        expect(micOnly.reason).toContain("declared channel order");
        expect(calibrateChannels(...passages({ mic: 40, call: 2 }), left).layout).toBe("left-mic");
        expect(calibrateChannels(...passages({ mic: 0, call: 40 }), left).layout).toBe("left-mic");
        expect(calibrateChannels(...passages({ mic: 0, call: 40, callLeft: 1 }), right).layout).toBe("right-mic");
        expect(calibrateChannels(...passages({ mic: 40, call: 2, micLeft: 0, callLeft: 1 }), right).layout).toBe(
            "right-mic"
        );
    });

    test("the order in which our own code wrote the channels needs no passage to prove it", () => {
        const short = passages({ mic: 1, call: 0 });
        expect(calibrateChannels(...short, { sourceLayout: "left-mic" }).layout).toBe("unknown");
        expect(calibrateChannels(...short, { writtenLayout: "left-mic" })).toMatchObject({
            layout: "left-mic",
            segments: { mic: 1, system: 0 },
            reason: "our own recording was written in this order",
        });
    });

    test("one side that is on the wrong channel, between the channels or too short leaves the order unknown", () => {
        const left = { sourceLayout: "left-mic" } as const;
        for (const side of [
            { mic: 40, call: 2, micLeft: 0, callLeft: 1 },
            { mic: 0, call: 40, callLeft: 1 },
            { mic: 40, call: 0, micLeft: 0.8 },
            { mic: 0, call: 40, callLeft: 0.2 },
            { mic: 19, call: 0 },
        ]) {
            expect(calibrateChannels(...passages(side), left).layout).toBe("unknown");
        }

        expect(calibrateChannels(...passages({ mic: 40, call: 0 })).layout).toBe("unknown");
        // Loud windows alone verify the order, and they cannot see that a readable side is on the other channel.
        const [energy, tags] = passages({ mic: 60, call: 60, micLeft: 0, callLeft: 1 });
        expect(calibrateChannels(energy, [], left).layout).toBe("left-mic");
        expect(calibrateChannels(energy, tags.slice(0, 60), left)).toMatchObject({
            layout: "unknown",
            reason: expect.stringContaining("does not lie on its declared channel"),
        });
        // Two readable sides decide by themselves, whatever the source declares.
        expect(calibrateChannels(...passages({ mic: 20, call: 20, micLeft: 0, callLeft: 1 }), left).layout).toBe(
            "right-mic"
        );
    });

    test("a mono recording, or too few tagged segments, leaves the layout unknown and the share out", () => {
        const mono = calibrateChannels(energyOf("both"), segments);
        expect(mono).toMatchObject({ layout: "unknown", micMedian: 0.5, systemMedian: 0.5 });
        expect(mono.reason).toContain("do not separate");
        expect(calibrateChannels(energyOf("left"), segments.slice(0, 40))).toMatchObject({
            layout: "unknown",
            segments: { mic: 30, system: 10 },
        });
        expect(micShare(energyOf("left"), "unknown", 0, 2)).toBeUndefined();
    });
});

/** The 44-byte header of a 2 kHz 16-bit stereo PCM WAV whose data chunk claims `frames` frames. */
function stereoWavHeader(frames: number): Buffer {
    const header = Buffer.alloc(44);
    const dataBytes = frames * 4;
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + dataBytes, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(2000, 24);
    header.writeUInt32LE(8000, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(dataBytes, 40);
    return header;
}

test.skipIf(!Bun.which("ffmpeg"))("concurrent energy builders publish complete stereo caches", async () => {
    const dir = new Storage("energy-concurrent-test").getBaseDir();
    mkdirSync(dir, { recursive: true });
    const audio = join(dir, "stereo.wav");
    const samples = 4000;
    const pcm = Buffer.alloc(samples * 4);
    for (let i = 0; i < samples; i += 1) {
        pcm.writeInt16LE(1000, i * 4);
        pcm.writeInt16LE(100, 2 + i * 4);
    }
    writeFileSync(audio, Buffer.concat([stereoWavHeader(samples), pcm]));
    const cache = join(dir, "energy.bin");
    const results = await Promise.all([channelEnergy(audio, cache), channelEnergy(audio, cache)]);
    for (const energy of results) {
        expect(energy?.left.length).toBe(20);
        expect(energy?.left[0]).toBeCloseTo(1000, 0);
        expect(energy?.right[0]).toBeCloseTo(100, 0);
    }
    expect(await channelEnergy(audio, cache)).toEqual(results[0]);
    expect(readdirSync(dir).sort()).toEqual(["energy.bin", "stereo.wav"]);
});

test("meeting allocation retries when another process reserves the selected directory", async () => {
    const store = new MeetingStore(new Storage("meeting-allocation-race"));
    const mkdir = fs.mkdirSync;
    let collided = false;
    const spy = spyOn(fs, "mkdirSync").mockImplementation((target, options) => {
        if (!collided && String(target).startsWith(`${store.root}/`)) {
            collided = true;
            mkdir(target, { recursive: true });
            writeFileSync(join(String(target), "meeting.json"), "other-process-record");
        }

        return mkdir(target, options);
    });

    try {
        const record = await store.create(
            { title: "Race", start: "2026-11-02T15:00:00Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        expect(collided).toBe(true);
        expect(record.id.endsWith("-2")).toBe(true);
        expect(fs.readFileSync(store.path(record.id.slice(0, -2)), "utf8")).toBe("other-process-record");
    } finally {
        spy.mockRestore();
    }
});

test("bounded meeting discovery skips old JSON and applies limits before read", () => {
    const records = new MeetingStore(new Storage(`bounded-meetings-${++stores}`));
    for (const id of ["2026-01-01_10-00-old", "2026-11-03_10-00-margin", "2026-11-05_10-00-new", "undated"]) {
        mkdirSync(records.folder(id), { recursive: true });
        writeFileSync(records.path(id), "{}");
    }
    const read = spyOn(records, "read").mockReturnValue(undefined);
    try {
        const result = records.listBounded({ since: new Date("2026-11-04T00:00:00Z") });
        expect(result.olderMeetings).toBe(1);
        expect(read.mock.calls.map(([id]) => id).sort()).toEqual([
            "2026-11-03_10-00-margin",
            "2026-11-05_10-00-new",
            "undated",
        ]);
        read.mockClear();
        records.listBounded({ limit: 0 });
        expect(read).not.toHaveBeenCalled();
    } finally {
        read.mockRestore();
    }
});
test("a positive discovery limit parses only that many recent records", async () => {
    const records = new MeetingStore(new Storage(`bounded-positive-${++stores}`));
    for (const day of [1, 2, 3]) {
        await records.create(
            { title: "Planning", start: `2026-11-0${day}T09:00:00.000Z`, createdBy: "new" },
            { command: "new", change: "fixture" }
        );
    }
    const read = spyOn(records, "read");
    try {
        const result = records.listBounded({ limit: 1 });
        expect(read).toHaveBeenCalledTimes(1);
        expect(result.records.map((record) => record.start)).toEqual(["2026-11-03T09:00:00.000Z"]);
    } finally {
        read.mockRestore();
    }
});

describe("two people in one name", () => {
    test("a whole title after the comma is no second person, a period alone is no title", () => {
        const known = ["Ann Example"];

        const titles = [
            "Ph.D.",
            "Ph. D.",
            "MD",
            "M.D.",
            "CSc.",
            "Jr",
            "DiS.",
            "Ph.D., MBA",
            "Ph.D. MBA",
            "M.Sc.",
            "Ing. arch.",
        ];
        for (const title of titles) {
            expect(joinsTwoPeople(`Ann Example, ${title}`, known)).toBe(false);
        }

        expect(joinsTwoPeople("Ann Example,J. Smith", known)).toBe(true);
        expect(joinsTwoPeople("Ann Example,Bea", known)).toBe(true);
    });
});

describe("isolated playback echo and speaker enrolment", () => {
    function noise(n: number, seed: number): Float32Array {
        let state = seed;
        return Float32Array.from({ length: n }, () => {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return (state / 4294967296 - 0.5) * 0.5;
        });
    }
    test("recovers a delayed call and preserves independent near-end speech", () => {
        const call = noise(4000, 11),
            local = noise(4000, 72);
        const echo = Float32Array.from(call, (_, i) => (call[i - 84] ?? 0) * 0.7);
        const measured = correlateEcho({ mic: echo, call, rate: 2000 });
        expect(measured.echoOfCall).toBeGreaterThan(0.99);
        expect(measured.lagMs).toBe(42);
        const captureOffset = correlateEcho({
            mic: Float32Array.from(call, (_, i) => (call[i + 84] ?? 0) * 0.7),
            call,
            rate: 2000,
        });
        expect(captureOffset.lagMs).toBe(-42);
        expect(captureOffset.echoOfCall).toBeGreaterThan(0.99);
        expect(measured.cleanMicShare).toBeLessThan(0.01);
        const mixed = correlateEcho({ mic: Float32Array.from(echo, (n, i) => n + local[i]!), call, rate: 2000 });
        expect(mixed.cleanMicRms).toBeGreaterThan(measured.cleanMicRms + 0.05);
        expect(correlateEcho({ mic: local, call, rate: 2000 }).echoOfCall).toBeLessThan(0.03);
        expect(
            correlateEcho({ mic: new Float32Array(4000), call: new Float32Array(4000), rate: 2000 }).cleanMicShare
        ).toBeUndefined();
    });
    // These four decode a real file with ffprobe and ffmpeg, which a runner without them (CI) lacks.
    test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
        "reopens a collected echo cache and rejects changed audio provenance",
        async () => {
            const root = mkdtempSync(join(tmpdir(), "echo-contract-"));
            const input = join(root, "stereo.wav"),
                cachePath = join(root, "echo.json");
            stereoWav(input);
            const before = fs.readFileSync(input);
            await collectEcho({ audioPath: input, cachePath, layout: "left-mic" });
            const reopened = await readEchoCache({ audioPath: input, cachePath, layout: "left-mic" });
            expect(echoForRange(reopened!, 0, 2)?.echoOfCall).toBeGreaterThan(0.99);
            expect(fs.readFileSync(input)).toEqual(before);
            expect(await readEchoCache({ audioPath: input, cachePath, layout: "right-mic" })).toBeUndefined();
            fs.utimesSync(input, new Date(), new Date(Date.now() + 3000));
            expect(await readEchoCache({ audioPath: input, cachePath, layout: "left-mic" })).toBeUndefined();
        }
    );
    test("finds an echo delay between the coarse search's steps", () => {
        const call = noise(4000, 11);
        for (const delay of [85, 86, 87]) {
            const mic = Float32Array.from(call, (_, i) => (call[i - delay] ?? 0) * 0.7);
            const measured = correlateEcho({ mic, call, rate: 2000 });
            expect([delay, measured.lagMs, measured.echoOfCall > 0.99]).toEqual([delay, delay / 2, true]);
        }
    });
    /** A 2 kHz stereo WAV: the left channel the call delayed by 84 samples, the right the call. */
    function stereoWav(path: string, options: { claimedFrames?: number } = {}): void {
        const call = noise(4000, 11),
            pcm = Buffer.alloc(4000 * 4),
            wav = stereoWavHeader(options.claimedFrames ?? 4000);
        for (let i = 0; i < call.length; i++) {
            pcm.writeInt16LE(Math.round((call[i - 84] ?? 0) * 0.7 * 32767), i * 4);
            pcm.writeInt16LE(Math.round(call[i]! * 32767), i * 4 + 2);
        }
        writeFileSync(path, Buffer.concat([wav, pcm]));
    }
    test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
        "a damaged echo cache is a miss that collection writes again",
        async () => {
            const root = mkdtempSync(join(tmpdir(), "echo-damaged-"));
            const input = join(root, "stereo.wav"),
                cachePath = join(root, "echo.json");
            stereoWav(input);
            writeFileSync(cachePath, '{ "version": 2, "blocks": [');

            expect(await readEchoCache({ audioPath: input, cachePath, layout: "left-mic" })).toBeUndefined();
            expect((await collectEcho({ audioPath: input, cachePath, layout: "left-mic" }))?.blocks).toHaveLength(2);
            expect(await readEchoCache({ audioPath: input, cachePath, layout: "left-mic" })).toBeDefined();
        }
    );
    test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
        "a recording longer than the bound gives its first part, so a run over it goes on",
        async () => {
            const root = mkdtempSync(join(tmpdir(), "echo-bound-"));
            const input = join(root, "long.wav"),
                cachePath = join(root, "echo.json");
            stereoWav(input);

            const cache = await collectEcho({ audioPath: input, cachePath, layout: "left-mic", maxSec: 1 });
            expect(cache?.blocks).toHaveLength(1);
            expect(echoForRange(cache!, 1, 2)).toBeUndefined();
            // An interval that crosses the cut is known only in part, so it has no estimate.
            expect(echoForRange(cache!, 0.5, 1.5)).toBeUndefined();
            expect(echoForRange(cache!, 0, 1)).toBeDefined();
            // A recording that was read whole is not cut: the last interval may end after its last sample.
            const whole = await collectEcho({
                audioPath: input,
                cachePath: join(root, "whole.json"),
                layout: "left-mic",
            });
            expect(whole?.cutAtSec).toBeUndefined();
            expect(echoForRange(whole!, 1, 2.3)).toBeDefined();
            expect(fs.readdirSync(root).filter((name) => name.endsWith(".s16"))).toEqual([]);
        }
    );
    test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
        "echo blocks keep the container clock: a delayed audio start is padded, as the energy pads it",
        async () => {
            const root = mkdtempSync(join(tmpdir(), "echo-clock-"));
            const input = join(root, "stereo.wav"),
                delayed = join(root, "delayed.mkv"),
                cachePath = join(root, "echo.json");
            stereoWav(input);
            // A picture from zero and the sound from one second: the container's clock starts with the picture.
            const mux = Bun.spawnSync(
                [
                    "ffmpeg",
                    "-nostdin",
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=c=black:s=16x16:r=1:d=3",
                    "-itsoffset",
                    "1",
                    "-i",
                    input,
                    "-map",
                    "0:v",
                    "-map",
                    "1:a",
                    "-c:v",
                    "ffv1",
                    "-c:a",
                    "pcm_s16le",
                    delayed,
                ],
                { stderr: "pipe", timeout: 30_000, env: process.env }
            );
            expect(mux.exitCode).toBe(0);

            const cache = await collectEcho({ audioPath: delayed, cachePath, layout: "left-mic" });
            expect(cache?.blocks).toHaveLength(3);
            expect(cache?.blocks[0]?.quality).not.toBe("linear-estimate");
            expect(echoForRange(cache!, 1, 3)?.echoOfCall).toBeGreaterThan(0.99);
        }
    );
    test("reopens confirmed enrolments and keeps ambiguous or incompatible voices unknown", () => {
        const file = join(mkdtempSync(join(tmpdir(), "voice-contract-")), "voices.json");
        saveVoiceSample(file, {
            person: "Alice",
            model: "fixture:v1",
            source: "fixture",
            channel: 1,
            fromSec: 1,
            toSec: 5,
            embedding: [1, 0],
            confirmed: true,
        });
        const reopened = readVoiceSamples(file);
        expect(reopened[0]?.confirmed).toBe(true);
        expect(scoreVoice({ model: "fixture:v1", embedding: [1, 0], samples: reopened }).person).toBe("Alice");
        expect(scoreVoice({ model: "fixture:v2", embedding: [1, 0], samples: reopened }).quality).toBe("unknown");
        expect(scoreVoice({ model: "fixture:v1", embedding: [0, 0], samples: reopened }).quality).toBe("unknown");
        expect(
            scoreVoice({
                model: "fixture:v1",
                embedding: [1, 0],
                samples: [...reopened, { ...reopened[0]!, person: "Bob" }],
            }).quality
        ).toBe("unknown");
    });
});

test("project person details are additive and survive a reopened config without inventing legacy roles", async () => {
    const config = store();
    await config.pairPeople({
        project: "shop",
        people: [{ name: "Alice" }],
        by: { kind: "manual", at: "2026-01-01T00:00:00Z", note: "a note is not a role" },
    });
    const before = await new MeetingsConfigStore(config.storage).read();
    expect(before.projects.shop?.match?.people[0]?.role).toBeUndefined();
    await config.setPersonDetails({ project: "shop", name: "Alice", role: "Engineer", aliases: ["Al"] });
    const read = await new MeetingsConfigStore(config.storage).read();
    expect(read.projects.shop?.match?.people[0]).toMatchObject({ name: "Alice", role: "Engineer", aliases: ["Al"] });
    const bytes = fs.readFileSync(config.path, "utf8");
    await new MeetingsConfigStore(config.storage).read();
    expect(fs.readFileSync(config.path, "utf8")).toBe(bytes);
});

describe("a later recording's old id after a join", () => {
    const later = "2026-11-01_10-11-later-fixture";
    const part = (record: string, offsetMs: number) => ({
        record,
        title: "Fixture",
        sourceId: "wisprflow",
        sourceMeetingId: `m-${record}`,
        zeroAt: new Date(Date.UTC(2026, 10, 1, 9) + offsetMs).toISOString(),
        offsetMs,
        endSec: 100,
    });

    /** A joined record that kept its first recording, and the later recording's folder with only its marker left. */
    async function joinedPair() {
        const store = new MeetingStore();
        const kept = await store.create(
            { title: "Joined fixture", start: "2026-11-01T09:00:00Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const joined = await store.update(kept.id, { command: "test", change: "join fixture" }, (current) => {
            current.version = JOINED_RECORD_VERSION;
            current.join = {
                version: 1,
                at: "2026-11-01T12:00:00Z",
                backup: "/backup",
                parts: [part(kept.id, 0), part(later, 654273)],
            };
        });
        mkdirSync(store.folder(later), { recursive: true });
        writeFileSync(join(store.folder(later), JOIN_PART_FILE), SafeJSON.stringify({ joinedInto: kept.id }));
        return { store, kept, joined };
    }

    test("the missing-meeting sentence names the joined record and its clock, and never resolves the old id", async () => {
        const { store, kept } = await joinedPair();
        const sentence = `"${later}" was joined into ${kept.id} (its times now start at 10:54); use ${kept.id}.`;
        expect(missingMeetingText(store, later)).toBe(sentence);
        expect(missingMeetingText(store, later, `No meeting "${later}". List them: tools meetings list`)).toBe(
            sentence
        );
        expect(store.resolve(later)).toBeUndefined();

        // A recording the join absorbed, with no marker folder left, is found from the join block.
        const unmarked = "2026-11-01_11-30-unmarked-fixture";
        await store.update(kept.id, { command: "test", change: "a third part" }, (current) => {
            current.join?.parts.push(part(unmarked, 3_723_000));
        });
        expect(missingMeetingText(store, unmarked)).toBe(
            `"${unmarked}" was joined into ${kept.id} (its times now start at 1:02:03); use ${kept.id}.`
        );

        // Any other ref reads as the caller's own text: a never-joined id, the joined record's id, a prefix of an old id.
        const never = "2026-11-01_12-00-never-fixture";
        expect(missingMeetingText(store, never)).toBe(`No meeting "${never}".`);
        expect(missingMeetingText(store, never, "plain text")).toBe("plain text");
        expect(missingMeetingText(store, kept.id, "plain text")).toBe("plain text");
        expect(missingMeetingText(store, later.slice(0, 16), "plain text")).toBe("plain text");
    });

    test("a corrupt or unreadable marker is no marker: the join block still names the joined record", async () => {
        const { store, kept } = await joinedPair();
        const sentence = `"${later}" was joined into ${kept.id} (its times now start at 10:54); use ${kept.id}.`;
        writeFileSync(join(store.folder(later), JOIN_PART_FILE), "{ not json");
        expect(joinedAway(store, later)).toMatchObject({ record: { id: kept.id }, part: { offsetMs: 654273 } });
        expect(missingMeetingText(store, later)).toBe(sentence);

        // A marker that cannot be read at all (here a folder in its place) is handled the same way.
        const unreadable = "2026-11-01_11-45-unreadable-fixture";
        await store.update(kept.id, { command: "test", change: "a third part" }, (current) => {
            current.join?.parts.push(part(unreadable, 3_723_000));
        });
        mkdirSync(join(store.folder(unreadable), JOIN_PART_FILE), { recursive: true });
        expect(missingMeetingText(store, unreadable)).toBe(
            `"${unreadable}" was joined into ${kept.id} (its times now start at 1:02:03); use ${kept.id}.`
        );
    });

    test("names the joined record and the offset its seconds move by, from the part folder's marker", async () => {
        const { store, kept, joined } = await joinedPair();

        expect(store.resolve(later)).toBeUndefined();
        const address = meetingAddress(store, later);
        expect(address).toMatchObject({ record: { id: kept.id }, offsetMs: 654273, joinedFrom: later });
        expect(toJoinedSec(2526, address!.offsetMs)).toBe(3180.273);
        expect(meetingAddress(store, kept.id)).toMatchObject({ record: { id: kept.id }, offsetMs: 0 });
        expect([...joinAliases(joined)]).toEqual([[later, 654273]]);
        // A print saved under the old id keeps that recording's seconds, whichever root its source names.
        const at = { meeting: kept.id, aliases: joinAliases(joined) };
        expect(printOffsetMs({ root: kept.id, meeting: later }, at)).toBe(654273);
        expect(printOffsetMs({ root: later, meeting: later }, at)).toBe(654273);
        expect(printOffsetMs({ root: kept.id, meeting: kept.id }, at)).toBe(0);
        expect(printOffsetMs({ root: "2026-11-01_08-00-other-fixture", meeting: kept.id }, at)).toBeUndefined();
        const sample = { meeting: later, project: "work" };
        expect(inScope(sample, { kind: "meeting", meeting: kept.id })).toBe(false);
        expect(inScope(sample, { kind: "meeting", meeting: kept.id, aliases: [later] })).toBe(true);
    });
});

describe("speaker range strength", () => {
    test("a confirmed range outranks the user's answer, that an agent's range, and that a rule's, whatever their age", () => {
        const range = (status: "suggested" | "confirmed", rules: string[]) => ({ status, rules });
        expect(rangeStrength(range("suggested", ["agent"]))).toBe(RangeStrength.Stated);
        expect(rangeStrength(range("suggested", ["agent", "user"]))).toBe(RangeStrength.UserDerived);
        expect(rangeStrength(range("suggested", ["user"]))).toBe(RangeStrength.UserDerived);
        expect(rangeStrength(range("suggested", ["voice-embedding", "agent", "user"]))).toBe(RangeStrength.UserDerived);
        expect(rangeStrength(range("suggested", ["voice-embedding", "agent"]))).toBe(RangeStrength.Automatic);
        expect(rangeStrength(range("suggested", ["RA"]))).toBe(RangeStrength.Automatic);
        expect(rangeStrength(range("confirmed", ["RA", "agent"]))).toBe(RangeStrength.Confirmed);

        const older = { id: "stated", ...range("suggested", ["agent"]) };
        const newer = { id: "voice", ...range("suggested", ["voice-embedding"]) };
        const later = { id: "agent again", ...range("suggested", ["agent"]) };
        expect(strongestRange([older, newer])?.id).toBe("stated");
        expect(strongestRange([older, newer, later])?.id).toBe("agent again");
        expect(strongestRange([])).toBeUndefined();
    });

    test("within one kind the higher confidence names the line and the later only on a tie; a person's later decision replaces the earlier", () => {
        const range = (id: string, status: "suggested" | "confirmed", rules: string[], confidence: number) => ({
            id,
            status,
            rules,
            confidence,
        });
        const answered = range("answered", "suggested", ["agent", "user"], 0.9);
        const sure = range("sure agent", "suggested", ["agent"], 0.6);
        const doubtful = range("doubtful agent", "suggested", ["agent"], 0.45);
        const tied = range("tied agent", "suggested", ["agent"], 0.45);
        expect(strongestRange([answered, sure, doubtful])?.id).toBe("answered");
        expect(strongestRange([sure, doubtful])?.id).toBe("sure agent");
        expect(strongestRange([doubtful, tied])?.id).toBe("tied agent");
        expect(weakestFirst([sure, doubtful, tied, answered]).map((one) => one.id)).toEqual([
            "doubtful agent",
            "tied agent",
            "sure agent",
            "answered",
        ]);
        expect(strongestFirst([doubtful, tied]).map((one) => one.id)).toEqual(["tied agent", "doubtful agent"]);

        const decided = range("decided", "confirmed", ["agent"], 0.95);
        const decidedAgain = range("decided again", "confirmed", ["voice-embedding", "user"], 0.5);
        expect(strongestRange([decided, decidedAgain, answered])?.id).toBe("decided again");
    });

    test("a winning range shows as a guess under the threshold unless a person confirmed it or the user answered it", () => {
        const range = (status: "suggested" | "confirmed", rules: string[], confidence?: number) => ({
            status,
            rules,
            ...(confidence === undefined ? {} : { confidence }),
        });
        expect(showsAsGuess(range("suggested", ["agent"], 0.45), 0.7)).toBe(true);
        expect(showsAsGuess(range("suggested", ["RA"], 0.6), 0.7)).toBe(true);
        expect(showsAsGuess(range("suggested", ["agent"], 0.7), 0.7)).toBe(false);
        expect(showsAsGuess(range("suggested", ["agent"]), 0.7)).toBe(false);
        expect(showsAsGuess(range("suggested", ["agent", "user"], 0.3), 0.7)).toBe(false);
        expect(showsAsGuess(range("confirmed", ["agent"], 0.3), 0.7)).toBe(false);
    });

    test("findings that agree add up once per kind of evidence; the same evidence and a voice with no rival add nothing", () => {
        const seat = { rules: ["RA"], evidence: { labeler: "seat", reason: "seat-of-one" } };
        expect(evidenceSources(seat)).toEqual(["levels"]);
        expect(evidenceSources({ rules: ["RA"] })).toEqual(["platform"]);
        expect(evidenceSources({ rules: ["E1", "energy", "E3", "R17"] })).toEqual(["levels", "platform", "words"]);
        expect(
            evidenceSources({ rules: ["voice-embedding"], evidence: { next: { person: "Bob Example", score: 0.3 } } })
        ).toEqual(["voice"]);
        // Negative control: a voice name that compared no rival is no countable evidence, and neither is an unknown rule.
        expect(evidenceSources({ rules: ["voice-embedding"], evidence: { reason: "named" } })).toEqual([]);
        expect(evidenceSources({ rules: ["a rule from a newer build"] })).toEqual([]);

        expect(fuseConfidence([0.6, 0.6])).toBe(0.84);
        expect(fuseConfidence([0.6])).toBe(0.6);
        expect(fuseConfidence([0.9, 0.9])).toBe(0.95);
        expect(fuseConfidence([0.97, 0.5])).toBe(0.97);

        const stated = (agreeing?: Record<string, unknown>) => ({
            status: "suggested" as const,
            rules: ["agent"],
            confidence: 0.6,
            ...(agreeing ? { evidence: { agreeing } } : {}),
        });
        expect(fusedConfidence(stated())).toBe(0.6);
        expect(fusedConfidence(stated({ voice: 0.6 }))).toBe(0.84);
        expect(fusedConfidence(stated({ levels: 0.6, voice: 0.5 }))).toBe(0.92);
        // Negative controls: the range's own evidence, a finding that shares a source with one already counted, and an
        // unreadable entry never add up.
        expect(fusedConfidence(stated({ agent: 0.9 }))).toBe(0.6);
        expect(fusedConfidence(stated({ voice: 0.6, "levels+voice": 0.5 }))).toBe(0.84);
        expect(fusedConfidence(stated({ voice: "sure", levels: 7 }))).toBe(0.6);
        expect(
            fusedConfidence({ ...seat, confidence: 0.62, evidence: { ...seat.evidence, agreeing: { levels: 0.9 } } })
        ).toBe(0.62);

        expect(showsAsGuess(stated({ voice: 0.6 }), 0.7)).toBe(true);
        expect(showsAsGuess(stated({ voice: 0.6 }), 0.7, { fused: true })).toBe(false);
        expect(showsAsGuess(stated({ voice: 0.2 }), 0.7, { fused: true })).toBe(true);
    });
});

describe("one participant per person", () => {
    const roster = (name: string, extra: { self?: boolean; firstSeenSec?: number } = {}) => ({
        name,
        from: ["platform-roster"],
        ...extra,
    });

    test("the recording user's roster account takes the name the source's own label gives", () => {
        const unified = unifyParticipants(
            [roster("user@example.com", { self: true, firstSeenSec: 1 }), roster("Ann Lee", { self: false })],
            "Jan Novák"
        );

        expect(unified?.map((person) => person.name)).toEqual(["Jan Novák", "Ann Lee"]);
        expect(unified?.[0]).toMatchObject({ self: true, aliases: ["user@example.com"], firstSeenSec: 1 });
        // A second pass has nothing to join, so a saved record is not written again.
        expect(unifyParticipants(unified!, "Jan Novák")).toBeUndefined();
    });

    test("a control of the call window that stands as the recording user gives its place to the user", () => {
        const control = {
            ...roster("Has control of production tools", { self: true, firstSeenSec: 20 }),
            aliases: ["user@example.com"],
        };

        expect(withoutRosterControls([control, roster("Ann Lee")], "Jan Novák")).toMatchObject([
            { name: "Jan Novák", self: true, aliases: ["user@example.com"], firstSeenSec: 20 },
            { name: "Ann Lee" },
        ]);
        // The meeting names the user too: one entry, and it sits at the microphone.
        expect(withoutRosterControls([roster("Jan Novák", { firstSeenSec: 5 }), control], "Jan Novák")).toMatchObject([
            { name: "Jan Novák", self: true, firstSeenSec: 5 },
        ]);
        // Nobody knows the user: the entry stays, because the microphone needs somebody.
        expect(withoutRosterControls([control, roster("Ann Lee")])).toBeUndefined();
        expect(withoutRosterControls([roster("Has control of production tools"), roster("Ann Lee")])).toHaveLength(1);
        expect(withoutRosterControls([roster("Ann Lee")], "Jan Novák")).toBeUndefined();
    });
    test("a person listed by name and by email is one participant with the earliest first-seen time", () => {
        const unified = unifyParticipants([
            roster("Lee Ann", { firstSeenSec: 40 }),
            { name: "ann.lee@example.com", from: ["calendar"], firstSeenSec: 5 },
        ]);

        expect(unified).toHaveLength(1);
        expect(unified?.[0]).toMatchObject({
            name: "Lee Ann",
            aliases: ["ann.lee@example.com"],
            firstSeenSec: 5,
            from: ["platform-roster", "calendar"],
        });
    });

    test("a source label that is a participant's account becomes the participant's alias, and adds nobody", () => {
        const unified = unifyParticipants([roster("Lee Ann"), roster("Bob Example")], undefined, [
            "ann.lee@example.com",
            "Speaker 3",
            "Bob Example",
        ]);

        expect(unified?.map((person) => person.name)).toEqual(["Lee Ann", "Bob Example"]);
        expect(unified?.[0]?.aliases).toEqual(["ann.lee@example.com"]);
        expect(aliasRenames(unified!)).toEqual({ "ann.lee@example.com": "Lee Ann" });
    });

    test("two real names stay two people, also when both sat at a microphone", () => {
        expect(sameParticipant(roster("Jan Novák", { self: true }), roster("Ann Lee", { self: true }))).toBe(false);
        expect(
            unifyParticipants([roster("Jan Novák", { self: true }), roster("Ann Lee")], "Jan Novák")
        ).toBeUndefined();
        // A label that is not the user's account stays a label: nothing says the two are one person.
        expect(unifyParticipants([roster("Jan Novák", { self: true })], "Speaker 2")).toBeUndefined();
    });

    test("two names of one person who sat in the room become one seat, and the record stays valid", () => {
        const names = (name: string) => (name === "ann.lee@example.com" ? "Lee Ann" : name);
        const whole = renameSeats(
            {
                room: ["Lee Ann", "Bob Example", { name: "ann.lee@example.com", fromSec: 654 }],
                remote: [{ name: "Jan Novák" }],
                microphones: [{ id: "self", people: ["ann.lee@example.com", "Lee Ann", "Bob Example"] }],
            },
            names
        );
        expect(whole.room).toEqual(["Lee Ann", "Bob Example"]);
        expect(whole.microphones).toEqual([{ id: "self", people: ["Lee Ann", "Bob Example"] }]);
        expect(storedMeetingSeatsSchema.safeParse(whole).success).toBe(true);

        const parts = renameSeats(
            {
                room: [
                    { name: "Lee Ann", fromSec: 0, toSec: 100 },
                    { name: "Lee Ann", fromSec: 300, toSec: 400 },
                    { name: "ann.lee@example.com", fromSec: 50, toSec: 200 },
                ],
                remote: [],
            },
            names
        );
        expect(parts.room).toEqual([
            { name: "Lee Ann", toSec: 200 },
            { name: "Lee Ann", fromSec: 300, toSec: 400 },
        ]);
    });

    test("one person under two names counts as one seat, and a joined label of seated people as none", () => {
        const ann = ["ann.lee@example.com", "Lee Ann"];
        const same = (a: string, b: string) => a === b || (ann.includes(a) && ann.includes(b));
        const both = "Alice Example,Bob Example";
        const room = (...names: string[]) => ({ room: names, remote: [] });
        const remote = (...names: string[]) => ({ room: [], remote: names.map((name) => ({ name })) });

        expect(roomSeatNames(room(...ann, "Bob Example"), same)).toEqual(["ann.lee@example.com", "Bob Example"]);
        expect(roomSeatNames(room(...ann, "Bob Example"))).toEqual([...ann, "Bob Example"]);
        expect(roomSeatNames(room(both, "Alice Example", "Bob Example"), same)).toEqual([
            "Alice Example",
            "Bob Example",
        ]);
        expect(roomSeatNames(room(both, "Alice Example"), same)).toEqual([both, "Alice Example"]);
        expect(remoteSeatNames(remote(...ann, "Lee Ann"))).toEqual(ann);
        expect(remoteSeatNames(remote(...ann, "Lee Ann"), same)).toEqual(["ann.lee@example.com"]);
        expect(remoteSeatNames(remote(both, "Alice Example", "Bob Example"), same)).toEqual([
            "Alice Example",
            "Bob Example",
        ]);
    });

    test("a person in the room whose second name is on the call sits on the call only for the rest of the time", () => {
        const seats = renameSeats(
            {
                room: [{ name: "Lee Ann", fromSec: 100, toSec: 200 }],
                remote: [{ name: "ann.lee@example.com", label: "Laptop" }, { name: "Jan Novák" }],
                microphones: [{ id: "laptop", people: ["ann.lee@example.com"] }],
            },
            (name) => (name === "ann.lee@example.com" ? "Lee Ann" : name)
        );
        expect(seats.remote).toEqual([
            { name: "Lee Ann", label: "Laptop", toSec: 100 },
            { name: "Lee Ann", label: "Laptop", fromSec: 200 },
            { name: "Jan Novák" },
        ]);
        expect(storedMeetingSeatsSchema.safeParse(seats).success).toBe(true);
    });

    test("every name of a person resolves to the person, and an unknown name stays", () => {
        const stored = [{ ...roster("Jan Novák", { self: true }), aliases: ["user@example.com"] }, roster("Ann Lee")];
        const name = participantNamer(stored);

        expect(name("user@example.com")).toBe("Jan Novák");
        expect(name("USER@example.com")).toBe("Jan Novák");
        expect(name("Ann Lee")).toBe("Ann Lee");
        expect(name("Speaker 5")).toBe("Speaker 5");
        expect(aliasRenames(stored)).toEqual({ "user@example.com": "Jan Novák" });

        // A record not joined yet reads the same way once the source's self label is known.
        const live = participantNamer([roster("user@example.com", { self: true })], { selfLabel: "Jan Novák" });
        expect(live("user@example.com")).toBe("Jan Novák");
        expect(live("Jan Novák")).toBe("Jan Novák");
    });

    test("a library name nobody holds reads as the one participant with the same words", () => {
        const call = [roster("Bob Example"), roster("Ann Lee"), roster("carol.example@example.com")];
        const name = participantNamer(call);

        expect(name("Example Bob (QT)")).toBe("Bob Example");
        // Two people of the call match, or only an account does: the name says more than a guess.
        expect(participantNamer([...call, roster("Bob Example Young")])("Example Bob (QT)")).toBe("Example Bob (QT)");
        expect(name("Carol Example")).toBe("Carol Example");
        expect(name("Bob Example + Zoe Example")).toBe("Bob Example + Zoe Example");
        expect(name("Bob")).toBe("Bob");
        // A typed answer holds a name and more: it stays as it was typed.
        expect(name("only Bob Example was in the call")).toBe("only Bob Example was in the call");

        const shown = meetingNamer({ participants: call });
        expect(shown("Example Bob (QT) + Zoe Example")).toBe("Bob Example + Zoe Example");
    });

    test("a people merge decides before the words of a name do", () => {
        const call = [roster("Bob Example")];
        const merge = (into: string, one: string, other: string): PeopleMerge => ({
            token: "t",
            at: "2026-01-01T00:00:00Z",
            name: into,
            people: [{ name: one }, { name: other }],
        });
        const read = (merges: PeopleMerge[], names: string[]) =>
            names.map(meetingNamer({ participants: call }, merges));

        // The participant is in the merge: everybody reads as the merge's name, also when it has the same words.
        expect(
            read([merge("Example Bob (QT)", "Bob Example", "Example Bob (QT)")], ["Bob Example", "Example Bob (QT)"])
        ).toEqual(["Example Bob (QT)", "Example Bob (QT)"]);
        expect(read([merge("Bobby", "Bob Example", "B. Example")], ["Example Bob (QT)", "B. Example"])).toEqual([
            "Bobby",
            "Bobby",
        ]);
        // The merge does not know the participant: its name still is the participant's.
        expect(read([merge("Example Bob (QT)", "Bobby", "Example Bob (QT)")], ["Bobby", "Example Bob (QT)"])).toEqual([
            "Bob Example",
            "Bob Example",
        ]);
    });
});

test("a sample from before a join finds its item by the old number, also where the two numberings overlap", () => {
    // The earlier recording had i1 and i4, the later one i1 to i3, so the join gave i1 the number i4 and i4 the number i5.
    const record = {
        id: "first",
        join: {
            version: 1 as const,
            at: "2026-11-02T18:00:00.000Z",
            backup: "/nowhere",
            parts: [
                { record: "first", offsetMs: 0, itemIds: { i1: "i4", i4: "i5" } },
                { record: "second", offsetMs: 60_000 },
            ],
        } as unknown as MeetingJoin,
    };
    const before = { meeting: "first", confirmedAt: "2026-11-02T16:00:00.000Z" };
    expect(sampleItemIn(record, before, "i1")).toEqual({ item: "i4", moved: true });
    expect(sampleItemIn(record, before, "i4")).toEqual({ item: "i5", moved: true });
    // An id that the joined record itself uses stays, when the caller says so or when the decision came after the join.
    expect(sampleItemIn(record, before, "i4", "current")).toEqual({ item: "i4", moved: false });
    const after = { ...before, confirmedAt: "2026-11-02T19:00:00.000Z" };
    expect(sampleItemIn(record, after, "i4")).toEqual({ item: "i4", moved: false });
    // The absorbed recording kept its numbers and lost its id.
    expect(sampleItemIn(record, { ...before, meeting: "second" }, "i2")).toEqual({ item: "i2", moved: true });
});

test("channelCut cuts a line where the recorder's channels and the sound both change", () => {
    const segment = (channel: "mic" | "system", startSec: number, text: string) => ({
        channel,
        startSec,
        endSec: startSec + 4,
        text,
    });
    const line = { fromSec: 100, toSec: 110, text: "Tak to pošlete v pátek. Hm, dobře, já to v pátek otestuju." };
    const call = segment("system", 99, "tak to pošlete v pátek");
    const room = segment("mic", 105, "dobře já to v pátek otestuji");
    const share = (fromSec: number) => (fromSec < 105.5 ? 0.1 : 0.9);
    // The word that neither channel wrote down goes to the second part, because a sentence ends before it.
    expect(channelCut(line, [call, room], share)).toEqual({ fromWord: 5, atSec: 105.5, sides: ["call", "mic"] });
    // A long segment that began well before the line still holds its words.
    expect(channelCut(line, [{ ...call, startSec: 80, endSec: 104 }, room], share)?.fromWord).toBe(5);
    expect(channelCut(line, [call, room], (from) => 1 - share(from))).toBeUndefined();
    expect(channelCut(line, [call, room], () => 0.9)).toBeUndefined();
    expect(channelCut(line, [call, room], () => undefined)).toBeUndefined();
    // One channel holds the whole line, or the other side has too few words of its own.
    expect(channelCut(line, [segment("system", 99, line.text), room], share)).toBeUndefined();
    expect(channelCut(line, [call, segment("mic", 105, "já to")], share)).toBeUndefined();
    // The same words in another minute are another moment.
    expect(channelCut(line, [call, { ...room, startSec: 200, endSec: 204 }], share)).toBeUndefined();
});
