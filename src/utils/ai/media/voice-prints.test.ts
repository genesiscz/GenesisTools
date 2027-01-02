import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PRINT_RATE, printSamples, printWindows } from "@genesiscz/utils/audio/sound-print";
import { testSpeech } from "@genesiscz/utils/audio/test-speech";
import { env } from "@genesiscz/utils/env";
import { persistentFixture } from "@genesiscz/utils/test/persistent-fixture";
import { rememberVoice, voicesHeardIn } from "./voice-prints";

/**
 * A stand-in for ffmpeg: a test file holds the samples themselves, and it hands them on. It can write one file over
 * another first, which is a second writer that comes while the decoder is about to read.
 */
const FFMPEG = `#!/bin/sh
while [ "$#" -gt 0 ]; do
    if [ "$1" = "-i" ]; then input="$2"; fi
    shift
done
if [ -n "$GT_TEST_REWRITE_FROM" ]; then /bin/cp "$GT_TEST_REWRITE_FROM" "$GT_TEST_REWRITE_TO"; fi
exec /bin/cat "$input"
`;

const VOICE = { provider: "fake", model: "m1", name: "v1" };
let dir: string;
let path: string | undefined;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gt-voice-prints-"));
    const ffmpeg = persistentFixture("ffmpeg", FFMPEG, (file) => {
        writeFileSync(file, FFMPEG);
        chmodSync(file, 0o755);
    });
    path = env.getProcessEnv().PATH;
    env.testing.set("PATH", `${dirname(ffmpeg)}:${path}`);
    env.testing.set("GENESIS_TOOLS_HOME", dir);
});
afterEach(() => {
    env.testing.set("PATH", path ?? "");
    env.testing.unset("GENESIS_TOOLS_HOME");
    env.testing.unset("GT_TEST_REWRITE_FROM");
    env.testing.unset("GT_TEST_REWRITE_TO");
});

const sound = (name: string, samples: Float32Array) => {
    const file = join(dir, name);
    writeFileSync(file, new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    return file;
};
const speech = (seed: number, seconds: number) => testSpeech(seed, seconds, PRINT_RATE);

test("a file that is written again while it is read is noted as what it was, hash and sound alike", async () => {
    const [first, second] = [speech(1, 4), speech(2, 4)];
    const made = sound("made.raw", first);
    env.testing.set("GT_TEST_REWRITE_FROM", sound("next.raw", second));
    env.testing.set("GT_TEST_REWRITE_TO", made);

    await rememberVoice({ path: made, ...VOICE, scope: null });
    env.testing.unset("GT_TEST_REWRITE_FROM");

    expect(await voicesHeardIn(made)).toEqual([]);
    expect(await voicesHeardIn(sound("cut.raw", first.slice(4_000)))).toHaveLength(1);
});

test("a voice that got its scope later is not answered from before", async () => {
    const made = sound("made.raw", speech(3, 3));
    await rememberVoice({ path: made, ...VOICE, scope: null });
    expect((await voicesHeardIn(made))[0]?.scope).toBeNull();

    await rememberVoice({ path: made, ...VOICE, scope: "clips/one" });

    expect((await voicesHeardIn(made))[0]?.scope).toBe("clips/one");
});

test("a long sound comes in overlapping windows, and a reader that fails is no short sound", async () => {
    const whole = speech(4, 5);
    const file = sound("long.raw", whole);
    const windows: Float32Array[] = [];

    await printWindows(file, { size: 17_000, step: 15_000 }, (window) => void windows.push(window.slice()));

    expect(windows).toEqual([0, 15_000, 30_000].map((from) => whole.slice(from, from + 17_000)));
    expect(await printSamples(file)).toEqual(whole);
    // Short enough for the pipe, so the decoder has ended well before the window fails.
    const short = sound("short.raw", speech(5, 1));
    let calls = 0;
    const failed = printWindows(short, { size: 100, step: 50 }, async () => {
        calls += 1;

        if (calls === 1) {
            await Bun.sleep(300);
            throw new Error("fixture window failure");
        }
    });
    await expect(failed).rejects.toThrow("fixture window failure");
});
