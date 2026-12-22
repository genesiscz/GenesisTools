import { describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as joinModule from "@genesiscz/utils/video/join-tracks";
import * as mediaModule from "@genesiscz/utils/video/media-facts";
import * as streamModule from "../../stream/download";
import { downloadYoutube } from "./download";
import {
    buildYtDlpArgs,
    canStartFromBeginning,
    captureLabel,
    FragmentTally,
    finishedTrackFile,
    formatSelector,
    fragmentHoles,
    outputName,
    parseMeta,
    parseProgress,
    safeFileName,
    skippedFragment,
} from "./plan";

describe("youtube download plan", () => {
    it("reads the details yt-dlp prints and keeps tabs inside a title", () => {
        expect(parseMeta("abc123\tpost_live\tNews\tOne\ttwo")).toEqual({
            id: "abc123",
            liveStatus: "post_live",
            channel: "News",
            title: "One\ttwo",
        });
        expect(parseMeta("abc123\tsurprise\t\tTitle").liveStatus).toBe("unknown");
        expect(() => parseMeta("nonsense")).toThrow("no video details");
    });

    it("refuses a video id that would leave the output folder", () => {
        expect(() => parseMeta("../../elsewhere\tnot_live\tNews\tTitle")).toThrow("no file name");
        expect(() => parseMeta("..\tnot_live\tNews\tTitle")).toThrow("no file name");
    });

    it("takes a live stream and its replay from the start, nothing else", () => {
        expect(["is_live", "post_live"].every((status) => canStartFromBeginning(status as never))).toBe(true);
        expect(["not_live", "was_live", "is_upcoming", "unknown"].some((s) => canStartFromBeginning(s as never))).toBe(
            false
        );
    });

    it("selects video by height and rejects a bad quality", () => {
        expect(formatSelector({ kind: "video", quality: "best" })).toBe("bv*");
        expect(formatSelector({ kind: "video", quality: "720" })).toBe("bv*[height<=720]");
        expect(formatSelector({ kind: "audio", quality: "720" })).toBe("ba");
        expect(() => formatSelector({ kind: "video", quality: "hd" })).toThrow("--quality");
    });

    it("adds --live-from-start only when asked", () => {
        const base = { kind: "video" as const, url: "u", partsDir: "/p", quality: "best", fragments: 8, live: false };
        expect(buildYtDlpArgs({ ...base, fromStart: true })).toContain("--live-from-start");
        expect(buildYtDlpArgs({ ...base, fromStart: false })).not.toContain("--live-from-start");
        expect(buildYtDlpArgs({ ...base, fromStart: false })).toContain("/p/video.%(ext)s");
    });

    it("fails on a missing fragment, except in a broadcast still on air whose last fragment is not there yet", () => {
        const base = {
            kind: "audio" as const,
            url: "u",
            partsDir: "/p",
            quality: "best",
            fragments: 8,
            fromStart: true,
        };
        expect(buildYtDlpArgs({ ...base, live: false })).toContain("--abort-on-unavailable-fragments");
        expect(buildYtDlpArgs({ ...base, live: true })).not.toContain("--abort-on-unavailable-fragments");
    });

    it("reads progress lines with and without fragments", () => {
        expect(parseProgress("[download]  62.8% of ~ 219.35MiB at  625.27KiB/s ETA 02:12 (frag 4047/6443)")).toEqual({
            percent: 62.8,
            fragments: { done: 4047, total: 6443 },
        });
        expect(parseProgress("[download] 100% of 1.20MiB in 00:00:02")).toEqual({ percent: 100, fragments: undefined });
        expect(parseProgress("[download]  339.22MiB at    2.72MiB/s (00:02:06) (frag 4340)")).toEqual({
            percent: null,
            fragments: { done: 4340, total: null },
        });
        expect(parseProgress("[youtube] abc: Downloading webpage")).toBeNull();
        expect(
            parseProgress("[download] Got error: HTTP Error 404: Not Found. Retrying fragment 4 (1/10)...")
        ).toBeNull();
    });

    it("never takes a part or bookkeeping file as a finished track", () => {
        const names = ["video.mp4.part", "video.mp4.ytdl", "video.mp4.part-Frag3.part", "audio.m4a", "video.mp4"];
        expect(finishedTrackFile({ names, kind: "video" })).toBe("video.mp4");
        expect(finishedTrackFile({ names: names.slice(0, 3), kind: "video" })).toBeUndefined();
        expect(finishedTrackFile({ names, kind: "audio" })).toBe("audio.m4a");
    });

    it("makes a safe output name", () => {
        expect(safeFileName('a/b:c*d?"e')).toBe("a b c d e");
        expect(safeFileName("tab\there\nnew")).toBe("tab here new");
        expect(safeFileName("x".repeat(300)).length).toBe(180);
        expect(outputName({ id: "ID", liveStatus: "not_live", channel: "Chan", title: "A: B" })).toBe(
            "Chan - A B [ID].mp4"
        );
    });
});

/**
 * Two recorded yt-dlp logs, cut down and with paths replaced:
 * - youtube-live-from-start.log: the audio track of a 24/7 YouTube broadcast with the flags the tool passes for a live
 *   track (`-f ba -N 8 --fragment-retries 10 --live-from-start`), stopped after two minutes while still on air.
 * - dash-middle-and-end-skip.log: the same flags against a local DASH stream of 8 fragments whose fragments 4 and 8
 *   answer 404, so yt-dlp skips one in the middle and one at the end, with 8 fragments in flight at once.
 */
describe("fragment holes", () => {
    const fixture = (name: string) =>
        readFileSync(join(import.meta.dir, "fixtures", name), "utf8")
            .split("\n")
            .filter(Boolean);
    const holesIn = (lines: string[]) => {
        const tally = new FragmentTally();

        for (const line of lines) {
            tally.read(line);
        }

        return tally.holes();
    };
    const live = fixture("youtube-live-from-start.log");
    // The skip line as yt-dlp prints it, taken from the DASH recording.
    const skip = (index: number) => `[download] fragment not found; Skipping fragment ${index} ...`;

    it("reads a running broadcast: no share, a fragment count, and no hole", () => {
        const progress = live.map((line) => parseProgress(line)).filter((line) => line !== null);
        expect(progress.length).toBeGreaterThan(20);
        expect(progress.every((line) => line.percent === null && line.fragments?.total === null)).toBe(true);
        expect(holesIn(live)).toEqual([]);
    });

    it("tells the fragment missing in the middle from the one missing at the end, with fragments in flight at once", () => {
        const dash = fixture("dash-middle-and-end-skip.log");
        expect(dash.filter((line) => skippedFragment(line) !== null).map(skippedFragment)).toEqual([4, 8]);
        expect(holesIn(dash)).toEqual([4]);
    });

    it("lets the broadcast end on its newest fragment, but names a fragment it skipped before more arrived", () => {
        expect(holesIn([...live, skip(4341)])).toEqual([]);
        const at = live.findIndex((line) => line.includes("(frag 1500)"));
        expect(holesIn([...live.slice(0, at), skip(1200), ...live.slice(at)])).toEqual([1200]);
    });

    it("counts a run of skips at the very end as the end, and every earlier skip as a hole", () => {
        expect(fragmentHoles({ finished: 5, skipped: [6, 7] })).toEqual([]);
        expect(fragmentHoles({ finished: 5, skipped: [8, 2, 7] })).toEqual([2]);
        expect(fragmentHoles({ finished: 0, skipped: [] })).toEqual([]);
    });
});

/** yt-dlp, ffmpeg and ffprobe stood in for in this process: the metadata, one finished file per track, a join. */
function fakeTools(liveStatus: string) {
    const stream = (text: string) => new Blob([text]).stream();
    const spawn = spyOn(Bun, "spawn").mockImplementation(((command: string[]) => {
        const output = command.indexOf("-o");

        if (output !== -1) {
            writeFileSync(command[output + 1].replace("%(ext)s", "webm"), "track");
        }

        const stdout = output === -1 ? `abc123\t${liveStatus}\tNews\tTalk\n` : "";
        return { stdout: stream(stdout), stderr: stream(""), exited: Promise.resolve(0), kill: () => {} };
    }) as unknown as typeof Bun.spawn);
    const spies = [
        spawn,
        spyOn(Bun, "which").mockImplementation((name) => name),
        spyOn(joinModule, "joinTracks").mockImplementation(async ({ output }) => {
            writeFileSync(output, "joined");
            return 1;
        }),
        spyOn(mediaModule, "readMediaFacts").mockImplementation(async ({ input }) => ({
            path: input,
            bytes: 6,
            durationSec: 1,
            streams: [],
        })),
        // The parts stay where they are, so the test sees which folder each run used.
        spyOn(streamModule, "discardParts").mockImplementation(() => null),
    ];

    return () => {
        for (const spy of spies) {
            spy.mockRestore();
        }
    };
}

async function capture({ outDir, quality, fromStart }: { outDir: string; quality: string; fromStart: boolean }) {
    let downloaded = true;
    const result = await downloadYoutube({
        url: "https://www.youtube.com/watch?v=abc123",
        options: { outDir, quality, fromStart, fragments: 1, maxHours: 1, progressEveryMs: 1000 },
        signal: new AbortController().signal,
        onEvent: (event) => {
            if (event.kind === "already-downloaded") {
                downloaded = false;
            }
        },
    });

    return { file: basename(result.file), path: result.file, downloaded };
}

describe("youtube capture options in the names", () => {
    it("gives another quality its own result and parts, and finds each one again", async () => {
        const outDir = mkdtempSync(join(tmpdir(), "yt-names-"));
        const restore = fakeTools("not_live");
        try {
            writeFileSync(join(outDir, "News - Talk [abc123].mp4"), "an earlier default download");

            const best = await capture({ outDir, quality: "best", fromStart: true });
            const low = await capture({ outDir, quality: "720", fromStart: true });
            const lower = await capture({ outDir, quality: "480", fromStart: true });
            const again = await capture({ outDir, quality: "720", fromStart: true });

            expect([best.file, best.downloaded]).toEqual(["News - Talk [abc123].mp4", false]);
            expect([low.file, low.downloaded]).toEqual(["News - Talk [abc123].720p.mp4", true]);
            expect([lower.file, lower.downloaded]).toEqual(["News - Talk [abc123].480p.mp4", true]);
            expect([again.file, again.downloaded]).toEqual([low.file, false]);

            for (const parts of ["abc123.720p.parts", "abc123.480p.parts"]) {
                expect(existsSync(join(dirname(low.path), parts))).toBe(true);
            }
        } finally {
            restore();
            rmSync(outDir, { recursive: true, force: true });
        }
    });

    it("marks a live stream taken from now on, and only a live stream or its replay", async () => {
        const outDir = mkdtempSync(join(tmpdir(), "yt-names-"));
        const restore = fakeTools("is_live");
        try {
            const fromNow = await capture({ outDir, quality: "720", fromStart: false });
            const whole = await capture({ outDir, quality: "best", fromStart: true });

            expect(fromNow.file).toBe("News - Talk [abc123].720p-from-now.mp4");
            expect([whole.file, whole.downloaded]).toEqual(["News - Talk [abc123].mp4", true]);
            expect(captureLabel({ quality: "best", fromStart: false, liveStatus: "was_live" })).toBe("");
            expect(() => captureLabel({ quality: "../x", fromStart: true, liveStatus: "not_live" })).toThrow(
                "--quality"
            );
        } finally {
            restore();
            rmSync(outDir, { recursive: true, force: true });
        }
    });
});
