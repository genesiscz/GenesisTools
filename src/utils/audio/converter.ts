import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { endianness, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hlsInputArgs } from "@genesiscz/utils/hls/ffmpeg-input";
import { logger } from "@genesiscz/utils/logger";

/**
 * Convert any audio file/buffer to 16kHz mono 16-bit PCM Float32Array
 * suitable for Whisper and other speech models.
 *
 * Conversion chain: afconvert (macOS) → ffmpeg (cross-platform) → raw WAV parse
 */
export async function toFloat32Audio(input: Buffer | string): Promise<Float32Array> {
    const audio = typeof input === "string" ? readFileSync(input) : input;

    // Already WAV? Parse directly
    if (isWav(audio)) {
        const resampled = await ensureWhisperFormat(audio);
        return parseWavToFloat32(resampled);
    }

    // Non-WAV: convert to 16kHz mono WAV first
    const wav = await convertToWhisperWav(audio);
    return parseWavToFloat32(wav);
}

/** Decode a short source-clock window directly into memory, without temporary audio files. */
export async function toFloat32AudioWindow(
    inputPath: string,
    options: {
        fromSec: number;
        toSec: number;
        tracks?: number;
        channel?: 0 | 1;
        signal?: AbortSignal;
        decoderThreads?: number;
        timeoutMs?: number;
    }
): Promise<Float32Array> {
    // A window built as (stamp + length) - (stamp - margin) can come out a few ulps over its cap (60.000000000000014 for
    // a 60 s window at 7.001 s), so the length is compared and passed to ffmpeg at microsecond precision.
    const duration = Math.round((options.toSec - options.fromSec) * 1e6) / 1e6;
    const tracks = options.tracks ?? 1;
    if (
        !Number.isFinite(options.fromSec) ||
        options.fromSec < 0 ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        duration > 60 ||
        !Number.isInteger(tracks) ||
        tracks < 1 ||
        tracks > 64
    ) {
        throw new RangeError("Audio window needs a nonnegative start, at most 60 seconds and 1–64 tracks");
    }
    if (
        options.decoderThreads !== undefined &&
        (!Number.isInteger(options.decoderThreads) || options.decoderThreads < 1)
    ) {
        throw new RangeError("Decoder threads must be a positive integer");
    }
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
        throw new RangeError("Decoder timeout must be positive and finite");
    }
    return decodeFloat32(inputPath, options, duration, tracks);
}

/** The decoder read the file and refused it. A stopped or missing decoder is another error: the file may be good. */
export class AudioUnreadableError extends Error {
    constructor(code: number | null, detail: string) {
        super(`Audio window decode failed (exit ${code}): ${detail}`);
        this.name = "AudioUnreadableError";
    }
}

/** The decoder gave no sound for this long, so it was stopped. The file itself may be good. */
export class AudioDecodeStalledError extends Error {
    constructor(stallMs: number) {
        super(`Audio decode stopped: no sound came for ${stallMs / 1000} s`);
        this.name = "AudioDecodeStalledError";
    }
}

/**
 * One physical channel at the container origin. An over-budget file is refused, and never truncated unless the caller
 * asks for its start (`longer: "cut"`), because then the caller has to say what is missing. The limit is on the silence
 * of the decoder and not on its whole time: on a busy Mac a track of two hours is slow, not stuck.
 */
export async function toFloat32AudioTrack(
    inputPath: string,
    options: {
        channel: 0 | 1;
        maxSec: number;
        longer?: "refuse" | "cut";
        signal?: AbortSignal;
        stallMs?: number;
    }
): Promise<Float32Array> {
    if (!Number.isSafeInteger(options.maxSec) || options.maxSec < 1 || ![0, 1].includes(options.channel)) {
        throw new RangeError("Invalid channel or duration budget");
    }
    return decodeFloat32(
        inputPath,
        {
            channel: options.channel,
            signal: options.signal,
            decoderThreads: 1,
            stallMs: options.stallMs ?? 180_000,
            cut: options.longer === "cut",
        },
        options.maxSec,
        1
    );
}

async function decodeFloat32(
    inputPath: string,
    options: {
        fromSec?: number;
        channel?: 0 | 1;
        signal?: AbortSignal;
        decoderThreads?: number;
        timeoutMs?: number;
        /** Instead of `timeoutMs`: the longest wait for the next sound. */
        stallMs?: number;
        /** End at `duration`. Without it a longer file is read one second further, so it is seen and refused. */
        cut?: boolean;
    },
    duration: number,
    tracks: number
) {
    options.signal?.throwIfAborted();
    const filters = Array.from({ length: tracks }, (_, index) => `[0:a:${index}]${CONTAINER_CLOCK_FILTER}[a${index}]`);
    filters.push(
        Array.from({ length: tracks }, (_, index) => `[a${index}]`).join("") +
            (tracks === 1 ? "anull" : `amix=inputs=${tracks}:duration=longest:normalize=0`) +
            (options.channel === undefined ? "[out]" : `[mixed];[mixed]pan=mono|c0=c${options.channel}[out]`)
    );
    const { stallMs } = options;
    const proc = Bun.spawn(
        [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            ...(options.fromSec === undefined ? [] : ["-ss", String(options.fromSec)]),
            ...(options.decoderThreads === undefined ? [] : ["-threads", String(options.decoderThreads)]),
            "-i",
            inputPath,
            "-filter_complex",
            filters.join(";"),
            ...(options.decoderThreads === undefined
                ? []
                : ["-filter_complex_threads", String(options.decoderThreads)]),
            "-map",
            "[out]",
            "-t",
            String(duration + (options.fromSec === undefined && !options.cut ? 1 : 0)),
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_f32le",
            "-f",
            "f32le",
            "pipe:1",
        ],
        {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            ...(stallMs === undefined ? { timeout: options.timeoutMs ?? 30_000 } : {}),
            killSignal: "SIGKILL",
            ...(options.signal ? { signal: options.signal } : {}),
        }
    );
    let stalled = false;
    const stall =
        stallMs === undefined
            ? undefined
            : setTimeout(() => {
                  stalled = true;
                  proc.kill("SIGKILL");
              }, stallMs);
    // ffmpeg has an output duration cap; also cap retained output independently.
    const maxBytes = Math.ceil(duration * 16_000) * 4;
    const read = async () => {
        // A long track can be hundreds of megabytes. Release each pipe chunk as it
        // arrives instead of keeping a second recording until Buffer.concat finishes.
        const chunks: Uint8Array[] = [];
        const track = duration > 60 ? new ArrayBuffer(0, { maxByteLength: maxBytes }) : undefined;
        let total = 0;
        for await (const chunk of proc.stdout) {
            stall?.refresh();
            total += chunk.byteLength;
            if (total > maxBytes) {
                proc.kill("SIGKILL");
                throw new Error("Audio window exceeded its PCM byte budget");
            }
            if (track) {
                if (total > track.byteLength) {
                    track.resize(Math.min(maxBytes, Math.ceil(total / 1048576) * 1048576));
                }
                new Uint8Array(track, total - chunk.byteLength, chunk.byteLength).set(chunk);
            } else {
                chunks.push(chunk);
            }
        }
        if (!track) {
            return Buffer.concat(chunks);
        }
        track.resize(total);
        return Buffer.from(track);
    };
    const [bytes, stderr, code] = await Promise.all([read(), new Response(proc.stderr).text(), proc.exited]).finally(
        () => clearTimeout(stall)
    );
    options.signal?.throwIfAborted();
    if (stalled) {
        throw new AudioDecodeStalledError(stallMs!);
    }

    if (proc.signalCode) {
        throw new Error(`Audio window decode stopped by ${proc.signalCode}: ${stderr.slice(-1500)}`);
    }

    if (code !== 0 || bytes.byteLength % 4 !== 0) {
        throw new AudioUnreadableError(code, stderr.slice(-1500));
    }
    if (endianness() === "LE") {
        const { buffer, byteOffset, byteLength } = bytes;
        return new Float32Array(
            byteOffset === 0 && buffer.byteLength === byteLength
                ? buffer
                : buffer.slice(byteOffset, byteOffset + byteLength)
        );
    }
    const samples = new Float32Array(bytes.byteLength / 4);
    for (let index = 0; index < samples.length; index++) {
        samples[index] = bytes.readFloatLE(index * 4);
    }
    return samples;
}

/**
 * Convert any audio buffer to 16kHz mono 16-bit WAV.
 * Tries afconvert (macOS built-in, zero deps) then ffmpeg.
 */
export async function convertToWhisperWav(audio: Buffer | string): Promise<Buffer> {
    const tmpIn = join(tmpdir(), `gt-audio-in-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const tmpOut = `${tmpIn}.wav`;

    if (typeof audio === "string") {
        // Input is a file path — use it directly
        return convertFileToWhisperWav(audio, tmpOut);
    }

    await Bun.write(tmpIn, audio);

    try {
        return await convertFileToWhisperWav(tmpIn, tmpOut);
    } finally {
        cleanup(tmpIn);
    }
}

/**
 * The filter that keeps an audio stream on its container's clock: a first sample that starts after the first video
 * frame, and any gap in the timestamps, are filled with silence, so a time in the output is a time in the movie.
 */
export const CONTAINER_CLOCK_FILTER = "aresample=async=1:first_pts=0";

/**
 * True when afconvert would lose the input's clock: a container with a video stream, or an audio stream that starts
 * after 0. afconvert reads the first sample as time 0 and cannot pad, so such an input goes to ffmpeg.
 */
async function needsContainerClock(inputPath: string): Promise<boolean> {
    try {
        const proc = Bun.spawn(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,start_time", "-of", "csv=p=0", inputPath],
            { stdout: "pipe", stderr: "pipe" }
        );
        const [text] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        await proc.exited;

        if (proc.exitCode !== 0) {
            return false;
        }

        return text
            .trim()
            .split("\n")
            .some((line) => {
                const [type, start] = line.split(",");
                return type === "video" || (type === "audio" && Number(start) > 0.001);
            });
    } catch (error) {
        logger.debug({ error, inputPath }, "ffprobe could not read the input; afconvert is tried first");
        return false;
    }
}

async function convertFileToWhisperWav(inputPath: string, outputPath: string): Promise<Buffer> {
    try {
        const afResult = (await needsContainerClock(inputPath)) ? null : await tryAfconvert(inputPath, outputPath);

        if (afResult) {
            return afResult;
        }

        const ffResult = await tryFfmpeg(inputPath, outputPath);

        if (ffResult) {
            return ffResult;
        }

        throw new Error(
            "Cannot convert audio. Install ffmpeg (brew install ffmpeg) or use WAV input.\n" +
                "On macOS, afconvert should work automatically for most formats."
        );
    } catch (err) {
        cleanup(outputPath);
        throw err;
    }
}

async function tryAfconvert(inputPath: string, outputPath: string): Promise<Buffer | null> {
    try {
        // LEI16@16000 = Little-Endian Integer 16-bit at 16kHz, -c 1 = mono
        const proc = Bun.spawn(["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", inputPath, outputPath], {
            stdout: "pipe",
            stderr: "pipe",
        });

        await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        await proc.exited;

        if (proc.exitCode !== 0) {
            return null;
        }

        if (!existsSync(outputPath)) {
            return null;
        }

        const result = Buffer.from(readFileSync(outputPath));
        cleanup(outputPath);
        return result;
    } catch {
        return null;
    }
}

async function tryFfmpeg(inputPath: string, outputPath: string): Promise<Buffer | null> {
    try {
        const proc = Bun.spawn(
            [
                "ffmpeg",
                "-y",
                "-i",
                inputPath,
                "-vn",
                "-af",
                CONTAINER_CLOCK_FILTER,
                "-ar",
                "16000", // 16kHz
                "-ac",
                "1", // mono
                "-acodec",
                "pcm_s16le", // 16-bit signed little-endian
                "-f",
                "wav",
                outputPath,
            ],
            { stdout: "pipe", stderr: "pipe" }
        );

        await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        await proc.exited;

        if (proc.exitCode !== 0) {
            return null;
        }

        if (!existsSync(outputPath)) {
            return null;
        }

        const result = Buffer.from(readFileSync(outputPath));
        cleanup(outputPath);
        return result;
    } catch {
        return null;
    }
}

/** Bitrate for 16kHz mono MP3 — transparent for speech, small, universally accepted. */
export const MONO_MP3_BITRATE_KBPS = 128;

/**
 * The ffmpeg argv of `convertFileToMonoMp3`: the input's audio tracks `tracks` (`a:N`, default the first), mixed with
 * no level change when there are several, each kept on the container's clock, as one 16 kHz mono MP3.
 */
export function monoMp3Args(options: { input: string; output: string; tracks?: readonly number[] }): string[] {
    const tracks = options.tracks && options.tracks.length > 0 ? options.tracks : [0];
    const audio =
        tracks.length === 1
            ? ["-map", `0:a:${tracks[0]}`, "-af", CONTAINER_CLOCK_FILTER]
            : [
                  "-filter_complex",
                  `${tracks.map((index) => `[0:a:${index}]`).join("")}amix=inputs=${tracks.length}:normalize=0,${CONTAINER_CLOCK_FILTER}[heard]`,
                  "-map",
                  "[heard]",
              ];

    return [
        "ffmpeg",
        "-y",
        ...hlsInputArgs(options.input),
        "-i",
        options.input,
        "-vn",
        ...audio,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "libmp3lame",
        "-b:a",
        `${MONO_MP3_BITRATE_KBPS}k`,
        options.output,
    ];
}

/**
 * Transcode any audio file to a single 16kHz mono MP3.
 *
 * This is the lowest common denominator every cloud STT model accepts:
 * `whisper-1` tolerates m4a/ogg/etc, but `gpt-4o-transcribe` rejects many
 * containers ("does not support the format"). MP3 is transparent for speech,
 * far smaller than WAV, and matches the split-segment encoding so a
 * re-encode of an already-split chunk is a harmless round-trip.
 *
 * `timeoutMs` bounds the transcode: on expiry ffmpeg is killed, the partial output removed, and
 * the call throws. A network input (an HLS playlist) needs it, since a live stream never ends.
 * `tracks` picks the audio tracks to hear (see `monoMp3Args`); a late first sample keeps its place.
 *
 * @returns the output path on success.
 */
export async function convertFileToMonoMp3(
    inputPath: string,
    outputPath: string,
    options: { timeoutMs?: number; tracks?: readonly number[] } = {}
): Promise<string> {
    const proc = Bun.spawn(monoMp3Args({ input: inputPath, output: outputPath, tracks: options.tracks }), {
        stdout: "pipe",
        stderr: "pipe",
    });

    let timedOut = false;
    const timer =
        options.timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                  timedOut = true;
                  proc.kill("SIGKILL");
              }, options.timeoutMs);

    const [, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    clearTimeout(timer);

    if (timedOut) {
        cleanup(outputPath);
        throw new Error(`ffmpeg mp3 transcode did not finish within ${options.timeoutMs} ms`);
    }

    if (proc.exitCode !== 0 || !existsSync(outputPath)) {
        cleanup(outputPath);
        throw new Error(`ffmpeg mp3 transcode failed (exit ${proc.exitCode}): ${stderr.slice(-500)}`);
    }

    return outputPath;
}

/**
 * If the WAV is already 16kHz/mono/16-bit, return as-is.
 * Otherwise convert it.
 */
async function ensureWhisperFormat(wav: Buffer): Promise<Buffer> {
    const sampleRate = wav.readUInt32LE(24);
    const numChannels = wav.readUInt16LE(22);
    const bitsPerSample = wav.readUInt16LE(34);

    if (sampleRate === 16000 && numChannels === 1 && bitsPerSample === 16) {
        return wav;
    }

    // Need resampling — convert via external tool
    return convertToWhisperWav(wav);
}

/**
 * Parse a 16kHz mono 16-bit WAV buffer into Float32Array [-1, 1].
 */
function parseWavToFloat32(wav: Buffer): Float32Array {
    if (!isWav(wav)) {
        throw new Error("Not a valid WAV file");
    }

    // Find the "data" chunk — it's not always at offset 44
    let offset = 12; // skip RIFF header (12 bytes)

    while (offset < wav.length - 8) {
        const chunkId = wav.toString("ascii", offset, offset + 4);
        const chunkSize = wav.readUInt32LE(offset + 4);

        if (chunkId === "data") {
            offset += 8; // skip chunk header
            const pcm = wav.subarray(offset, offset + chunkSize);
            const numChannels = wav.readUInt16LE(22);
            const bitsPerSample = wav.readUInt16LE(34);

            if (bitsPerSample === 16) {
                const bytesPerSample = 2 * numChannels;
                const sampleCount = Math.floor(pcm.length / bytesPerSample);
                const samples = new Float32Array(sampleCount);

                for (let i = 0; i < sampleCount; i++) {
                    // Take first channel, normalize Int16 to [-1, 1]
                    samples[i] = pcm.readInt16LE(i * bytesPerSample) / 32768;
                }

                return samples;
            }

            if (bitsPerSample === 32) {
                const audioFormat = wav.readUInt16LE(20);
                const sampleCount = Math.floor(pcm.length / (4 * numChannels));
                const samples = new Float32Array(sampleCount);

                if (audioFormat === 3) {
                    // IEEE Float: copy to aligned buffer to avoid RangeError on unaligned byteOffset
                    const aligned = new Uint8Array(pcm.length);
                    pcm.copy(aligned);
                    const floatView = new Float32Array(aligned.buffer);

                    for (let i = 0; i < sampleCount; i++) {
                        samples[i] = floatView[i * numChannels];
                    }
                } else {
                    // Int32 PCM: normalize to [-1, 1]
                    for (let i = 0; i < sampleCount; i++) {
                        samples[i] = pcm.readInt32LE(i * 4 * numChannels) / 2147483648;
                    }
                }

                return samples;
            }

            throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}`);
        }

        // Next chunk (pad to even boundary)
        offset += 8 + chunkSize + (chunkSize % 2);
    }

    throw new Error("No 'data' chunk found in WAV file");
}

function isWav(buf: Buffer): boolean {
    return buf.length > 44 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE";
}

function cleanup(path: string): void {
    try {
        unlinkSync(path);
    } catch {
        // ignore
    }
}

/** Transcode an audio file to an arbitrary ffmpeg container/format. General
 *  format conversion; for the STT-normalized paths prefer
 *  `convertFileToMonoMp3` / `convertToWhisperWav`. */
export async function convertAudioFormat(
    inputPath: string,
    outputPath: string,
    targetFormat: string = "mp3"
): Promise<string> {
    try {
        const outputDir = dirname(outputPath);

        if (!existsSync(outputDir)) {
            await mkdir(outputDir, { recursive: true });
        }

        logger.info(`Converting ${inputPath} to ${targetFormat} format...`);

        const proc = Bun.spawn(["ffmpeg", "-i", inputPath, "-f", targetFormat, "-y", outputPath], {
            stdio: ["ignore", "pipe", "pipe"],
        });

        const [, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        const exitCode = await proc.exited;

        if (exitCode !== 0) {
            throw new Error(`FFmpeg conversion failed: ${stderr}`);
        }

        logger.info(`Audio conversion completed: ${outputPath}`);

        return outputPath;
    } catch (error) {
        logger.error(`Audio conversion failed: ${error}`);
        throw error;
    }
}
