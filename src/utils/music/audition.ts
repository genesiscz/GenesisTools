import { resolve } from "node:path";
import { RATE } from "./dsp";
import { loudness } from "./loudness";
import { publishAudio, runAudio } from "./process";
import { audioCodec } from "./render";
import { readFloat } from "./stem";

/** Files are brought down to the quietest one, so that louder is never mistaken for better. */
async function matchGains(files: string[], starts: number[], seconds: number): Promise<number[]> {
    const levels: number[] = [];

    for (const file of files) {
        let power = 0;

        for (const start of starts) {
            const { lufs } = loudness(await readFloat(file, Math.round(seconds * RATE), undefined, start));

            if (lufs === null) {
                throw new Error(`${file} is silent from ${start} s, so its loudness cannot be matched`);
            }

            power += 10 ** (lufs / 10) / starts.length;
        }

        levels.push(10 * Math.log10(power));
    }

    const quietest = Math.min(...levels);
    return levels.map((level) => quietest - level);
}

/**
 * One reel for the ear: the same seconds of every file, one after the other. With several starts the reel goes through
 * all files at the first place, then at the next.
 */
export async function auditionMusic(options: {
    files: string[];
    output: string;
    seconds?: number;
    start?: number | number[];
    /** Play all files equally loud. */
    match?: boolean;
    overwrite?: boolean;
}): Promise<{ output: string; order: string[]; gainsDb?: number[] }> {
    const seconds = options.seconds ?? 24;
    const starts = [options.start ?? 12].flat();

    if (
        options.files.length < 2 ||
        options.files.length > 10 ||
        !Number.isFinite(seconds) ||
        seconds <= 0 ||
        seconds > 120 ||
        starts.length === 0 ||
        starts.length > 20 ||
        starts.some((start) => !Number.isFinite(start) || start < 0)
    ) {
        throw new Error("Audition needs 2 to 10 files, 0 to 120 seconds each, and a nonnegative start");
    }

    if (options.match && seconds < 0.4) {
        throw new Error("A match needs at least 0.4 seconds of each file, the shortest time a loudness meter reads");
    }

    const files = options.files.map((file) => resolve(file));

    if (files.includes(resolve(options.output))) {
        throw new Error("Audition output must differ from the source files");
    }

    const gains = options.match ? await matchGains(files, starts, seconds) : undefined;
    const cuts = starts.flatMap((start) => files.map((_, index) => ({ start, index })));
    const chains = cuts.map(
        ({ start, index }, cut) =>
            `[${index}:a:0]atrim=start=${start}:duration=${seconds},asetpts=PTS-STARTPTS,` +
            `aformat=sample_rates=48000:channel_layouts=stereo,${gains ? `volume=${gains[index].toFixed(2)}dB,` : ""}` +
            `apad,atrim=duration=${seconds}[a${cut}]`
    );
    chains.push(`${cuts.map((_, cut) => `[a${cut}]`).join("")}concat=n=${cuts.length}:v=0:a=1[out]`);
    const codec = await audioCodec(options.output);
    await publishAudio({
        output: options.output,
        overwrite: options.overwrite,
        prepare: async (temporary) => {
            await runAudio([
                "ffmpeg",
                "-hide_banner",
                "-nostdin",
                "-v",
                "error",
                "-y",
                ...files.flatMap((file) => ["-i", file]),
                "-filter_complex",
                chains.join(";"),
                "-map",
                "[out]",
                "-map_metadata",
                "-1",
                "-fflags",
                "+bitexact",
                "-flags:a",
                "+bitexact",
                "-threads",
                "1",
                ...codec,
                temporary,
            ]);
        },
    });
    return {
        output: resolve(options.output),
        order: cuts.map(({ index }) => files[index]),
        ...(gains ? { gainsDb: gains.map((db) => Number(db.toFixed(1))) } : {}),
    };
}
