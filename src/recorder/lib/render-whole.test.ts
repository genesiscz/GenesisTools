import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { execTool } from "@genesiscz/utils/cli";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";

const SECOND = 48_000;

async function run(argv: string[]): Promise<{ stdout: Uint8Array; stderr: string }> {
    const child = Bun.spawn(argv, { env: process.env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).text(),
        child.exited,
    ]);

    if (code !== 0) {
        throw new Error(`${argv[0]} ended with ${code}: ${stderr}`);
    }

    return { stdout: new Uint8Array(stdout), stderr };
}

/** How loud `hz` is in `samples`, as the amplitude of that sine (Goertzel). */
function loudness(samples: Float32Array, hz: number): number {
    const turn = 2 * Math.cos((2 * Math.PI * hz) / SECOND);
    let first = 0;
    let second = 0;

    for (const sample of samples) {
        const next = sample + turn * first - second;
        second = first;
        first = next;
    }

    return (2 * Math.sqrt(Math.max(0, first * first + second * second - turn * first * second))) / samples.length;
}

/** The RGB bytes of the picture at `at` seconds, cut by `filter`. */
async function pixels(movie: string, at: number, filter: string): Promise<Uint8Array> {
    const out = ["-frames:v", "1", "-vf", filter, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"];
    return (await run(["ffmpeg", "-v", "error", "-ss", String(at), "-i", movie, ...out])).stdout;
}

/**
 * One whole movie from an edit to a file, through the app's own renderer. It needs macOS, ffmpeg and the installed
 * GenesisTools.app, and it uses the video encoder, so it runs only when asked:
 * `RUN_RENDER=1 bun run test src/recorder/lib/render-whole.test.ts`.
 */
describe.skipIf(!env.test.shouldRunRender() || process.platform !== "darwin")("a whole rendered movie", () => {
    test("has the length, the sound and the picture of its edit", async () => {
        const folder = mkdtempSync(join(tmpdir(), "render-whole-"));
        // The CLI as a user starts it, with a home of its own. The app is the installed one: a test's home has none,
        // and nothing there is written.
        const childEnv = { GENESIS_TOOLS_HOME: join(folder, "home"), GENESIS_TOOLS_APP_HOME: userInfo().homedir };
        const recorder = async (...args: string[]) => {
            const done = await execTool(["recorder", ...args], { env: childEnv, timeout: 240_000 });
            expect({ args: args[0], exit: done.exitCode, stderr: done.success ? "" : done.stderr }).toEqual({
                args: args[0],
                exit: 0,
                stderr: "",
            });
            return done.stdout;
        };
        const source = join(folder, "screen.mp4");
        const bed = join(folder, "bed.wav");
        const target = join(folder, "whole.mp4");

        // 20 s: red, then what the first cut takes (white), green, what the second takes (white), blue. A 440 Hz tone.
        const colours = [
            ["red", 4],
            ["white", 2],
            ["0x00FF00", 6],
            ["white", 2],
            ["blue", 6],
        ].flatMap(([colour, seconds]) => ["-f", "lavfi", "-i", `color=c=${colour}:s=640x360:r=30:d=${seconds}`]);
        await run([
            "ffmpeg",
            "-v",
            "error",
            ...colours,
            "-f",
            "lavfi",
            "-i",
            `sine=frequency=440:sample_rate=${SECOND}:duration=20`,
            "-filter_complex",
            "[0][1][2][3][4]concat=n=5:v=1:a=0[v]",
            "-map",
            "[v]",
            "-map",
            "5:a",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            source,
        ]);
        await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=1500:duration=3", bed]);
        writeFileSync(
            join(folder, "screen.transcript.json"),
            SafeJSON.stringify({ text: "Open the inbox", segments: [{ start: 1, end: 3, text: "Open the inbox" }] })
        );

        const ops = [
            { op: "cut", from: 4, to: 6 },
            { op: "cut", from: 12, to: 14 },
            { op: "transition", kind: "crossfade", ms: 400 },
            { op: "captions", show: true },
            { op: "music", file: bed, volume: 0.5, fadeMs: 500 },
        ];
        await recorder("apply", source, SafeJSON.stringify(ops, { strict: true }));
        const answer = SafeJSON.parse(await recorder("export", source, "--out", target, "--json"), { strict: true });
        expect(answer).toMatchObject({ ok: true, path: target });
        expect(answer.warnings ?? []).toEqual([]);

        const facts = ["-show_entries", "format=duration:stream=codec_name,width,height", "-of", "csv=p=0"];
        const probe = new TextDecoder().decode((await run(["ffprobe", "-v", "error", ...facts, target])).stdout);
        expect(probe).toContain("h264,640,360");
        expect(probe).toContain("aac");
        expect(Math.abs(Number(probe.trim().split("\n").at(-1)) - 16)).toBeLessThan(0.1);
        // Every frame and sample decodes.
        expect((await run(["ffmpeg", "-v", "error", "-i", target, "-f", "null", "-"])).stderr).toBe("");

        const pcm = await run([
            "ffmpeg",
            "-v",
            "error",
            "-i",
            target,
            "-ac",
            "1",
            "-ar",
            String(SECOND),
            "-f",
            "f32le",
            "-",
        ]);
        const sound = new Float32Array(pcm.stdout.slice().buffer);

        // Between the music's fades both tones are in every half second, across both joins too.
        for (let from = 1; from < 15; from += 0.5) {
            const window = sound.subarray(from * SECOND, (from + 0.5) * SECOND);
            expect({ from, movie: loudness(window, 440) > 0.03 }).toEqual({ from, movie: true });
            expect({ from, music: loudness(window, 1500) > 0.01 }).toEqual({ from, music: true });
        }

        // Each stretch of the edit shows its own piece of the source, and the cut pieces are gone.
        for (const [at, channel] of [
            [2, 0],
            [7, 1],
            [13, 2],
        ]) {
            const [...mean] = await pixels(target, at, "crop=iw:ih/2:0:0,scale=1:1");
            expect({ at, brightest: mean.indexOf(Math.max(...mean)) }).toEqual({ at, brightest: channel });
            expect(Math.max(...mean.filter((_, index) => index !== channel))).toBeLessThan(80);
        }

        // The caption's plate and letters are over the red while its line plays, and not after it.
        const bottom = "crop=iw:ih/3:0:ih*2/3";
        const withCaption = await pixels(target, 2, bottom);
        const without = await pixels(target, 3.6, bottom);
        const greens = (rgb: Uint8Array) => rgb.filter((value, index) => index % 3 === 1 && value > 150).length;
        expect(greens(withCaption)).toBeGreaterThan(100);
        expect(greens(without)).toBe(0);
    }, 300_000);
});
