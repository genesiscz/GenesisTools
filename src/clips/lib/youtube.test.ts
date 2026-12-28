import { describe, expect, it } from "bun:test";
import { sectionArgs } from "./youtube";

describe("a part of a YouTube video", () => {
    it("is cut exactly and encoded on the video chip of a Mac, with a rate for its height", () => {
        const argsFor = (maxHeight: number) => sectionArgs({ fromSec: 10.5, toSec: 30, maxHeight });
        expect(argsFor(1080).slice(0, 3)).toEqual(["--download-sections", "*10.5-30", "--force-keyframes-at-cuts"]);

        if (process.platform === "darwin") {
            expect(argsFor(1080).at(-1)).toContain("ffmpeg_o:-c:v h264_videotoolbox -allow_sw 1 -b:v 12M");
            expect(argsFor(144).at(-1)).toContain("-b:v 2M");
        } else {
            expect(argsFor(1080)).toHaveLength(3);
        }
    });

    it("is the whole video without a range, and nothing is encoded", () => {
        expect(sectionArgs({ fromSec: 0, toSec: 0, maxHeight: 1080 })).toEqual([]);
    });
});
