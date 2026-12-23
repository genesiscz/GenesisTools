import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import {
    DominantStretchSampler,
    STRETCH_RULE,
} from "../../../../src/meetings/lib/engine/sampling/DominantStretchSampler";
import type { SampleOffer } from "../../../../src/meetings/lib/engine/sampling/VoiceSampler";
import { amiSdm, downloadSignal } from "./ami";
import { otherNamesOnLine, samplesOfAnswer, undoScript } from "./apply-voices";
import { corpusOf, setBenchRoot } from "./corpus";
import { requireSameRun } from "./hypotheses";
import { assembleLedger, pageRows } from "./ledger";
import { checkConsumed, sameSetup } from "./options";
import type { LineTruth } from "./types";
import { Voices } from "./voice-cache";
import { earGroups, type HeardLine, offeredGroup, type Piece } from "./windows";

const scratch = () => mkdtempSync(join(tmpdir(), "diar-inputs-"));

function put(file: string, text: string | Uint8Array): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
}

/** A bench with one AMI item of invented data. The list is there, so nothing is fetched. */
function amiBench(uem: string | undefined, reference = "SPEAKER X1 1 0.000 1.000 <NA> <NA> A <NA> <NA>\n"): string {
    const dir = scratch();
    const corpus = join(dir, "corpora", "ami-sdm");
    const wav = Buffer.alloc(46);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(38, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16_000, 24);
    wav.writeUInt32LE(32_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(2, 40);
    put(join(corpus, "lists", "test.meetings.txt"), "X1\n");
    put(join(corpus, "audio", "X1.wav"), wav);
    put(join(corpus, "reference", "test", "X1.rttm"), reference);
    if (uem !== undefined) {
        put(join(corpus, "uem", "X1.uem"), uem);
    }

    return dir;
}

describe("the AMI corpus", () => {
    it("keeps the download deadline when the caller has a signal of its own", async () => {
        const signal = downloadSignal(new AbortController().signal, 5);
        await new Promise((done) => signal.addEventListener("abort", done));
        expect(signal.aborted).toBe(true);
    });

    it("refuses a region list or a reference that would score nothing", async () => {
        for (const uem of [undefined, "", "X1 1 0.0\n", "X1 1 2.0 1.0\n", "X1 1 zero 1.0\n"]) {
            setBenchRoot(amiBench(uem));
            await expect(amiSdm.items("test")).rejects.toThrow("X1.uem");
        }

        setBenchRoot(amiBench("X1 1 0.0 1.0\n", ""));
        await expect(amiSdm.items("test")).rejects.toThrow("no speaker turn");

        setBenchRoot(amiBench("X1 1 0.0 0.4\nX1 1 0.6 1.0\n"));
        expect((await amiSdm.items("test"))[0]!.scored).toEqual([
            { start: 0, end: 0.4 },
            { start: 0.6, end: 1 },
        ]);
    });

    it("takes only a registered corpus id", () => {
        expect(() => corpusOf("toString")).toThrow("--corpus must be one of");
    });
});

describe("the vector cache keys and saves", () => {
    const setup = () => {
        const dir = scratch();
        const audio = join(dir, "a.wav");
        writeFileSync(audio, "not read");
        const cache = join(dir, "cache", "a");
        const calls = { embedded: 0 };
        const open = (model: string, value: number) =>
            new Voices({
                audio,
                cache,
                read: () => new Float32Array(10 * 16_000),
                embedder: {
                    model,
                    embed: () => {
                        calls.embedded += 1;
                        return { embedding: [value, value] };
                    },
                },
            });
        return { cache, calls, open };
    };

    it("never gives two spans that cut different samples one vector", () => {
        const { open } = setup();
        const voices = open("model-1", 0.5);
        // 7999 samples are under the half second that is embedded, 8001 are not.
        expect(voices.vector({ start: 0, end: 0.49996 })).toBeUndefined();
        expect(voices.vector({ start: 0, end: 0.50004 })).toEqual([0.5, 0.5]);
    });

    it("keeps the old vectors when a save stops between the floats and the index", () => {
        const { cache, calls, open } = setup();
        const span = { start: 1, end: 4 };
        const first = open("model-1", 0.5);
        first.vector(span);
        first.save();

        const second = open("model-2", 0.25);
        second.vector(span);
        // The index cannot be written: a folder holds the name of its temporary file.
        mkdirSync(`${cache}.json.tmp`);
        expect(() => second.save()).toThrow();

        expect(open("model-1", 0.75).vector(span)).toEqual([0.5, 0.5]);
        expect(calls.embedded).toBe(2);
    });
});

describe("page answers", () => {
    const row = (person: string, extra: Partial<LineTruth> = {}): LineTruth => ({
        meeting: "m",
        line: 0,
        fromSec: 0,
        toSec: 1,
        person,
        source: "page",
        origin: "o",
        side: "unknown",
        ...extra,
    });

    it("keeps answers that disagree as a conflict, whatever their order", () => {
        const names = ["Alice Mary Example", "Alice Example", "Mary Example"];
        for (const order of [names, names.toReversed()]) {
            const ledger = assembleLedger(
                order.map((name) => row(name)),
                ""
            );
            expect(ledger.conflicts.map((one) => one.rows.length)).toEqual([3]);
        }
    });

    it("keeps the row that says its clip side beside an older one that does not", () => {
        const ledger = assembleLedger([row("Alice"), row("Alice", { side: "call" }), row("Alice")], "");
        expect(ledger.lines.map((one) => one.side)).toEqual(["unknown", "call"]);
    });

    it("names the line by its clip, also when another line now has its number", () => {
        const file = join(scratch(), "answers.json");
        const answer = (line: number, from: number, to: number) => ({ meeting: "m", line, from, to, answer: "Alice" });
        // The transcript was cut again: the clip of 11 s to 15 s is line 2 now, and line 1 starts 1.5 s before it.
        put(file, SafeJSON.stringify({ check: "room-truth-v1", answers: [answer(1, 11, 15), answer(0, 30, 33)] }));
        const lines = new TranscriptLines(
            [0, 9.5, 11, 15].map((startSec) => ({ speaker: "Speaker 1", text: "words", startSec }))
        );
        const unmatched: string[] = [];
        const rows = pageRows({ file, opened: new Map([["m", { lines }]]), canonical: (name) => name, unmatched });
        expect(rows.map((one) => one.line)).toEqual([2]);
        expect(unmatched).toHaveLength(1);
    });

    it("keeps a second hearing that starts later in its line, and refuses one outside it", () => {
        const file = join(scratch(), "answers.json");
        const answer = (from: number, to: number) => ({ meeting: "m", line: 1, from, to, answer: "Alice" });
        put(file, SafeJSON.stringify({ check: "room-truth-v1", answers: [answer(65, 70), answer(78, 90)] }));
        const lines = new TranscriptLines(
            [0, 60, 80].map((startSec) => ({ speaker: "Speaker 1", text: "words", startSec }))
        );
        const unmatched: string[] = [];
        const rows = pageRows({ file, opened: new Map([["m", { lines }]]), canonical: (name) => name, unmatched });
        expect(rows.map((one) => [one.line, one.fromSec])).toEqual([[1, 65]]);
        expect(unmatched).toHaveLength(1);
    });
});

describe("alternative sample windows", () => {
    const clean = (from: number, to: number, group: string): Piece => [from, to, "clean", group, "speech"];
    const line: HeardLine = {
        line: 0,
        side: "mic",
        kind: "multiple",
        verified: true,
        cleanWindow: true,
        refusal: "opposite-speech",
        pieces: [clean(0, 40_000, "g1"), clean(40_000, 44_000, "g2")],
    };

    it("refuses a window that reaches past the part where the other side is known to be silent", () => {
        const offering = (fromSample: number, toSample: number) =>
            offeredGroup({
                line,
                rate: 16_000,
                replayed: "dominant-stretch",
                sampler: new (class extends DominantStretchSampler {
                    override offer(): SampleOffer {
                        return { window: { fromSample, toSample, group: "g1" } };
                    }
                })(STRETCH_RULE),
            });

        expect(offering(0, 32_000)).toBe("g1");
        expect(offering(4_000, 44_000)).toBeUndefined();
    });

    it("counts the lines and the seconds of one person", () => {
        const heard = (index: number, samples: number): HeardLine => ({
            ...line,
            line: index,
            pieces: [clean(0, samples, "g1")],
        });
        const truth = new Map(
            ["Alice", "Alice", "Bob"].map((person, i) => [i, { person, kind: "ear" as const, strong: true }])
        );
        const dump = {
            meeting: "m",
            sampler: "dominant-stretch",
            rate: 16_000,
            lines: [heard(0, 64_000), heard(1, 64_000), heard(2, 320_000)],
        };
        expect(earGroups(dump, truth)).toEqual([{ group: "g1", lines: 3, people: 2, first: 1, share: 320 / 448 }]);
    });
});

describe("what an answer may change in the store", () => {
    const samples = (["mic", "call"] as const).map((seat) => ({ meeting: "m", seat, fromSec: 1, toSec: 3 }));
    const answer = { meeting: "m", from: 1, to: 3 };
    const seats = (side?: string) => samplesOfAnswer(samples, { ...answer, side }).saved.map((one) => one.seat);

    it("takes only the sample of the side the person heard", () => {
        expect(seats("room")).toEqual(["mic"]);
        expect(seats("call")).toEqual(["call"]);
        expect(samplesOfAnswer(samples, answer)).toEqual({ saved: [], matched: samples });
    });

    it("takes the samples of both sides when the page played both together", () => {
        expect(seats("unknown")).toEqual(["mic", "call"]);
        for (const only of samples) {
            expect(samplesOfAnswer([only], { ...answer, side: "unknown" }).saved).toEqual([only]);
        }
    });

    it("changes no sample for an answer without a side, also when only one side has a sample", () => {
        for (const only of samples) {
            expect(samplesOfAnswer([only], answer)).toEqual({ saved: [], matched: [only] });
        }
    });

    it("says which other name an answered line shows now", () => {
        const entries = [
            { sourceIndex: 4, speaker: "Alice" },
            { sourceIndex: 4, speaker: "Bob" },
        ];
        const same = (a: string, b: string) => a === b;
        expect(otherNamesOnLine(entries, { line: 4, answer: "Alice" }, same)).toEqual(["Bob"]);
        expect(otherNamesOnLine(entries, { line: 5, answer: "Alice" }, same)).toEqual([]);
    });

    it("writes the home of the changed store into the undo script", () => {
        expect(undoScript(["tools a"], "/tmp/o'home")).toContain(
            "export GENESIS_TOOLS_HOME='/tmp/o'\\''home'\ntools a"
        );
        expect(undoScript(["tools a"], undefined)).toBe("#!/bin/bash\ntools a\n");
    });
});

describe("what a run may reuse and a score may read", () => {
    const setup = { commit: "a1", diarizer: "global", audioSha256: "s1" };

    it("reuses nothing from other audio or from a tree with changes", () => {
        expect(sameSetup(setup, setup)).toBe(true);
        expect(sameSetup(setup, { ...setup, audioSha256: "s2" })).toBe(false);
        expect(sameSetup({ commit: "a1", diarizer: "global" }, setup)).toBe(false);
        const dirty = { ...setup, commit: "a1+dirty" };
        expect(sameSetup(dirty, dirty)).toBe(false);
    });

    it("refuses a hypothesis that its run does not hold, and passes an outside tool's", () => {
        const record = setup;
        const run = { commit: "a1", diarizer: "global", items: [{ item: "X1" }] };
        const read = { item: "X1", record, run, audioSha256: "s1" };
        expect(() => checkConsumed(read)).not.toThrow();
        expect(() => checkConsumed({ item: "X1", audioSha256: "" })).not.toThrow();
        expect(() => checkConsumed({ ...read, item: "X2" })).toThrow("not of the run");
        expect(() => checkConsumed({ ...read, record: { ...record, commit: "b2" } })).toThrow("not of the run");
        expect(() => checkConsumed({ ...read, audioSha256: "s2" })).toThrow("audio changed");
        expect(() => checkConsumed({ ...read, run: undefined })).toThrow("did not finish");
    });

    it("refuses both through run.ts itself", () => {
        const bench = amiBench("X1 1 0.0 1.0\n");
        const folder = join(bench, "hypotheses", "global", "ami-sdm", "test");
        put(join(folder, "X1.rttm"), "");
        put(join(folder, "X1.json"), SafeJSON.stringify({ item: "X1", ...setup }));
        const run = (...args: string[]) => {
            const child = Bun.spawnSync(
                [process.execPath, join(import.meta.dir, "run.ts"), ...args, "--corpus", "ami-sdm", "--bench", bench],
                { stdout: "pipe", stderr: "pipe", timeout: 30_000, env: process.env }
            );
            return { code: child.exitCode, text: `${child.stdout}${child.stderr}` };
        };

        const scored = run("score", "--hypothesis", "global", "--out", join(bench, "report.json"));
        expect(scored.text).toContain("did not finish");
        expect(scored.code).not.toBe(0);
        const again = run("diarize", "--diarizer", "global");
        expect(again.text).toContain("already holds results");
        expect(again.code).not.toBe(0);
    });

    it("refuses the audio that changed since the run, in every reader of the folder", () => {
        const dir = scratch();
        const audio = join(dir, "mic.wav");
        put(audio, "invented sound");
        const { audioSha256: _, ...rest } = setup;
        put(join(dir, "X1.json"), SafeJSON.stringify({ item: "X1", ...rest, audioSha256: sha256File(audio) }));
        put(join(dir, "run.json"), SafeJSON.stringify({ ...rest, items: [{ item: "X1" }] }));
        requireSameRun({ dir, item: "X1", audio });
        put(audio, "other sound");
        expect(() => requireSameRun({ dir, item: "X1", audio })).toThrow("the audio changed");
    });
});
