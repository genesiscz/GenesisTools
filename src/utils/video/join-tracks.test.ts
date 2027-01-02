import { describe, expect, it, spyOn } from "bun:test";
import { holesOf, missingSec } from "./holes";
import { joinRefusal } from "./join-tracks";
import * as videoProcess from "./process";

describe("joinRefusal", () => {
    const staging = "/out/talk.joining.mp4";

    it("lets inputs of about the same length through, and a length ffprobe did not give", () => {
        expect(joinRefusal({ staging, joined: 600, video: 600, audio: 598 })).toBeNull();
        expect(joinRefusal({ staging, joined: 600, video: 600, audio: null })).toBeNull();
    });

    it("refuses a joined file shorter than its inputs", () => {
        expect(joinRefusal({ staging, joined: 300, video: 600, audio: 600 })).toContain(
            "stays at /out/talk.joining.mp4"
        );
    });

    it("refuses a 600 s video with a 60 s audio, although the joined file is as long as the shorter input", () => {
        const refusal = joinRefusal({ staging, joined: 600, video: 600, audio: 60 });
        expect(refusal).toContain("The video is 600.0 s and the audio 60.0 s, so one of them is cut");
        expect(refusal).toContain(staging);
    });
});

describe("holesOf", () => {
    it("counts a hole that begins before the movie from the first moment that is seen", async () => {
        // A cut keeps frames before its start, with a time below zero.
        const packets = [-2, -1.9, -1.8, 0.5, 0.6, 0.7].map((time) => `video,${time},${time}`).join("\n");
        const fake = spyOn(videoProcess, "runVideoCommand").mockImplementation(async ({ command, onStdout }) => {
            if (command.includes("v:0")) {
                onStdout?.(new TextEncoder().encode(`${packets}\n`));
            }

            return "";
        });

        try {
            const holes = await holesOf("cut.mp4");
            expect(holes).toEqual([{ kind: "picture", fromSec: 0, toSec: 0.5 }]);
            expect(missingSec(holes)).toBe(0.5);
        } finally {
            fake.mockRestore();
        }
    });
});
