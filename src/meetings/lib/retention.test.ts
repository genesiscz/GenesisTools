import { describe, expect, spyOn, test } from "bun:test";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { ui } from "@genesiscz/utils/cli/ui";
import { env } from "@genesiscz/utils/env";
import * as clones from "@genesiscz/utils/fs/clone";
import * as webp from "@genesiscz/utils/image/webp";
import { cwebpArgs, type WebpRunner } from "@genesiscz/utils/image/webp";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { PowerState } from "@genesiscz/utils/macos/power";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { protectsMeetingSourceAudio } from "@genesiscz/utils/meetings/source-audio-paths";
import * as pidfile from "@genesiscz/utils/process/pidfile";
import { backgroundPrefix } from "@genesiscz/utils/process/priority";
import * as removal from "@genesiscz/utils/rm";
import { matchPreset } from "@genesiscz/utils/rm/presets";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { Storage } from "@genesiscz/utils/storage/storage";
import { Command } from "commander";
import { registerFramesCommand } from "../commands/frames";
import * as frameCompress from "./frame-compress";
import {
    compressFrames,
    compressMeetingFrames,
    frameCwebpOptions,
    planFrameCompression,
    resetDueFrameCheck,
    startDueFrameCompression,
} from "./frame-compress";
import { CALL_RUNS_FILE, CALL_SHAPE_FILE } from "./own-recording/call-shape";
import { framesOnDisk } from "./recorder-shared";
import { capturesToPrune, pruneCapturesDaily, trashWithRm } from "./retention";

const DAY_MS = 86_400_000;
const now = Date.parse("2026-11-03T12:00:00.000Z");
let stores = 0;

function meetingWithCaptures(store: MeetingStore, id: string, ageDays: number): void {
    const folder = store.folder(id);
    mkdirSync(join(folder, "frames"), { recursive: true });
    writeFileSync(join(folder, "frames", "f1.jpg"), "x");
    // A read frame: a frame without OCR text keeps its picture (`picturesWithText`).
    writeFileSync(
        join(folder, "ocr.jsonl"),
        `${SafeJSON.stringify({ file: "frames/f1.jpg", at: "2026-09-01T10:00:00.000Z", text: "seen" })}\n`
    );
    writeFileSync(join(folder, "meeting.json"), "{}");
    const at = new Date(now - ageDays * DAY_MS);

    for (const path of [join(folder, "frames", "f1.jpg"), join(folder, "frames"), join(folder, "ocr.jsonl")]) {
        utimesSync(path, at, at);
    }
}

/** Whether a copy shares its blocks here: APFS clones a file, the ext4 of a Linux runner makes a real copy. */
function clonesFiles(folder: string): boolean {
    const source = join(folder, "clone-probe");
    writeFileSync(source, "x");
    const placed = clones.cloneOrCopy({ source, destination: `${source}.copy`, mode: 0o600, mayCopy: true });
    return placed === "cloned";
}

function fresh(): MeetingStore {
    stores += 1;
    return new MeetingStore(new Storage(`meetings-retention-${stores}`));
}

describe("capture retention", () => {
    test("permanent source audio stays outside every capture retention plan, even when older than the capture", () => {
        const store = fresh();
        const id = "2026-09-01_10-00-kept-source";
        meetingWithCaptures(store, id, 60);
        const folder = join(store.folder(id), "source-audio");
        mkdirSync(folder);
        const kept = join(folder, "digest.ogg");
        writeFileSync(kept, "permanent source audio");
        const at = new Date(now - 120 * DAY_MS);
        utimesSync(kept, at, at);
        utimesSync(folder, at, at);
        for (const days of [0, 1, 30, 59]) {
            const plans = capturesToPrune(store, { days, now });
            expect(plans).toHaveLength(1);
            expect(plans.flatMap((plan) => plan.paths).some((path) => path.includes("source-audio"))).toBe(false);
        }
        expect(readFileSync(kept, "utf8")).toBe("permanent source audio");
    });

    test("only the pictures of meetings past the days go, never the screen text, the record or a running recording", () => {
        const store = fresh();
        meetingWithCaptures(store, "2026-09-01_10-00-old", 60);
        meetingWithCaptures(store, "2026-09-02_10-00-recording", 60);
        meetingWithCaptures(store, "2026-11-01_10-00-new", 2);

        const plans = capturesToPrune(store, { days: 30, now, skip: "2026-09-02_10-00-recording" });

        expect(plans.map((plan) => plan.meetingId)).toEqual(["2026-09-01_10-00-old"]);
        expect(plans[0]?.paths).toEqual([join(store.folder("2026-09-01_10-00-old"), "frames")]);

        // Screen text whose pictures are gone (a meeting the pass already took) dates nothing and is planned no more.
        const textOnly = store.folder("2026-09-03_10-00-text-only");
        const old = new Date(now - 60 * DAY_MS);
        mkdirSync(textOnly, { recursive: true });
        writeFileSync(join(textOnly, "ocr.jsonl"), "{}\n");
        utimesSync(join(textOnly, "ocr.jsonl"), old, old);
        expect(capturesToPrune(store, { days: 30, now }).map((plan) => plan.meetingId)).not.toContain(
            "2026-09-03_10-00-text-only"
        );
    });

    test("the trees of the call window go with the pictures, and what the reader did stays", () => {
        const store = fresh();
        const old = "2026-09-01_10-00-old";
        meetingWithCaptures(store, old, 60);
        meetingWithCaptures(store, "2026-11-01_10-00-new", 2);

        for (const id of [old, "2026-11-01_10-00-new"]) {
            mkdirSync(join(store.folder(id), "evidence"), { recursive: true });
            writeFileSync(join(store.folder(id), CALL_SHAPE_FILE), "{}");
            writeFileSync(join(store.folder(id), CALL_RUNS_FILE), "{}");
        }

        expect(capturesToPrune(store, { days: 30, now }).map((plan) => [plan.meetingId, plan.paths])).toEqual([
            [old, [join(store.folder(old), "frames"), join(store.folder(old), CALL_SHAPE_FILE)]],
        ]);
    });

    test("recorded sound stays while audioRetentionDays is unset, and goes after its own newest file when set", () => {
        const store = fresh();
        const id = "2026-09-01_10-00-sound";
        meetingWithCaptures(store, id, 60);
        const folder = store.folder(id);
        const audio = join(folder, "audio");
        mkdirSync(audio);
        writeFileSync(join(audio, "piece-mic.m4a"), "audio fixture");
        writeFileSync(join(folder, "audio.jsonl"), "{}\n");
        const old = new Date(now - 60 * DAY_MS);

        for (const path of [join(audio, "piece-mic.m4a"), audio, join(folder, "audio.jsonl")]) {
            utimesSync(path, old, old);
        }

        const kept = capturesToPrune(store, { days: 30, now })[0]?.paths ?? [];
        expect(kept.map((path) => relative(folder, path))).toEqual(["frames"]);
        expect(kept.some((path) => path.startsWith(audio))).toBe(false);
        expect(capturesToPrune(store, { days: 30, audioDays: 90, now })[0]?.paths).toEqual([join(folder, "frames")]);
        expect(capturesToPrune(store, { days: 30, audioDays: 30, now })[0]?.paths).toEqual([
            join(folder, "frames"),
            audio,
            join(folder, "audio.jsonl"),
        ]);
    });

    test("cleanup presets leave a meeting's recorded sound alone until audioRetentionDays is set", async () => {
        const home = mkdtempSync(join(tmpdir(), "sound-protect-"));
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const meeting = toolDataDir("meetings", "2026-11-01_10-00-sound");
            const configPath = toolDataDir("meetings", "config.json");
            mkdirSync(join(meeting, "audio"), { recursive: true });
            writeFileSync(join(meeting, "audio", "piece-mic.m4a"), "audio fixture");
            writeFileSync(join(meeting, "audio.jsonl"), "{}\n");
            mkdirSync(join(meeting, "frames"));
            expect(protectsMeetingSourceAudio(join(meeting, "audio"))).toBe(true);
            expect(protectsMeetingSourceAudio(join(meeting, "audio", "piece-mic.m4a"))).toBe(true);
            expect(protectsMeetingSourceAudio(join(meeting, "audio.jsonl"))).toBe(true);
            expect(protectsMeetingSourceAudio(join(meeting, "frames"))).toBe(false);
            // The preset itself, not only the predicate: the sound folder is never nominated, the frames still are.
            const preset = { id: "meeting-folders", description: "fixture", names: ["audio", "frames"] };
            expect(matchPreset(join(meeting, "audio"), [preset])).toBeNull();
            expect(matchPreset(join(meeting, "frames"), [preset])).toBe(preset);
            // A value the config schema refuses (it takes a positive integer) keeps the protection.
            for (const refused of [0.5, Number.MAX_SAFE_INTEGER + 1]) {
                writeFileSync(configPath, SafeJSON.stringify({ global: { capture: { audioRetentionDays: refused } } }));
                expect(protectsMeetingSourceAudio(join(meeting, "audio"))).toBe(true);
                expect(matchPreset(join(meeting, "audio"), [preset])).toBeNull();
            }
            writeFileSync(configPath, SafeJSON.stringify({ global: { capture: { audioRetentionDays: 60 } } }));
            expect(protectsMeetingSourceAudio(join(meeting, "audio"))).toBe(false);
            expect(matchPreset(join(meeting, "audio"), [preset])).toBe(preset);
            expect(protectsMeetingSourceAudio(join(meeting, "source-audio"))).toBe(true);
        });
    });

    test("audio-only captures expire using the newest audio file timestamp", () => {
        const store = fresh();
        const id = "audio-only";
        const folder = store.folder(id);
        const audio = join(folder, "audio");
        mkdirSync(audio, { recursive: true });
        const track = join(audio, "mic.m4a");
        const ledger = join(folder, "audio.jsonl");
        writeFileSync(track, "audio fixture");
        writeFileSync(ledger, "{}\n");
        const old = new Date(now - 60 * DAY_MS);
        const recent = new Date(now - 2 * DAY_MS);
        utimesSync(ledger, old, old);
        utimesSync(audio, old, old);
        utimesSync(track, recent, recent);
        expect(capturesToPrune(store, { days: 30, audioDays: 30, now })).toEqual([]);
        utimesSync(track, old, old);
        expect(capturesToPrune(store, { days: 30, now })).toEqual([]);
        expect(capturesToPrune(store, { days: 30, audioDays: 30, now })[0]?.paths).toEqual([audio, ledger]);
        expect(capturesToPrune(store, { days: 30, audioDays: 30, now, skip: id })).toEqual([]);
    });

    test("an unreadable audio folder stops the pass instead of pruning on partial evidence", () => {
        const store = fresh();
        const folder = store.folder("unreadable-audio");
        const audio = join(folder, "audio");
        mkdirSync(audio, { recursive: true });
        writeFileSync(join(audio, "mic.m4a"), "audio fixture");
        const old = new Date(now - 60 * DAY_MS);
        utimesSync(audio, old, old);
        chmodSync(audio, 0o000);

        try {
            expect(() => capturesToPrune(store, { days: 30, audioDays: 30, now })).toThrow();
        } finally {
            chmodSync(audio, 0o755);
        }
    });

    test("the daily pass runs once a day and hands the paths to the trash", () => {
        const store = fresh();
        meetingWithCaptures(store, "2026-09-01_10-00-old", 60);
        const trashed: string[][] = [];
        const trash = (paths: string[]) => {
            trashed.push(paths);
            return "batch-1";
        };

        const first = pruneCapturesDaily(store, { days: 30, now, trash });
        expect(first?.batch).toBe("batch-1");
        // This trash moved nothing, so the pass names what it left: a pass that removes nothing never reads as done.
        expect(first?.left).toEqual([join(store.folder("2026-09-01_10-00-old"), "frames")]);
        expect(pruneCapturesDaily(store, { days: 30, now: now + DAY_MS / 2, trash })).toBeUndefined();
        expect(pruneCapturesDaily(store, { days: 30, now: now + DAY_MS, trash })?.plans).toHaveLength(1);
        expect(trashed).toHaveLength(2);

        const taken = pruneCapturesDaily(store, {
            days: 30,
            now: now + 2 * DAY_MS,
            trash: (paths) => {
                for (const path of paths) {
                    renameSync(path, `${path}.taken`);
                }

                return "batch-2";
            },
        });
        expect(taken?.left).toEqual([]);
        expect(existsSync(join(store.folder("2026-09-01_10-00-old"), "ocr.jsonl"))).toBe(true);
    });
});

test("retention leaves approval-required tracked files untouched", () => {
    const move = spyOn(removal, "moveToTrash").mockImplementation(() => {
        throw new Error("must not move a tracked file");
    });

    try {
        expect(trashWithRm([import.meta.path])).toBeNull();
        expect(move).not.toHaveBeenCalled();
    } finally {
        move.mockRestore();
    }
});

test("the daily pass moves a store path that no rule names, and keeps one that a rule asks about", () => {
    const { target } = removal.planRemoval(
        [import.meta.path],
        removal.defaultRuleContext(removal.loadRmConfig(), removal.rmCallerFromRuntime(), process.cwd())
    )[0]!;
    const planned = (name: string, verdict: removal.RmPlanItem["verdict"]) => ({
        target: { ...target, path: `/store/m1/${name}` },
        verdict,
    });
    const plan = spyOn(removal, "planRemoval").mockReturnValue([
        planned("frames", { kind: "ask", rule: "default", reason: "no rule allows it" }),
        planned("recording.json", { kind: "allow", rule: "root", reason: "a trusted root" }),
        planned("audio", { kind: "ask", rule: "git-tracked", reason: "tracked by git" }),
        planned("cache", { kind: "ask", rule: "default", reason: "a live cache", stayInPlace: "a live cache" }),
        planned("proxy.mp4", { kind: "deny", rule: "hard-deny", reason: "never" }),
    ]);
    const moved: string[] = [];
    const move = spyOn(removal, "moveToTrash").mockImplementation((requests) => {
        moved.push(...requests.map((request) => request.target.path));
        return null;
    });
    const drain = spyOn(removal, "kickDrainer").mockImplementation(() => undefined);

    try {
        trashWithRm(["/store/m1"]);
        expect(moved).toEqual(["/store/m1/frames", "/store/m1/recording.json"]);
    } finally {
        plan.mockRestore();
        move.mockRestore();
        drain.mockRestore();
    }
});

describe("capture retention of frames without text", () => {
    test("a meeting past its retention keeps the picture of every frame that has no OCR text", () => {
        const store = fresh();
        const id = "2025-09-01_10-00-unread";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg", "b-d1.jpg"]);
        const ocrFile = join(folder, "ocr.jsonl");
        const rows = readFileSync(ocrFile, "utf8").trim().split("\n");
        rows[1] = SafeJSON.stringify({
            file: "frames/b-d1.jpg",
            at: "2026-11-03T10:00:00.000Z",
            text: "",
            blocks: [],
            failed: "no answer",
            attempts: 3,
        });
        writeFileSync(ocrFile, `${rows.join("\n")}\n`);
        const old = new Date(now - 400 * DAY_MS);

        for (const path of [join(folder, "frames"), join(folder, "frames.jsonl"), ocrFile]) {
            utimesSync(path, old, old);
        }

        const plan = capturesToPrune(store, { days: 365, now }).find((one) => one.meetingId === id);
        expect(plan?.paths.map((path) => relative(folder, path))).toContain("frames/a-d1.jpg");
        expect(plan?.paths.map((path) => relative(folder, path))).not.toContain("frames");
        expect(plan?.paths.map((path) => relative(folder, path))).not.toContain("frames/b-d1.jpg");
    });
});

describe("capture retention of the editor files", () => {
    test("they go with an old capture, a newer proxy keeps nothing, and leftovers are dated by themselves", () => {
        const store = fresh();
        meetingWithCaptures(store, "2026-09-01_10-00-edited", 60);

        for (const name of ["recording.json", "proxy.mp4", "proxy.transcript.json"]) {
            // Written now, after the test's clock: opening the editor late must not keep the frames.
            writeFileSync(join(store.folder("2026-09-01_10-00-edited"), name), "x");
        }

        for (const [id, ageDays] of [
            ["2026-09-03_10-00-leftover", 60],
            ["2026-11-01_10-00-recent-leftover", 2],
        ] as const) {
            const folder = store.folder(id);
            mkdirSync(folder, { recursive: true });
            writeFileSync(join(folder, "proxy.mp4"), "x");
            const at = new Date(now - ageDays * DAY_MS);
            utimesSync(join(folder, "proxy.mp4"), at, at);
        }

        const plans = capturesToPrune(store, { days: 30, now })
            .map((plan) => [plan.meetingId, plan.paths.map((path) => relative(store.folder(plan.meetingId), path))])
            .sort();

        expect(plans).toEqual([
            ["2026-09-01_10-00-edited", ["frames", "recording.json", "proxy.mp4", "proxy.transcript.json"]],
            ["2026-09-03_10-00-leftover", ["proxy.mp4"]],
        ]);
    });
});

/** The start of a JPEG that says it is 64 x 48; `fill` makes each frame's bytes its own. */
function fakeJpeg(fill: string): Buffer {
    const header = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 48, 0x00, 64, 0x01, 0x01,
        0x11, 0x00,
    ]);
    return Buffer.concat([header, Buffer.from(fill)]);
}

/** A WebP container of `size` bytes that says it is `width` x `height` (a VP8X header, then a VP8 chunk of filler). */
function fakeWebp(width: number, height: number, size: number): Buffer {
    const total = Math.max(40, size + (size % 2));
    const header = Buffer.alloc(38);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(total - 8, 4);
    header.write("WEBP", 8, "ascii");
    header.write("VP8X", 12, "ascii");
    header.writeUInt32LE(10, 16);
    header.writeUIntLE(width - 1, 24, 3);
    header.writeUIntLE(height - 1, 27, 3);
    header.write("VP8 ", 30, "ascii");
    header.writeUInt32LE(total - 38, 34);
    return Buffer.concat([header, Buffer.alloc(total - 38)]);
}

/** A meeting whose frames each have a row in frames.jsonl and recording.json, and an OCR row for the names in `ocr`. */
function meetingWithFrames(
    store: MeetingStore,
    id: string,
    names: string[],
    ocr: string[] = names,
    changes: Array<[reason: string, changePercent: number]> = []
): string {
    const folder = store.folder(id);
    mkdirSync(join(folder, "frames"), { recursive: true });
    writeFileSync(join(folder, "meeting.json"), "{}");
    const row = (name: string) => ({
        file: `frames/${name}`,
        at: "2026-11-03T10:00:00.000Z",
        displayId: 1,
        changePercent: changes[names.indexOf(name)]?.[1] ?? 100,
        reason: changes[names.indexOf(name)]?.[0] ?? "first",
    });

    for (const name of names) {
        writeFileSync(join(folder, "frames", name), fakeJpeg(name));
    }

    writeFileSync(
        join(folder, "frames.jsonl"),
        names.map((name) => `${SafeJSON.stringify({ ...row(name), motionBoxes: [] })}\n`).join("")
    );
    writeFileSync(
        join(folder, "ocr.jsonl"),
        ocr
            .map(
                (name) =>
                    `${SafeJSON.stringify({ ...row(name), text: `a terminal shows "file":"frames/${name}"`, blocks: [] })}\n`
            )
            .join("")
    );
    writeFileSync(
        join(folder, "recording.json"),
        SafeJSON.stringify({ version: 1, frames: names.map((name) => ({ file: `frames/${name}`, atMs: 0 })) }, null, 2)
    );
    return folder;
}

describe("frame compression", () => {
    const settings = {
        enabled: true,
        maxKb: 200,
        quality: 80,
        afterMinutes: 60,
        sharpYuv: false,
        method: 1,
        siblingPercent: 0,
    };
    const run: WebpRunner = async ({ quality }) => fakeWebp(64, 48, quality * 10);

    test("frames become WebP, every row names the WebP, the JPEGs go, and the meeting keeps its age", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-encoded";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg", "b-d2.jpg"]);
        const old = new Date(now - 40 * DAY_MS);

        for (const path of [join(folder, "frames"), join(folder, "frames.jsonl"), join(folder, "ocr.jsonl")]) {
            utimesSync(path, old, old);
        }

        const result = await compressMeetingFrames({ store, meetingId: id, settings, run, now });

        expect(result).toMatchObject({ frames: 2, encoded: 2, cloned: 0, over: 0, failed: [], rows: 6 });
        expect(result.bytesAfter).toBe(1600);
        expect(readdirSync(join(folder, "frames")).sort()).toEqual(["a-d1.webp", "b-d2.webp"]);
        expect(readFileSync(join(folder, "frames.jsonl"), "utf8")).toContain('{"file":"frames/a-d1.webp"');
        const ocr = readFileSync(join(folder, "ocr.jsonl"), "utf8");
        expect(ocr).toContain('{"file":"frames/b-d2.webp"');
        // What the screen showed is text, not a row's own file: it stays as it was read.
        expect(ocr).toContain('\\"file\\":\\"frames/b-d2.jpg\\"');
        expect(readFileSync(join(folder, "recording.json"), "utf8")).not.toContain(".jpg");
        expect(framesOnDisk(join(folder, "frames"))).toMatchObject({
            frames: 2,
            perDisplay: new Map([
                [1, 1],
                [2, 1],
            ]),
        });
        // Capture retention dates a meeting by these times: the pass must not make an old meeting young.
        expect(statSync(join(folder, "frames")).mtimeMs).toBe(old.getTime());
        expect(statSync(join(folder, "ocr.jsonl")).mtimeMs).toBe(old.getTime());
        expect(capturesToPrune(store, { days: 30, now }).map((plan) => plan.meetingId)).toEqual([id]);
        expect(planFrameCompression({ store, meetingId: id }).skip).toBe("no-frames");
    });

    test("a meeting waits while a frame has no OCR row or a failed read has a try left, and while its capture is young", async () => {
        const store = fresh();
        const id = "2026-11-03_10-00-waiting";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg", "b-d1.jpg"], ["a-d1.jpg"]);

        expect((await compressMeetingFrames({ store, meetingId: id, settings, run, ignoreAge: true })).skip).toBe(
            "ocr-pending"
        );

        // A failed read that the worker tries again holds the meeting too; one with no try left does not.
        const ocrFile = join(folder, "ocr.jsonl");
        const read = readFileSync(ocrFile, "utf8");
        const failedRow = (attempts: number) =>
            `${SafeJSON.stringify({ file: "frames/b-d1.jpg", at: "2026-11-03T10:00:00.000Z", text: "", blocks: [], failed: "no answer", attempts })}\n`;
        writeFileSync(ocrFile, read + failedRow(1));
        expect(planFrameCompression({ store, meetingId: id }).skip).toBe("ocr-pending");
        writeFileSync(ocrFile, read + failedRow(3));
        expect(planFrameCompression({ store, meetingId: id }).skip).toBeUndefined();

        meetingWithFrames(store, id, ["a-d1.jpg", "b-d1.jpg"]);

        expect((await compressMeetingFrames({ store, meetingId: id, settings, run })).skip).toBe("recent");
        expect(readdirSync(join(folder, "frames")).sort()).toEqual(["a-d1.jpg", "b-d1.jpg"]);
    });

    test("a copy of a meeting takes the WebP of the same frame instead of a second encode", async () => {
        const store = fresh();
        meetingWithFrames(store, "2026-09-01_10-00-original", ["a-d1.jpg", "b-d1.jpg"]);
        meetingWithFrames(store, "2026-09-01_10-00-copy", ["a-d1.jpg", "b-d1.jpg"]);
        let runs = 0;

        const dry = await compressFrames({ store, settings, dryRun: true });
        expect(dry.plans.map((plan) => [plan.meetingId, plan.frames])).toEqual([
            ["2026-09-01_10-00-copy", 2],
            ["2026-09-01_10-00-original", 2],
        ]);
        expect(readdirSync(join(store.folder("2026-09-01_10-00-copy"), "frames")).sort()).toEqual([
            "a-d1.jpg",
            "b-d1.jpg",
        ]);

        const result = await compressFrames({
            store,
            settings,
            run: async (input) => {
                runs++;
                return run(input);
            },
        });

        expect(runs).toBe(2);
        expect(result.meetings.reduce((sum, one) => sum + one.encoded, 0)).toBe(2);
        const placed = clonesFiles(store.folder("2026-09-01_10-00-original")) ? "cloned" : "copied";
        expect(result.meetings.reduce((sum, one) => sum + one[placed], 0)).toBe(2);
        expect(readdirSync(join(store.folder("2026-09-01_10-00-original"), "frames")).sort()).toEqual([
            "a-d1.webp",
            "b-d1.webp",
        ]);
        expect(readdirSync(join(store.folder("2026-09-01_10-00-copy"), "frames")).sort()).toEqual([
            "a-d1.webp",
            "b-d1.webp",
        ]);
    });

    test("a frame of a small change takes the last kept frame's picture; its own rows and text stay", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-siblings";
        // 2 + 3 + 4 stays under 10, so b to d take a's picture; e brings the sum to 11 and keeps its own; f takes e's.
        const folder = meetingWithFrames(
            store,
            id,
            ["a-d1.jpg", "b-d1.jpg", "c-d1.jpg", "d-d1.jpg", "e-d1.jpg", "f-d1.jpg"],
            undefined,
            [
                ["first", 100],
                ["change", 2],
                ["change", 3],
                ["change", 4],
                ["change", 2],
                ["change", 3],
            ]
        );
        const encoded: string[] = [];

        const result = await compressMeetingFrames({
            store,
            meetingId: id,
            settings: { ...settings, siblingPercent: 10 },
            ignoreAge: true,
            run: async ({ source }) => {
                encoded.push(basename(source));
                return Buffer.concat([fakeWebp(64, 48, 800), Buffer.from(basename(source))]);
            },
        });

        expect(encoded.sort()).toEqual(["a-d1.jpg", "e-d1.jpg"]);
        expect(result).toMatchObject({ frames: 6, encoded: 2, dropped: 4, failed: [] });
        const picture = (name: string) => readFileSync(join(folder, "frames", name));
        expect(picture("d-d1.webp")).toEqual(picture("a-d1.webp"));
        expect(picture("f-d1.webp")).toEqual(picture("e-d1.webp"));
        // Two pictures take space; the four that share one do too where the file system cannot clone.
        const taking = clonesFiles(folder) ? 2 : 6;
        expect(result.bytesAfter).toBe(statSync(join(folder, "frames", "a-d1.webp")).size * taking);
        // The timeline keeps every frame, and each frame keeps the text read from its own JPEG.
        expect(readFileSync(join(folder, "frames.jsonl"), "utf8").trim().split("\n")).toHaveLength(6);
        const ocr = readFileSync(join(folder, "ocr.jsonl"), "utf8");
        expect(ocr).toContain('{"file":"frames/c-d1.webp"');
        expect(ocr).toContain('a terminal shows \\"file\\":\\"frames/c-d1.jpg\\"');
        expect(readdirSync(join(folder, "frames")).filter((name) => name.endsWith(".jpg"))).toEqual([]);
    });

    test("a frame whose read found no text keeps its own picture and starts a new sum", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-untexted";
        const names = ["a-d1.jpg", "b-d1.jpg", "c-d1.jpg", "d-d1.jpg"];
        const folder = meetingWithFrames(store, id, names, undefined, [
            ["first", 100],
            ["change", 2],
            ["change", 3],
            ["change", 2],
        ]);
        const ocrFile = join(folder, "ocr.jsonl");
        const rows = readFileSync(ocrFile, "utf8").trim().split("\n");
        rows[2] = SafeJSON.stringify({
            file: "frames/c-d1.jpg",
            at: "2026-11-03T10:00:00.000Z",
            text: "",
            blocks: [],
            failed: "no answer",
            attempts: 3,
        });
        writeFileSync(ocrFile, `${rows.join("\n")}\n`);
        const encoded: string[] = [];

        await compressMeetingFrames({
            store,
            meetingId: id,
            settings: { ...settings, siblingPercent: 10 },
            ignoreAge: true,
            run: async (input) => {
                encoded.push(basename(input.source));
                return run(input);
            },
        });

        expect(encoded.sort()).toEqual(["a-d1.jpg", "c-d1.jpg"]);
    });

    test("the meeting pass and the store pass encode with the settings: -m 1 and no -sharp_yuv by default", () => {
        const defaults = meetingsConfigSchema.parse({}).global.capture.frameCompression;
        expect(cwebpArgs({ ...frameCwebpOptions(defaults), source: "a.jpg", quality: 80 })).toEqual([
            "cwebp",
            "-quiet",
            "-q",
            "80",
            "-m",
            "1",
            "-metadata",
            "icc",
            "a.jpg",
            "-o",
            "-",
        ]);
        expect(frameCwebpOptions({ ...defaults, sharpYuv: true }, true)).toMatchObject({ sharpYuv: true, method: 1 });
        // The background wrapper is macOS only, so elsewhere the prefix is empty.
        expect(frameCwebpOptions(defaults, true).prefix).toEqual(backgroundPrefix());
    });

    test("the originals of a batch are gone before the next batch is encoded", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-batches";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg", "b-d1.jpg", "c-d1.jpg"]);
        const left: string[][] = [];

        const result = await compressMeetingFrames({
            store,
            meetingId: id,
            settings,
            ignoreAge: true,
            batchSize: 2,
            run: async (input) => {
                left.push(
                    readdirSync(join(folder, "frames"))
                        .filter((name) => name.endsWith(".jpg"))
                        .sort()
                );
                return run(input);
            },
        });

        expect(result).toMatchObject({ frames: 3, encoded: 3, failed: [] });
        expect(left.at(-1)).toEqual(["c-d1.jpg"]);
    });

    test("a pass that died after the encode is finished by the next one without a second encode", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-half";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg"]);
        writeFileSync(join(folder, "frames", "a-d1.webp"), fakeWebp(64, 48, 500));
        writeFileSync(join(folder, "frames", ".b-d1.webp.part"), "torn");
        // Until the rows name the WebP, the JPEG beside it is still the one frame.
        expect(framesOnDisk(join(folder, "frames")).frames).toBe(1);

        const result = await compressMeetingFrames({
            store,
            meetingId: id,
            settings,
            ignoreAge: true,
            run: async () => {
                throw new Error("no encode is due");
            },
        });

        expect(result).toMatchObject({ frames: 1, finished: 1, encoded: 0, rows: 3, failed: [] });
        expect(readdirSync(join(folder, "frames"))).toEqual(["a-d1.webp"]);
    });

    test("a frame whose encode gives no whole picture of its size keeps its JPEG and its rows", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-broken";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg", "b-d1.jpg"]);

        const result = await compressMeetingFrames({
            store,
            meetingId: id,
            settings,
            ignoreAge: true,
            run: async ({ source }) => (source.endsWith("a-d1.jpg") ? fakeWebp(64, 48, 300) : fakeWebp(32, 24, 300)),
        });

        expect(result).toMatchObject({ frames: 1, encoded: 1 });
        expect(result.failed.map((one) => one.file)).toEqual(["b-d1.jpg"]);
        expect(readdirSync(join(folder, "frames")).sort()).toEqual(["a-d1.webp", "b-d1.jpg"]);
        expect(readFileSync(join(folder, "frames.jsonl"), "utf8")).toContain('{"file":"frames/b-d1.jpg"');
        expect(readFileSync(join(folder, "ocr.jsonl"), "utf8")).toContain('{"file":"frames/a-d1.webp"');
    });

    test("a pass that stopped between two row files is finished by the next one", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-half-renamed";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg"]);
        writeFileSync(join(folder, "frames", "a-d1.webp"), fakeWebp(64, 48, 500));
        const index = join(folder, "frames.jsonl");
        writeFileSync(index, readFileSync(index, "utf8").replace("a-d1.jpg", "a-d1.webp"));

        const result = await compressMeetingFrames({ store, meetingId: id, settings, run, ignoreAge: true });

        expect(result).toMatchObject({ frames: 1, finished: 1, failed: [] });
        expect(result.skip).toBeUndefined();
        expect(readFileSync(join(folder, "ocr.jsonl"), "utf8")).toContain('{"file":"frames/a-d1.webp"');
    });

    test("a volume that cannot clone counts a full copy as its own bytes, never as a shared clone", async () => {
        const store = fresh();
        meetingWithFrames(store, "2026-09-01_10-00-original", ["a-d1.jpg"]);
        meetingWithFrames(store, "2026-09-02_10-00-copy", ["a-d1.jpg"]);
        meetingWithFrames(
            store,
            "2026-09-03_10-00-small-change",
            ["b-d1.jpg", "c-d1.jpg"],
            ["b-d1.jpg", "c-d1.jpg"],
            [
                ["first", 100],
                ["change", 1],
            ]
        );
        const original = clones.cloneOrCopy;
        const spy = spyOn(clones, "cloneOrCopy").mockImplementation((options) =>
            original({ ...options, mayClone: false })
        );

        try {
            const result = await compressFrames({ store, settings: { ...settings, siblingPercent: 5 }, run });

            expect(result.meetings[1]).toMatchObject({ frames: 1, cloned: 0, copied: 1 });
            expect(result.meetings[2]).toMatchObject({ frames: 2, dropped: 1, bytesAfter: 1600 });
        } finally {
            spy.mockRestore();
        }
    });

    test("the OCR claim is released when the frames folder goes away right after it", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-gone";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg"]);
        const original = pidfile.claimPidFile;
        const spy = spyOn(pidfile, "claimPidFile").mockImplementation(async (path, options) => {
            const claim = await original(path, options);
            renameSync(join(folder, "frames"), join(folder, "frames-away"));
            return claim;
        });

        try {
            await expect(
                compressMeetingFrames({ store, meetingId: id, settings, run, ignoreAge: true })
            ).rejects.toThrow("ENOENT");
        } finally {
            spy.mockRestore();
        }

        expect(existsSync(join(folder, "ocr.pid"))).toBe(false);
    });

    test("the command refuses --all with --due, fails in JSON too, and says why a named meeting waits", async () => {
        const counts = { frames: 0, encoded: 0, cloned: 0, copied: 0, finished: 0, dropped: 0, over: 0 };
        const sizes = { bytesBefore: 0, bytesAfter: 0, rows: 0 };
        const id = "2026-09-01_10-00-named";
        const resolve = spyOn(MeetingStore.prototype, "resolve").mockReturnValue({ id } as MeetingRecord);
        const installed = spyOn(webp, "cwebpInstalled").mockReturnValue(true);
        const pass = spyOn(frameCompress, "compressFrames");
        const printed = spyOn(out, "result").mockImplementation(() => {});
        const info = spyOn(ui, "info").mockImplementation(() => {});
        const compress = async (...args: string[]) => {
            process.exitCode = 0;
            const program = new Command().exitOverride();
            registerFramesCommand(program);
            await program.parseAsync(["frames", "compress", ...args], { from: "user" });
            return process.exitCode;
        };

        try {
            pass.mockResolvedValue({ dryRun: false, meetings: [], plans: [] });
            expect(await compress("--all", "--due")).toBe(1);
            expect(pass).not.toHaveBeenCalled();

            const failed = [{ file: "a-d1.jpg", error: "cwebp failed" }];
            pass.mockResolvedValue({
                dryRun: false,
                meetings: [{ meetingId: id, ...counts, ...sizes, failed }],
                plans: [],
            });
            expect(await compress(id, "--json")).toBe(1);
            expect(printed).toHaveBeenCalledTimes(1);

            pass.mockResolvedValue({
                dryRun: true,
                meetings: [],
                plans: [{ meetingId: id, frames: 0, bytes: 0, skip: "no-frames" }],
            });
            await compress(id, "--dry-run");
            expect(info.mock.calls.map((call) => String(call[0])).join("\n")).toContain("waits (no-frames)");
        } finally {
            for (const spy of [resolve, installed, pass, printed, info]) {
                spy.mockRestore();
            }

            process.exitCode = 0;
        }
    });

    test("the watcher starts one background pass for a ready meeting, on wall power and with cwebp only", async () => {
        const store = fresh();
        const id = "2026-09-01_10-00-ready";
        const folder = meetingWithFrames(store, id, ["a-d1.jpg"]);
        const old = new Date(Date.now() - 2 * 3_600_000);

        for (const path of [join(folder, "frames"), join(folder, "frames.jsonl"), join(folder, "ocr.jsonl")]) {
            utimesSync(path, old, old);
        }

        let started = 0;
        const look = (overrides: { installed?: () => boolean; readPower?: () => Promise<PowerState | null> }) => {
            resetDueFrameCheck();
            return startDueFrameCompression(store, {
                start: () => {
                    started++;
                },
                installed: () => true,
                readPower: async () => ({ source: "ac", batteryPercent: 90 }),
                ...overrides,
            });
        };

        expect(await look({ readPower: async () => ({ source: "battery", batteryPercent: 90 }) })).toEqual([]);
        // A power read that failed says nothing about wall power, so the pass waits.
        expect(await look({ readPower: async () => null })).toEqual([]);
        expect(await look({ installed: () => false })).toEqual([]);
        expect(started).toBe(0);
        expect(await look({})).toEqual([id]);
        expect(started).toBe(1);
        // Within 10 minutes of a look the watcher does not look again.
        expect(await startDueFrameCompression(store, { start: () => started++ })).toBeUndefined();
        expect(started).toBe(1);
    });
});
