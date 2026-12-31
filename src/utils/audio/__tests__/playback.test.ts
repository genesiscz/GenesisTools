import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffplayArgs, isFfplayAvailable, playBuffer, playStream } from "@genesiscz/utils/audio/playback";
import { wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { env } from "@genesiscz/utils/env";
import { skip } from "@genesiscz/utils/test/skip";

/** The bytes that ffplay gives to the sound card, which is a file here. Nothing is heard. */
async function playedBytes(audio: Buffer, contentType: string, tempo?: number): Promise<number> {
    const file = join(mkdtempSync(join(tmpdir(), "played-")), "sound.raw");
    // SDL 2 reads the first two names, SDL 3 the others.
    const card = {
        SDL_AUDIODRIVER: "disk",
        SDL_DISKAUDIOFILE: file,
        SDL_AUDIO_DRIVER: "disk",
        SDL_AUDIO_DISK_OUTPUT_FILE: file,
    };
    const proc = Bun.spawn(["ffplay", ...ffplayArgs({ tempo }, contentType)], {
        stdin: new Uint8Array(audio),
        stdout: "ignore",
        stderr: "ignore",
        env: { ...env.getProcessEnv(), ...card },
        // One second of sound. A player that hangs is ended, and then its exit is not 0.
        timeout: 20_000,
        killSignal: "SIGKILL",
    });
    expect(await proc.exited).toBe(0);
    return statSync(file).size;
}

test.skipIf(!Bun.which("ffplay"))("silence follows the sound, so the end of the last word is heard", async () => {
    const pcm = Buffer.alloc(24_000, 1);
    // Half a second each, and half a second behind it. The card of the test takes 2 or 4 bytes a sample, so they are compared.
    const [wav, raw, fast] = await Promise.all([
        playedBytes(wavOfPcm16(pcm, 24_000), "audio/wav"),
        playedBytes(pcm, "audio/pcm"),
        playedBytes(wavOfPcm16(pcm, 24_000), "audio/wav", 2),
    ]);
    const second = 24_000 * 2;
    expect(wav / second).toBeGreaterThan(0.9);
    // The card takes whole blocks, and a busy machine gives it one more or one less.
    expect(raw / wav).toBeGreaterThan(0.9);
    expect(raw / wav).toBeLessThan(1.1);
    expect(fast / wav).toBeGreaterThan(0.6);
    expect(fast / wav).toBeLessThan(0.9);
});

describe.skipIf(skip.audioDevice)("playback", () => {
    test("isFfplayAvailable returns boolean", () => {
        expect(typeof isFfplayAvailable()).toBe("boolean");
    });

    test("playBuffer with empty buffer resolves cleanly (smoke)", async () => {
        // ffplay/afplay both exit fast on a 0-byte file; assert no throw.
        const empty = Buffer.alloc(0);
        await expect(playBuffer(empty, "audio/mpeg", { volume: 0, wait: true })).resolves.toBeUndefined();
    });

    test("playStream consumes an empty async iterable", async () => {
        const empty = (async function* () {
            yield* [];
        })();
        await expect(
            playStream(empty as AsyncIterable<Uint8Array>, "audio/mpeg", { volume: 0, wait: true })
        ).resolves.toBeUndefined();
    });
});
