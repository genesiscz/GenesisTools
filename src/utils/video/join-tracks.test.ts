import { describe, expect, it } from "bun:test";
import { joinRefusal } from "./join-tracks";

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
