import { describe, expect, it } from "bun:test";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    symlinkSync,
    truncateSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { z } from "zod";
import { KEPT_DETECTIONS_FILE } from "../../../../src/meetings/lib/engine/diarization/KeptDetections";
import { persistentFixture } from "../../../../src/utils/test/persistent-fixture";
import {
    cachedMeasure,
    everyRow,
    largerPieceError,
    markedEnd,
    rowDifferences,
    rowsOnLines,
    savedPictures,
} from "../honest-counts";
import { ownLines, readOwnSide } from "../own/arms";
import { waitForArm } from "../own/compare";
import { stageKeptVoices } from "../own/stage";
import { loadMeasured } from "../room-measurements";
import { requireScratchHome } from "../scratch-home";
import { onePerLine, verdictsByClip } from "../several-voices";
import { collectTruth } from "../truth";
import { opus } from "./clip";
import { setBenchRoot } from "./corpus";
import { peopleShown } from "./finished";
import { coverSaidLine, playedSpan, scoreLines } from "./lines";
import { holdsMic, ledgerDigest, ownCorpus, ownLinesByTruth, publishOwn } from "./own";
import type { LineResult } from "./rehearsal";
import type { LineTruth, TruthLedger } from "./types";

const scratch = () => mkdtempSync(join(tmpdir(), "bench-refusals-"));
const writeJson = (file: string, value: unknown) => writeFileSync(file, SafeJSON.stringify(value));

/** A 16 kHz mono 16-bit WAV of silence. */
function wavOf(seconds: number): Buffer {
    const bytes = seconds * 32_000;
    const wav = Buffer.alloc(44 + bytes);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + bytes, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16_000, 24);
    wav.writeUInt32LE(32_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(bytes, 40);
    return wav;
}

async function runScript(script: string, argv: string[], home: string): Promise<{ code: number; output: string }> {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, script), ...argv], {
        env: { ...process.env, GENESIS_TOOLS_HOME: home },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(60_000),
    });
    const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    return { code, output: stdout + stderr };
}

describe("lines and truth", () => {
    it("keeps an uncovered line apart from a hypothesis speaker of any id", () => {
        const lines = [
            { person: "A", fromSec: 0, toSec: 1 },
            { person: "B", fromSec: 2, toSec: 3 },
        ];
        const turns = [{ speaker: "alone-0", start: 2, end: 3 }];
        expect(scoreLines({ meeting: "m", truth: "ear", diarizer: "d", lines, turns }).pairPrecision).toBe(0);
        expect(scoreLines({ meeting: "m", truth: "ear", diarizer: "d", lines, turns }).pairF1).toBe(0);
        const same = lines.map((line) => ({ ...line, person: "A" }));
        expect(scoreLines({ meeting: "m", truth: "ear", diarizer: "d", lines: same, turns }).pairRecall).toBe(0);
    });

    it("judges the group of a room line on its words, and its speech on the whole span", () => {
        const line = { fromSample: 0, toSample: 1000, said: [{ from: 100, to: 102 }] };
        const turns = [{ from: 0, to: 200, group: "g" }];
        expect(coverSaidLine({ line, offsetSec: 100, rate: 100, turns })).toEqual({ group: "g", covered: 200 });
        expect(coverSaidLine({ line: { ...line, said: [] }, offsetSec: 100, rate: 100, turns }).group).toBeNull();
    });

    it("refuses a measurement made under the whole-span rule", () => {
        const dir = scratch();
        const prepared = { id: "m", lines: [] };
        writeJson(join(dir, "m.prepared.json"), prepared);
        for (const part of ["embed", "global"]) {
            writeJson(join(dir, `m.${part}.json`), { preparation: sha256Json(prepared) });
        }

        expect(loadMeasured(dir, "m")).toEqual({
            reason: "measured on another preparation, measure again: embed, global",
        });
    });

    it("withdraws the single name of a line that a person later gave to several people", () => {
        const lines = new TranscriptLines([0, 10].map((startSec) => ({ speaker: "S1", text: "words", startSec })));
        const span = { label: "S1", fromSec: 0, toSec: 10 };
        const found = (assignments: unknown[]) =>
            collectTruth({
                record: { items: [], speakers: meetingRecordSchema.shape.speakers.parse({ labels: {}, assignments }) },
                lines,
                relayed: new Set(),
            }).truth;
        const one = { ...span, id: "a1", person: "Alice", at: "2026-01-01T00:00:00.000Z" };
        const several = { ...span, id: "a2", several: true, transcriptLine: 0, at: "2026-01-02T00:00:00.000Z" };
        expect([...found([one, several]).keys()]).toEqual([1]);
        const again = { ...span, id: "a3", toSec: 0, person: "Bob", at: "2026-01-03T00:00:00.000Z" };
        expect(found([one, several, again]).get(0)?.speaker).toBe("Bob");
    });

    it("counts a shown person nobody expected, and not a source label", () => {
        const line: LineResult = {
            line: 0,
            from: 0,
            to: 1,
            name: null,
            disposition: "source",
            shown: "Room mic",
            segments: ["Room mic", "Mallory"],
        };
        expect(peopleShown(line, ["Alice"], (name) => name)).toEqual(["Mallory"]);
    });
});

describe("the own corpus", () => {
    const pieces = [{ sha256: "s1", offsetMs: 0, channel: 0 as const }];
    const row = (line: number, person: string): LineTruth => ({
        meeting: "m1",
        line,
        fromSec: line,
        toSec: line + 1,
        person,
        source: "page",
        origin: "page.json",
    });
    const ledgerOf = (lines: LineTruth[]): TruthLedger => ({
        version: 1,
        builtAt: "2026-01-01T00:00:00.000Z",
        lines,
        conflicts: [],
        duplicates: [],
    });
    const meeting = (root: string) => {
        mkdirSync(join(root, "own", "m1"), { recursive: true });
        return join(root, "own", "m1");
    };

    it("cuts a WAV again, and scores none, when its samples are cut off", async () => {
        const root = scratch();
        const dir = meeting(root);
        writeFileSync(join(dir, "mic.wav"), wavOf(2));
        writeJson(join(dir, "mic.json"), { seconds: 2, pieces });
        truncateSync(join(dir, "mic.wav"), 1000);
        expect(holdsMic(dir, pieces)).toBe(false);
        writeJson(join(root, "own", "manifest.json"), { meetings: ["m1"] });
        setBenchRoot(root);
        expect(ownCorpus.items("test")).rejects.toThrow("cut off");
    });

    it("refuses lines that were prepared from another ledger", () => {
        const root = scratch();
        const ledger = ledgerOf([row(0, "Alice"), row(1, "Alice")]);
        const line = (index: number) => ({ line: index, person: "P1", fromSec: index, toSec: index + 1, micShare: 1 });
        const lines = { id: "m1", people: 1, ledger: ledgerDigest(ledger, "m1"), lines: [line(0), line(1)] };
        writeJson(join(meeting(root), "lines.json"), lines);
        mkdirSync(join(root, "truth"));
        writeJson(join(root, "truth", "ledger.json"), ledger);
        setBenchRoot(root);
        expect(ownLinesByTruth("m1").ear).toHaveLength(2);
        writeJson(join(root, "truth", "ledger.json"), ledgerOf([row(0, "Alice"), row(1, "Bob")]));
        expect(() => ownLinesByTruth("m1")).toThrow("prepare --corpus own again");
    });

    it("leaves no manifest behind a preparation that stopped", async () => {
        const root = scratch();
        meeting(root);
        writeJson(join(root, "own", "manifest.json"), { meetings: ["m1"] });
        setBenchRoot(root);
        const piece = { path: join(root, "no.ogg"), sha256: "s", sourceMeetingId: "s", offsetMs: 0, untilSec: 9 };
        const broken = {
            id: "m1",
            date: "2026-01-01",
            source: "record:m1",
            truthLines: 0,
            people: 0,
            pieces: [{ ...piece, channel: 0 as const }],
            lines: [],
            sides: { room: 0, call: 0, between: 0, unmeasured: 0 },
        };
        await expect(publishOwn({ meetings: [broken], ledger: undefined, minFreeBytes: 0 })).rejects.toThrow();
        expect(existsSync(join(root, "own", "manifest.json"))).toBe(false);
    });

    it("prepares nothing for --limit 0", async () => {
        const root = scratch();
        meeting(root);
        writeJson(join(root, "own", "manifest.json"), { meetings: ["m1"] });
        setBenchRoot(root);
        expect(await ownCorpus.prepare({ split: "test", limit: 0, minFreeBytes: 0 })).toEqual({
            addedBytes: 0,
            items: 0,
        });
        expect(readFileSync(join(root, "own", "manifest.json"), "utf8")).toContain("m1");
    });
});

describe("the listening page", () => {
    it("gives ffmpeg a deadline", async () => {
        const body = "#!/bin/sh\nexec sleep 30\n";
        const stalled = persistentFixture("stalled-ffmpeg", body, (path) => {
            writeFileSync(path, body);
            chmodSync(path, 0o700);
        });
        const clip = { tracks: ["a.wav"], fromSec: 0, seconds: 1, file: join(scratch(), "a.webm") };
        await expect(opus({ ...clip, ffmpeg: stalled, timeoutMs: 200 })).rejects.toThrow("did not finish");
    }, 10_000);

    it("builds no page when a row of --only cannot be asked", async () => {
        const root = scratch();
        const candidate = { index: 3, fromSec: 10, toSec: 14, micShare: 1 };
        writeJson(join(root, "m1.lines.json"), { id: "m1", decided: [], candidates: [candidate], mic: "mic.wav" });
        writeJson(join(root, "people.json"), { m1: { date: "2026-01-01", room: ["Alice"], call: [] } });
        writeJson(join(root, "only.json"), [
            { meeting: "m1", line: 3 },
            { meeting: "m1", line: 9 },
            { meeting: "m2", line: 1, fromSec: 1, toSec: 2 },
        ]);
        const options = ["--cache", root, "--people", join(root, "people.json"), "--only", join(root, "only.json")];
        const run = await runScript("listen.ts", ["page", ...options, "--out", join(root, "data.json")], root);
        expect(run.output).toContain("cannot ask: m1 line 9, m2 line 1.");
        expect(existsSync(join(root, "data.json"))).toBe(false);
    }, 60_000);
});

describe("the finish scores", () => {
    const result = (shown: string) => ({
        meeting: "m1",
        status: "done",
        lines: [{ line: 0, from: 0, to: 1, name: shown, disposition: "confirmed", shown }],
    });

    it("takes the first of --labels as the baseline, and scores no run that did not finish", async () => {
        const root = scratch();
        const bench = join(root, "bench");
        const truth = {
            meeting: "m1",
            line: 0,
            fromSec: 0,
            toSec: 1,
            person: "Alice",
            source: "page",
            origin: "page.json",
        };
        mkdirSync(join(root, "home"));
        mkdirSync(join(bench, "truth"), { recursive: true });
        writeJson(join(bench, "truth", "ledger.json"), { version: 1, lines: [truth], conflicts: [], duplicates: [] });
        for (const [label, shown] of [
            ["2", "Alice"],
            ["1", "Bob"],
        ] as const) {
            const dir = join(bench, "finish", label);
            mkdirSync(dir, { recursive: true });
            writeJson(join(dir, "m1.json"), result(shown));
            writeJson(join(dir, "run.json"), { meetings: ["m1"] });
        }

        const argv = ["score", "--bench", bench, "--labels", "2,1", "--gate"];
        const ordered = await runScript("finish.ts", argv, join(root, "home"));
        expect(ordered.output).toContain("gate on ear truth, 1 against 2:");
        expect(ordered.code).toBe(1);

        writeJson(join(bench, "finish", "1", "run.json"), { meetings: ["m1", "m2"] });
        const partial = await runScript("finish.ts", argv, join(root, "home"));
        expect(partial.output).toContain("missing: m2.json");
        expect(partial.output).not.toContain("total: questions");
    }, 60_000);
});

describe("what a number leaves out", () => {
    it("keeps a minute whose read failed in the count", () => {
        const found = new Map([["a", "placed"]]);
        expect(everyRow(["a", "b"], found, () => "unclear")).toEqual(["placed", "unclear"]);
    });

    it("takes a cut minute's error from the piece that holds most of it", () => {
        const piece = (zeroSec: number, fromSec: number, toSec: number) => ({
            path: "mic.ogg",
            zeroSec,
            durationSec: 60,
            stretch: { fromSec, toSec, recordedZeroSec: zeroSec },
        });
        const pieces = [piece(100, 0, 10), piece(108, 10, 60)];
        expect(largerPieceError(pieces, { trueSec: 100, durationSec: 60 })).toBe(8);
        expect(largerPieceError([], { trueSec: 100, durationSec: 60 })).toBeUndefined();
    });

    it("skips a picture from inside a hole, and counts the last mark as long as it holds", () => {
        const rows = [{ at: "2026-01-01T00:00:00.000Z" }, { at: "2026-01-01T00:04:10.000Z" }];
        const clock = { holds: (ms: number) => ms === Date.parse(rows[0]!.at) };
        expect(rowsOnLines(rows, clock)).toEqual([rows[0]!]);
        expect(markedEnd([{ tSec: 0 }], [], 10)).toBe(10);
    });

    it("reports a meeting that only one of two runs read", () => {
        const row = (id: string) => ({ id, parts: { evidence: "x" }, sizes: 1 });
        const result = rowDifferences([row("a"), row("c")], [row("a"), row("b")]);
        expect(result.differences.map(({ id, parts }) => [id, ...parts])).toEqual([
            ["c", "missing"],
            ["b", "added"],
        ]);
        expect([result.equal, result.of]).toEqual([1, 3]);
    });

    it("lets a clip of one side and a clip of both sides disagree", () => {
        const one = { clip: "one side" as const, person: "Alice" };
        const both = { clip: "both sides" as const, person: "several" };
        expect(verdictsByClip([one, both]).map((verdict) => verdict.several)).toEqual([false, true]);
        expect(verdictsByClip([one, { ...one, person: "several" }])).toEqual([]);
        const rows = [one, both].map(({ clip }) => ({ meeting: "m1", line: 0, clip }));
        expect(onePerLine(rows).map((row) => row.clip)).toEqual(["both sides"]);
    });

    it("plays the seconds that a row asked for, also outside the line's words", () => {
        const line = { fromSec: 20, toSec: 25 };
        const spoken = { fromSec: 0, toSec: 12.5 };
        expect(playedSpan({ line, spoken, asked: line, edgeSec: 0.4 })).toEqual({ startSec: 20, endSec: 25 });
        expect(playedSpan({ line, spoken, asked: undefined, edgeSec: 0.4 }).endSec).toBe(12.9);
    });

    it("keeps a line's own end, so a gap between recordings is not part of it", () => {
        const entries = [{ speaker: "A", text: "words", startSec: 10, endSec: 12 }];
        expect(ownLines(entries, [])[0]?.endSec).toBe(12);
    });

    it("gives an as-is replay the kept voices only when they are asked for", () => {
        const root = scratch();
        const to = join(root, "replay");
        mkdirSync(join(to, "evidence"), { recursive: true });
        const stage = (keptVoices: boolean) =>
            stageKeptVoices({
                from: join(root, "meeting"),
                to,
                lineVoices: join(root, "none.json"),
                asIs: true,
                armed: false,
                keptVoices,
                clone: () => {},
            });
        writeFileSync(join(to, "evidence", KEPT_DETECTIONS_FILE), "{}");
        stage(true);
        expect(existsSync(join(to, "evidence", KEPT_DETECTIONS_FILE))).toBe(true);
        stage(false);
        expect(existsSync(join(to, "evidence", KEPT_DETECTIONS_FILE))).toBe(false);
    });

    it("stops an arm that runs past its deadline, and names it", async () => {
        const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(30_000)"], { env: process.env });
        await expect(waitForArm(child, { arm: "arm-a", timeoutMs: 100 })).rejects.toThrow("arm-a");
        await child.exited;
        expect(child.killed).toBe(true);
    }, 10_000);

    it("checks --draws before it reads a meeting", async () => {
        const run = await runScript("../several-voices.ts", ["--draws", "Infinity"], scratch());
        expect(run.output).toContain("--draws");
        expect(run.output).not.toContain("--ledger");
    }, 60_000);

    it("refuses the live store also for a shard", async () => {
        const home = scratch();
        const script = join(import.meta.dir, "..", "evidence-parity.ts");
        const proc = Bun.spawn([process.execPath, "--no-env-file", script, "--shard", "[]"], {
            env: { ...process.env, HOME: home, GENESIS_TOOLS_HOME: home },
            stdout: "pipe",
            stderr: "pipe",
            signal: AbortSignal.timeout(60_000),
        });
        const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
        expect(stderr).toContain("Set GENESIS_TOOLS_HOME");
        expect(code).not.toBe(0);
    }, 60_000);
});

/** A home that stands for the user's own: a script that does not refuse it opens only this empty store. */
async function runOnOwnHome(script: string, argv: string[]) {
    const home = scratch();
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, script), ...argv], {
        env: { ...process.env, HOME: home, GENESIS_TOOLS_HOME: home },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(60_000),
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    return { code, stderr };
}

describe("what a benchmark refuses to open", () => {
    it.each(["../several-voices.ts", "../clock-steps.ts", "../own/frames.ts"])(
        "%s refuses the user's own home",
        async (script) => {
            const run = await runOnOwnHome(script, []);
            expect(run.stderr).toContain("Set GENESIS_TOOLS_HOME");
            expect(run.code).not.toBe(0);
        },
        60_000
    );

    it("refuses a scratch folder whose meetings lead to the user's own", async () => {
        const live = scratch();
        const linked = scratch();
        const clone = scratch();
        mkdirSync(join(live, ".genesis-tools", "meetings"), { recursive: true });
        mkdirSync(join(linked, ".genesis-tools"));
        symlinkSync(join(live, ".genesis-tools", "meetings"), join(linked, ".genesis-tools", "meetings"));
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: linked }, async () => {
            expect(() => requireScratchHome(live)).toThrow("leads to the user's home");
        });
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: clone }, async () => {
            expect(requireScratchHome(live)).toBe(clone);
        });
    });
});

describe("what a benchmark keeps for its next run", () => {
    const measureInto = (dir: string) => {
        const sound = join(dir, "sound.ogg");
        writeFileSync(sound, "one");
        let runs = 0;
        const run = (failed = 0, layout = "left-mic") =>
            cachedMeasure({
                cache: join(dir, "cache.json"),
                files: [sound],
                inputs: { layout },
                schema: z.number(),
                measure: async () => ({ value: ++runs, failed }),
            });
        return { sound, run };
    };

    it("measures again when a file or an input changes, or the kept file is damaged", async () => {
        const dir = scratch();
        const { sound, run } = measureInto(dir);
        expect([await run(), await run()]).toEqual([1, 1]);
        writeFileSync(sound, "longer");
        expect(await run()).toBe(2);
        expect(await run(0, "right-mic")).toBe(3);
        truncateSync(join(dir, "cache.json"), 5);
        expect(await run(0, "right-mic")).toBe(4);
    });

    it("saves nothing when a read failed", async () => {
        const { run } = measureInto(scratch());
        expect([await run(1), await run(), await run()]).toEqual([1, 2, 2]);
    });

    it("builds our side again when its kept file is cut off", () => {
        const folder = scratch();
        mkdirSync(join(folder, "evidence"));
        writeFileSync(join(folder, "evidence", "own-arm.json"), '{"startedAt":');
        expect(readOwnSide(folder)).toBeUndefined();
    });
});

describe("a meeting with nothing to measure", () => {
    it("does not count pictures that are all gone", () => {
        const folder = scratch();
        const clock = { holds: () => true };
        const rows = [{ at: "2026-01-01T00:00:00.000Z", file: "a.webp" }];
        expect(savedPictures(rows, { folder, clock })).toBe("no usable pictures");
        writeFileSync(join(folder, "a.webp"), "");
        expect(savedPictures(rows, { folder, clock })).toEqual([{ row: rows[0]!, path: join(folder, "a.webp") }]);
    });

    it("runs no arm when no meeting is ready", async () => {
        const root = scratch();
        const ledger = join(root, "ledger.json");
        writeJson(ledger, {
            version: 1,
            builtAt: "2026-01-01T00:00:00.000Z",
            lines: [],
            conflicts: [],
            duplicates: [],
        });
        const argv = ["run", "--scratch", root, "--bench", join(root, "bench"), "--ledger", ledger];
        const run = await runScript("../own/compare.ts", argv, root);
        expect(run.output).toContain("No meeting is ready");
        expect(run.output).not.toContain("finish.ts exited");
    }, 60_000);

    it("keeps the other meetings when the echo of one cannot be prepared", async () => {
        const home = scratch();
        const folder = join(home, ".genesis-tools", "meetings", "m1");
        mkdirSync(folder, { recursive: true });
        const at = "2026-01-01T10:00:00.000Z";
        writeJson(join(folder, "meeting.json"), {
            id: "m1",
            title: "Sync",
            start: at,
            createdAt: at,
            createdBy: "record",
            sources: { "no-such-source": { meetingId: "gone" } },
        });
        const run = await runScript("../evidence-parity.ts", ["--shard", '["m1"]'], home);
        expect(run.output).toContain('"echo":"failed: ');
        expect(run.code).toBe(0);
    }, 60_000);
});

describe("the naming options", () => {
    it("refuses a value outside the list before a model loads", async () => {
        const root = scratch();
        const run = await runScript("naming.ts", ["score", "--corpus", "own", "--library", "coldd"], root);
        expect(run.output).toContain('--library must be one of: cold, as-is (got "coldd")');
        expect(run.code).not.toBe(0);
    }, 60_000);
});
