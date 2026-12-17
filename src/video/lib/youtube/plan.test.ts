import { describe, expect, it } from "bun:test";
import {
    buildYtDlpArgs,
    canStartFromBeginning,
    finishedTrackFile,
    formatSelector,
    outputName,
    parseMeta,
    parseProgress,
    safeFileName,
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
        expect(parseProgress("[youtube] abc: Downloading webpage")).toBeNull();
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
