import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { tmpdir } from "@genesiscz/utils/paths";
import { persistentFixture } from "@genesiscz/utils/test/persistent-fixture";
import { downloadCaptions, sectionArgs } from "./youtube";
import { youtubeSoundLevels } from "./youtube-sound";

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

describe("captions when a fetch of yt-dlp fails", () => {
    // A stand-in: the automatic track fails, the uploader's own subtitles are written.
    const script = `#!/bin/sh
case "$*" in *--write-auto-subs*) exit 1 ;; esac
while [ $# -gt 1 ]; do [ "$1" = "-o" ] && out="$2"; shift; done
echo '{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"ahoj"}]}]}' > "$out.cs.json3"
`;
    const tool = persistentFixture("yt-dlp", script, (path) => writeFileSync(path, script, { mode: 0o755 }));

    it("still takes the uploader's own", async () => {
        const path = env.getProcessEnv().PATH ?? "";
        env.testing.set("PATH", `${dirname(tool)}:${path}`);

        try {
            const dir = mkdtempSync(join(tmpdir(), "clips-youtube-"));
            const found = await downloadCaptions({ url: "https://www.youtube.com/watch?v=abc", dir });
            expect(found?.lines.map(({ text }) => text)).toEqual(["ahoj"]);
        } finally {
            env.testing.set("PATH", path);
        }
    });
});

describe("the download of a sound", () => {
    // A stand-in that only writes down where it was told to save.
    const script = `#!/bin/sh
while [ $# -gt 1 ]; do [ "$1" = "-o" ] && echo "$2" >> "$YT_ASKED"; shift; done
exit 1
`;
    const tool = persistentFixture("yt-dlp", script, (path) => writeFileSync(path, script, { mode: 0o755 }));

    it("has a folder of its own for every call, also for two of one video", async () => {
        const path = env.getProcessEnv().PATH ?? "";
        const asked = join(mkdtempSync(join(tmpdir(), "clips-asked-")), "asked");
        env.testing.set("PATH", `${dirname(tool)}:${path}`);
        env.testing.set("YT_ASKED", asked);

        try {
            const url = "https://www.youtube.com/shorts/abc";
            await Promise.all([0, 1].map(() => expect(youtubeSoundLevels({ url })).rejects.toThrow()));
            const places = readFileSync(asked, "utf8").trim().split("\n");
            expect(new Set(places).size).toBe(2);
        } finally {
            env.testing.set("PATH", path);
        }
    });
});
