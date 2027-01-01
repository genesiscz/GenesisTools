import { describe, expect, test } from "bun:test";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { transcriptionFailed } from "./clip-words";
import { plainError } from "./plain-error";
import { jobFailed, plainRefusal } from "./service/failed-words";

const say = (text: string) => plainError(new Error(text)).say;

describe("an error in the window", () => {
    test("a sentence stays as it is and has no details", () => {
        expect(plainError(new Error("The clip names no recording"))).toEqual({
            say: "The clip names no recording.",
            details: null,
        });
    });

    test("a path, a command and a code go to the details", () => {
        expect(plainError(new Error("The clip was not scanned yet. Run: tools clips scan /tmp/a/movie.mp4"))).toEqual({
            say: "The clip was not scanned yet.",
            details: "The clip was not scanned yet. Run: tools clips scan /tmp/a/movie.mp4",
        });
        expect(say("/tmp/a/.x.part.mp4 exists already; the export never overwrites a file unless asked")).toBe(
            "An older try left a file behind. Try again."
        );
        expect(say("the export stood still at 74 %, also the second time, so it was stopped; try it again")).toBe(
            "macOS stopped in the middle of the drawing, two times. Try again."
        );
        expect(say("It went out. When it is not there: tools clips post a")).toBe("It went out.");
        expect(say("/tmp/a/movie.mp4 was not scanned yet. Run: tools clips scan /tmp/a/movie.mp4")).toBe(
            "This movie was not scanned yet."
        );
        expect(say("Nobody measured twitch-1000001 yet")).toBe("Nobody measured this recording yet.");
        expect(say("open '/Users/a/b.mp4': EPERM: operation not permitted")).toBe(
            "macOS does not let the app open this file."
        );
    });

    test("no network, a full disk, a login that ended and a recording that is gone read alike from every program", () => {
        const away = "The site did not answer. Look at your network and try again.";
        const gone = "The site does not have this any more.";
        const out = "The site signed you out. Sign in again.";
        const rows: Array<[string, string]> = [
            [
                "ERROR: [youtube] a: Unable to download webpage: <urlopen error [Errno 8] nodename nor servname provided>",
                away,
            ],
            ["[tcp @ 0x1] Failed to resolve hostname stream.example.com: nodename nor servname provided", away],
            ["curl: (6) Could not resolve host: example.com", away],
            ["FailedToOpenSocket: Was there a typo in the url or port?", away],
            ["TimeoutError: The operation was aborted due to timeout", away],
            ["The Internet connection appears to be offline.", away],
            ["OSError: [Errno 28] No space left on device", "The disk is full."],
            ["SQLiteError: database or disk is full", "The disk is full."],
            ["invalid_grant: Token has been expired or revoked.", out],
            ["Error validating access token: Session has expired on Monday", out],
            ["ERROR: [youtube] a: Video unavailable. This video has been removed by the uploader", gone],
            ["ERROR: [twitch:vod] 1: Video 1 does not exist", gone],
            ["ERROR: [kick:vod] a: Unable to download JSON metadata: HTTP Error 404: Not Found", gone],
            [
                "ERROR: [youtube] a: Private video. Sign in if you've been granted access",
                "Only subscribers may see this recording, so the app cannot load it.",
            ],
        ];

        for (const [printed, words] of rows) {
            expect([printed, say(printed)]).toEqual([printed, words]);
        }

        expect(say("The settings name an account that does not exist.")).toBe(
            "The settings name an account that does not exist."
        );
    });

    test("a transcription that failed says why, and not the last line of a log", () => {
        const printed = [
            '  traceId: "0a1b2c3d"',
            "    accounts: 0",
            "Migration complete: 2026-08-configV4",
            "Transcription failed",
            "│",
        ].join("\n");
        const account =
            '■  No enabled account for provider "local-hf" (from ref local-hf/a). Add one with: tools ai config';
        expect(plainError(transcriptionFailed(`${printed}\n${account}\n`)).say).toBe(
            "No model on this Mac can write down what is said yet. Set one up first."
        );
        expect(plainError(transcriptionFailed(`${printed}\n■  The sound has no voice in it\n`)).say).toBe(
            "The transcription failed: The sound has no voice in it."
        );
        expect(plainError(transcriptionFailed(printed)).say).toBe("The transcription failed.");
    });

    test("a missing ffmpeg is named, and how to get it", () => {
        const error = new Error("ffprobe could not start (not installed or not executable)");
        expect(plainError(error).say).toContain("brew install ffmpeg");
    });

    test("words of a program alone say what did not work, and the cause stands in the details", () => {
        const error = new Error("ExportError 3", { cause: new Error("AVFoundation -11800") });
        expect(jobFailed("clip.export", error)).toEqual({
            say: "The movie could not be made.",
            details: "ExportError 3\nbecause: AVFoundation -11800",
        });
    });

    test("a refused call keeps its code and its data, and names the details beside them", () => {
        const plain = new RpcError(-32002, "Give different clips");
        expect(plainRefusal(plain)).toBe(plain);
        const refused = plainRefusal(new RpcError(-32001, "No clip a: /tmp/a/clip.json is missing", { clip: "a" }));
        expect(refused).toMatchObject({
            code: -32001,
            message: "This clip is not there any more.",
            data: { clip: "a", details: "No clip a: /tmp/a/clip.json is missing" },
        });
        expect(plainRefusal(new RpcError(-32601, "unknown method clip.x"))).toMatchObject({
            code: -32601,
            data: { details: "unknown method clip.x" },
        });
    });

    test("a person reads only the reason of a refused change of the editor", () => {
        const told = (text: string) => plainRefusal(new Error(text));
        expect(told("op 2 (zoom) refused, nothing was saved: the zoom would leave the picture")).toMatchObject({
            message: "The zoom would leave the picture.",
        });
        expect(told("cut refused, nothing was saved: nothing is left of the clip")).toMatchObject({
            message: "Nothing is left of the clip.",
        });
    });

    test("our own rule about a param is a sentence, and the words of zod are not", () => {
        const wrong = (message: string) => plainRefusal(new RpcError(-32602, message));
        expect(wrong("night.set: hours: The night ends at another time than it begins")).toMatchObject({
            message: "The night ends at another time than it begins.",
        });
        expect(wrong("night.set: awayMin: Invalid input: expected number, received string")).toMatchObject({
            message: expect.stringContaining("different versions"),
        });
    });
});
