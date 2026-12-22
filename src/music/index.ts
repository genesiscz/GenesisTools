#!/usr/bin/env bun
import { readFile, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { runTool } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import {
    analyzeTrack,
    auditionMusic,
    builtinScore,
    CHOSEN_TAP,
    composeSong,
    drawSpectrogram,
    drumCatalog,
    excerpt,
    exportSamplePack,
    installSamples,
    installSoundfont,
    listSampleSets,
    measureAudio,
    mixMusic,
    PINNED_SOUNDFONT,
    renderScore,
    resolvePatch,
    type Score,
    SONG_LENGTHS,
    STYLE_NAMES,
    STYLES,
    SYNTH_PRESETS,
    sampleNames,
    scoreSchema,
    soundfontPaths,
    TABLE_NAMES,
    TAPS,
    TRACK_KEYS,
    tapAudio,
    tapAudition,
    verifySoundfont,
    withMusicSignal,
} from "@genesiscz/utils/music";
import { publishAudio } from "@genesiscz/utils/music/process";
import { Command, InvalidArgumentError } from "commander";

const program = new Command("music").description("Reproducible offline music and effects, mastered by loudness");

function number(value: string): number {
    const result = Number(value);

    if (!Number.isFinite(result)) {
        throw new InvalidArgumentError("Expected a finite number");
    }

    return result;
}

/** `Number("")` is 0, so an empty entry would mean the start of the file. */
const numbers = (value: string) =>
    value.split(",").map((entry) => number(entry.trim() === "" ? "an empty entry" : entry));
const addNumbers = (value: string, before?: number[]) => [...(before ?? []), ...numbers(value)];

program
    .command("list")
    .description("List built-in scores and preserved tap variants")
    .action(() => {
        out.result({
            tracks: TRACK_KEYS.map((key) => {
                const score = builtinScore(key);
                return { key, title: score.title, bpm: score.bpm, seconds: score.seconds, end: score.end };
            }),
            songs: STYLE_NAMES.map((style) => ({ style, bpm: STYLES[style].bpm, about: STYLES[style].about })),
            taps: TAPS.map(([key, description]) => ({ key, description })),
        });
    });

program
    .command("score")
    .argument("<track>")
    .description("Print a built-in score as editable JSON")
    .action((track: string) => {
        out.result(builtinScore(track));
    });

program
    .command("presets")
    .description("List the synth presets a score part can name, or print one as an editable patch")
    .argument("[name]")
    .option("--tables", "List the wavetables an oscillator can read")
    .action((name: string | undefined, options: { tables?: boolean }) => {
        if (options.tables) {
            out.result({ tables: TABLE_NAMES });
            return;
        }

        out.result(name ? resolvePatch(name) : { presets: Object.keys(SYNTH_PRESETS) });
    });

interface DrumOptions {
    pack?: string;
    seed?: number;
    bpm?: number;
    overwrite?: boolean;
}

program
    .command("drums")
    .description("List the generated drums, grooves and kits, or write them all as a sample pack")
    .option("--pack <folder>", "Write every drum and break as WAV files into this folder")
    .option("--seed <n>", "Another number is another drummer", number)
    .option("--bpm <n>", "Tempo of the breaks in the pack (default 174)", number)
    .option("--overwrite", "Replace files of an earlier pack")
    .action(async (options: DrumOptions) => {
        out.result(options.pack ? await exportSamplePack({ ...options, folder: options.pack }) : drumCatalog());
    });

const samples = program.command("samples").description("Manage the pinned drum sample sets");
samples
    .command("install")
    .argument("[set]", "One set; the default sets without it (an opt-in set installs only by name)")
    .description("Download the missing files of the pinned sets and verify each SHA-256")
    .action(async (set?: string) => {
        out.result(await installSamples(set));
    });
samples
    .command("list")
    .argument("[set]", "Print the sample names of one set")
    .description("Show the sets and how many files are installed, without downloading")
    .action(async (set?: string) => {
        out.result(set ? { samples: sampleNames(set) } : await listSampleSets());
    });

const soundfont = program.command("soundfont").description("Manage the explicitly pinned sample asset");
soundfont
    .command("install")
    .description("Download and verify GeneralUser GS 2.0.3 and its full license")
    .action(async () => {
        out.result({ ...(await installSoundfont()), provenance: PINNED_SOUNDFONT });
    });
soundfont
    .command("show")
    .description("Read and verify the installed asset without downloading")
    .action(async () => {
        const paths = soundfontPaths();
        out.result({ ...paths, sha256: await verifySoundfont(paths.file), provenance: PINNED_SOUNDFONT });
    });

interface MasterOptions {
    out: string;
    soundfont?: string;
    lufs?: number;
    peak?: number;
    from?: number;
    to?: number;
    stems?: string;
    threads?: number;
    overwrite?: boolean;
}

interface RenderOptions extends MasterOptions {
    score?: string;
}

/** The options that every command which ends in a master has. */
function masterOptions(command: Command): Command {
    return command
        .option("--soundfont <file>", "Explicit alternate SoundFont, whose hash is recorded")
        .option("--lufs <number>", "Integrated loudness target; default: the score master, else -20", number)
        .option("--peak <db>", "True-peak ceiling; default: the score master, else -3", number)
        .option("--from <seconds>", "Render a passage: its start", number)
        .option("--to <seconds>", "Render a passage: its end", number)
        .option("--stems <folder>", "Also write each part and bus as a FLAC file, for a DAW")
        .option("--threads <n>", "Threads that render stems; the sound does not depend on it", number)
        .option("--overwrite", "Replace the output only after successful mastering");
}

const master = (score: Score, options: MasterOptions) =>
    renderScore({
        score:
            options.from === undefined && options.to === undefined
                ? score
                : excerpt(score, { from: options.from ?? 0, to: options.to ?? score.seconds }),
        output: options.out,
        soundfont: options.soundfont,
        targetLufs: options.lufs,
        peakDb: options.peak,
        overwrite: options.overwrite,
        stems: options.stems,
        threads: options.threads,
    });

interface SongOptions extends Omit<MasterOptions, "out"> {
    out?: string;
    seed: number;
    key?: string;
    length?: string | boolean;
}

masterOptions(
    program
        .command("song")
        .argument("<style>", STYLE_NAMES.join(", "))
        .option("--seed <n>", "Another number is another song in the same style", number, 1)
        .option("--key <note>", "Root note, such as F or F#; default: the seed picks one")
        .option("--length [length]", "full (default) is over five minutes, short is about three")
        .option("--out <file>", "New .wav or .m4a output; without it the score is printed as JSON")
)
    .description("Compose a whole drum and bass song, with every sound made by a program")
    .action(async (style: string, options: SongOptions) => {
        const length = await pickEnumFlag({
            tool: "tools music",
            subcommand: ["song", style],
            flag: "--length",
            given: options.length,
            values: SONG_LENGTHS,
            fallback: "full",
        });

        if (length === null) {
            return;
        }

        const score = composeSong({ ...options, style, length });
        const { out: output } = options;

        if (output === undefined) {
            out.result(score);
            return;
        }

        out.result({ title: score.title, seed: options.seed, ...(await master(score, { ...options, out: output })) });
    });

masterOptions(
    program
        .command("render")
        .argument("[track]", "Built-in key", "PulseLight")
        .requiredOption("--out <file>", "New .wav or .m4a output")
        .option("--score <json>", "Custom score document, instead of a built-in")
)
    .description("Render a score: SoundFont parts through FluidSynth, synth parts and effects in the stem mixer")
    .action(async (track: string, options: RenderOptions) => {
        const score = options.score
            ? scoreSchema.parse(SafeJSON.parse(await readFile(options.score, "utf8"), { strict: true }))
            : builtinScore(track);
        out.result(await master(score, options));
    });

program
    .command("measure")
    .argument("<file>")
    .description("Read integrated LUFS, true peak, band RMS and SHA-256")
    .action(async (file: string) => out.result(await measureAudio(file)));

program
    .command("analyze")
    .argument("<file>")
    .option("--against <file>", "Compare with a track of your own instead of released drum and bass")
    .option("--picture <png>", "Also draw a spectrogram of the loudest passage")
    .description("Judge a mix in numbers: the balance of its loudest passage, stereo width, crest and loudness range")
    .action(async (file: string, options: { against?: string; picture?: string }) => {
        const report = await analyzeTrack({ file, against: options.against });

        if (options.picture) {
            const { from, seconds } = report.passage;
            await drawSpectrogram({ file, output: options.picture, from, seconds: Math.min(12, seconds) });
        }

        out.result(report);
    });

interface MixCliOptions {
    music: string;
    end: number;
    out: string;
    volume: number;
    fadeIn: number;
    fadeOut: number;
    duck: boolean;
    threshold: number;
    ratio: number;
    attackMs: number;
    releaseMs: number;
    overwrite?: boolean;
}

program
    .command("mix")
    .argument("<video>")
    .requiredOption("--music <file>", "Rendered music")
    .requiredOption("--end <seconds>", "Written ending from the score, not the file duration", number)
    .requiredOption("--out <mp4>", "New movie")
    .option("--volume <gain>", "Music gain, 0.6 puts a -20 LUFS track near -24.4 LUFS", number, 0.6)
    .option("--fade-in <seconds>", "Mix-time music fade-in", number, 1.5)
    .option("--fade-out <seconds>", "Mix-time music fade-out", number, 3)
    .option("--no-duck", "Disable effects-driven ducking")
    .option("--threshold <level>", "Sidechain threshold", number, 0.03)
    .option("--ratio <number>", "Sidechain ratio", number, 4)
    .option("--attack-ms <ms>", "Ducking attack", number, 8)
    .option("--release-ms <ms>", "Ducking release", number, 350)
    .option("--overwrite", "Replace output only after a successful mix")
    .description("Align the written end to the movie end, fade and duck under its effects; copy picture")
    .action(async (video: string, options: MixCliOptions) => {
        out.result(await mixMusic({ video, ...options, output: options.out }));
    });

interface AuditionOptions {
    out: string;
    seconds: number;
    start?: number[];
    match?: boolean;
    overwrite?: boolean;
}
program
    .command("audition")
    .argument("<files...>", "Tracks, in playback order")
    .requiredOption("--out <file>", "New .wav or .m4a reel")
    .option("--seconds <n>", "Seconds per variant", number, 24)
    .option("--start <n,...>", "Start inside each variant (default 12); several starts make several rounds", addNumbers)
    .option("--match", "Play all variants equally loud, so that louder is not mistaken for better")
    .option("--overwrite", "Replace output after success")
    .description("Put equally long excerpts in one listening reel")
    .action(async (files: string[], options: AuditionOptions) => {
        out.result(await auditionMusic({ ...options, files, output: options.out }));
    });

interface TapOptions {
    out: string;
    all?: boolean;
    overwrite?: boolean;
}
program
    .command("tap")
    .argument("[key]", "Tap key", CHOSEN_TAP)
    .requiredOption("--out <wav>", "New WAV output")
    .option("--all", "Audition all ten, repeated three times")
    .option("--overwrite", "Replace output after synthesis")
    .description("Generate a seeded UI tap, or the original ten-variant audition reel")
    .action(async (key: string, options: TapOptions) => {
        if (extname(options.out).toLowerCase() !== ".wav") {
            throw new InvalidArgumentError("Tap output must use a .wav extension");
        }

        const audio = options.all ? tapAudition() : tapAudio(key);
        await publishAudio({
            output: options.out,
            overwrite: options.overwrite,
            prepare: async (temporary) => {
                await writeFile(temporary, audio);
            },
        });
        out.result({ output: options.out, key: options.all ? "all-ten" : key });
    });

await withInterrupt(
    async (signal) => {
        try {
            await withMusicSignal({ signal, run: () => runTool(program, { tool: "music" }) });
        } finally {
            if (signal.aborted) {
                process.exitCode = 130;
            }
        }
    },
    { handleTermination: true }
);
