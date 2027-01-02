import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOp, type EditProject, wholeProject } from "@genesiscz/utils/recording-editor/project";
import { MOVIE_SOUND } from "../effects/music-out";
import { type Fact, saveFacts } from "../facts";
import { factsWith } from "../test-facts";
import { voicePathFor } from "../voice";
import { withClipMusic } from "./clip-music";

const MUSIC: Fact = {
    ...{ kind: "sound", label: "music", fromSec: 2, toSec: 14, peakSec: 5, score: 0.9 },
};
const voice = (before: number, after: number): Fact => ({
    ...{ kind: "voice", fromSec: 0, toSec: 30, file: "streamer-a.voice.m4a" },
    ...{ music: { before, after }, speech: { before: 0.98, after: 0.97 }, voiceDb: null, restDb: null },
});

describe("the music of the clips in a full video", () => {
    let dir: string;
    let movie: string;
    let edit: EditProject;
    const lane = (project: EditProject) => project.audio.lanes?.find(({ id }) => id === MOVIE_SOUND);
    const heard = (...facts: Fact[]) => saveFacts({ ...factsWith(facts), movie });

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "clip-music-"));
        movie = join(dir, "streamer-a.mp4");
        writeFileSync(voicePathFor(movie), "voice");
        const whole = wholeProject({ video: movie, durationUs: 30e6, width: 1920, height: 1080 });
        // With its lanes saved nobody has to open the movie, and the one of the test is no movie.
        edit = applyOp(
            whole,
            { op: "audioLane", id: MOVIE_SOUND, volume: 0.9 },
            { audioFacts: { movieTracks: 1, mixedFrom: [] } }
        );
    });
    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("goes out with one choice of the video, and the clip itself stays as it is", async () => {
        heard(MUSIC, voice(0.9, 0.1));
        const kept = await withClipMusic({ movie }, edit, "keep");
        expect([kept.music, kept.edit]).toEqual(["plays", edit]);
        const out = await withClipMusic({ movie }, edit, "out");
        expect(out.music).toBe("out");
        expect(lane(out.edit)).toMatchObject({ file: "streamer-a.voice.m4a", name: "Voice only", volume: 0.9 });
        expect(lane(edit)).not.toHaveProperty("file");
        // A clip that somebody did by himself before is out in both cases.
        expect((await withClipMusic({ movie }, out.edit, "keep")).music).toBe("out");
    });

    test("stays where the voice would be lost, and a clip that nobody heard is not called clean", async () => {
        heard(MUSIC, voice(0.9, 0.8));
        expect(await withClipMusic({ movie }, edit, "out")).toEqual({ edit, music: "stays" });
        heard(voice(0.9, 0.1));
        expect((await withClipMusic({ movie }, edit, "out")).music).toBe("none");
        const other = join(dir, "streamer-b.mp4");
        expect((await withClipMusic({ movie: other }, edit, "out")).music).toBe("unknown");
    });
});
