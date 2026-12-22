import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { type ExecResult, Executor } from "@genesiscz/utils/cli/executor";

const executor = new Executor({ label: "music" });
const musicSignals = new AsyncLocalStorage<AbortSignal>();

export function musicSignal(): AbortSignal | undefined {
    return musicSignals.getStore();
}

/** One cancellation scope covers child processes, downloads and publication for an audio operation. */
export function withMusicSignal<T>(options: { signal: AbortSignal; run: () => Promise<T> }): Promise<T> {
    return musicSignals.run(options.signal, options.run);
}

/** How long in-process rendering may hold the event loop before it lets a signal handler run. */
const CHECKPOINT_MS = 50;
let lastCheckpoint = 0;

/**
 * In-process rendering calls this between units of work (a stem, a voice). Once `CHECKPOINT_MS` passed, it gives
 * the event loop a turn, so Ctrl-C reaches the abort signal, and it throws when the operation was cancelled.
 */
export async function musicCheckpoint(): Promise<void> {
    const signal = musicSignal();

    if (performance.now() - lastCheckpoint >= CHECKPOINT_MS) {
        await nextTurn();
        lastCheckpoint = performance.now();
    }

    signal?.throwIfAborted();
}

export async function runAudio(command: string[]): Promise<{ stdout: string; stderr: string }> {
    const signal = musicSignal();
    signal?.throwIfAborted();
    let result: ExecResult;
    try {
        result = await executor.exec(command, {
            signal,
            timeout: { ms: 300_000, reason: "offline music rendering or analysis of a track up to one hour" },
        });
    } catch (error) {
        signal?.throwIfAborted();
        throw error;
    }
    signal?.throwIfAborted();

    if (!result.success) {
        throw new Error(`${command[0]} exited ${result.exitCode}: ${result.stderr.slice(-4000)}`);
    }

    return result;
}

/**
 * The AAC settings of every file this package writes. FFmpeg's own encoder swaps quiet highs for noise, and that noise
 * lifts the peaks of a loud mix by up to 5 dB. Apple's encoder with a constrained variable rate keeps them within 0.1 dB,
 * and 1 dB at a constant rate, so it wins where this FFmpeg has it. Elsewhere the noise is off.
 */
export async function aacCodec(): Promise<string[]> {
    const { stdout } = await runAudio(["ffmpeg", "-hide_banner", "-encoders"]);
    const apple = /\saac_at\s/.test(stdout);
    return apple
        ? ["-c:a", "aac_at", "-aac_at_mode", "cvbr", "-b:a", "320k"]
        : ["-c:a", "aac", "-aac_pns", "0", "-b:a", "256k"];
}

export async function fileHash(file: string): Promise<string> {
    const hash = createHash("sha256");

    for await (const chunk of createReadStream(file, { signal: musicSignal() })) {
        hash.update(chunk);
    }

    return hash.digest("hex");
}

/** Only publishes a fully prepared file; link() atomically enforces no-overwrite. */
export async function publishAudio(options: {
    output: string;
    overwrite?: boolean;
    prepare: (temporary: string) => Promise<void>;
}): Promise<void> {
    const signal = musicSignal();
    signal?.throwIfAborted();
    const output = resolve(options.output);
    await mkdir(dirname(output), { recursive: true });
    const folder = await mkdtemp(join(dirname(output), ".music-"));
    const temporary = join(folder, "result");

    try {
        signal?.throwIfAborted();
        await options.prepare(temporary);
        signal?.throwIfAborted();

        if (options.overwrite) {
            await rename(temporary, output);
        } else {
            await link(temporary, output);
        }
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
}

export async function withMusicScratch<T>(run: (folder: string) => Promise<T>): Promise<T> {
    musicSignal()?.throwIfAborted();
    const folder = await mkdtemp(join(tmpdir(), "genesis-music-"));

    try {
        return await run(folder);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
}
