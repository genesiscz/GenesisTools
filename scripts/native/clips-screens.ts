#!/usr/bin/env bun
/**
 * Takes the pictures of every screen of the Clips window and writes `journey.json` beside them. It is a UI test that
 * also collects: a step that gives no picture, a nearly black or one-colour picture, or a control without a name
 * fails the run (the other steps are still made).
 *
 *   bun scripts/native/clips-screens.ts --out <folder> [--app <GenesisTools.app or the folder that holds Applications>]
 *       [--binary <copy of its program under another name>]
 *       [--home <copy of a GENESIS_TOOLS_HOME with real clips>] [--drawing <folder>]... [--movie <file>]
 *       [--recording <movie for the recording editor, its .transcript.json beside it>]
 *       [--short <finished short.mp4>] [--polish <folder of before and after pictures>] [--only id,id] [--light]
 *       [--small] [--pick name=value]... [--commit <sha of the app>] [--wrap <command>]... [--timeout <s>] [--list]
 *
 * The app draws each step off screen (`--clips --snapshot`), so nothing comes to the front and nothing takes the keys.
 * With `--home` the app's service runs on that folder and may write into it: give a copy, never your own home.
 * Without `--home` the steps that have a fixture run on invented data; the others are skipped with a line.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { launch, picksOf, Skip } from "./clips-screens.data";
import { writePages } from "./clips-screens.pages";
import { blank, capture, publish } from "./clips-screens.pictures";
import {
    type AppStep,
    CHAPTERS,
    type CropStep,
    type FrameStep,
    type PairStep,
    type RecorderStep,
    STEPS,
} from "./clips-screens.steps";
import { appEnv, applyEdit, appPaths, type Made, runJourney, snapshot } from "./screens-runner";

const NORMAL = { width: 1440, height: 900 };
const SMALL = { width: 1100, height: 720 };
const WIDE = { width: 1500, height: 940 };

const { values: options } = parseArgs({
    options: {
        out: { type: "string" },
        app: { type: "string" },
        binary: { type: "string" },
        home: { type: "string" },
        drawing: { type: "string", multiple: true },
        movie: { type: "string" },
        recording: { type: "string" },
        short: { type: "string" },
        polish: { type: "string" },
        only: { type: "string" },
        light: { type: "boolean" },
        small: { type: "boolean" },
        pick: { type: "string", multiple: true },
        commit: { type: "string" },
        wrap: { type: "string", multiple: true },
        timeout: { type: "string" },
        list: { type: "boolean" },
    },
});

async function shoot(step: AppStep, args: string[], target: string, work: string): Promise<Made> {
    const { binary, appHome } = appPaths(options.app, options.binary);
    const raw = join(work, `${step.id}.png`);
    const size = step.small || options.small ? SMALL : step.wide ? WIDE : NORMAL;
    const light = step.light || options.light ? ["--light"] : [];
    const { made, faults } = await snapshot({
        binary,
        raw,
        env: appEnv(appHome, options.home ? resolve(options.home) : join(work, "home")),
        wrap: options.wrap,
        seconds: options.timeout,
        twice: step.twice,
        args: ["--clips", "--voice", "--width", String(size.width), "--height", String(size.height), ...light, ...args],
    });

    if (!made) {
        return { files: [], faults };
    }

    await publish(raw, target);

    if (step.noStage) {
        await cut(target, "crop=iw*0.665:ih:0:0");
    }

    const empty = await blank(target);
    return { files: [target], faults: empty ? [empty, ...faults] : faults };
}

async function record(step: RecorderStep, target: string, work: string): Promise<Made> {
    if (!options.recording) {
        throw new Skip("needs --recording");
    }

    const { binary, appHome } = appPaths(options.app, options.binary);
    const folder = join(work, step.id);
    mkdirSync(folder);
    const source = resolve(options.recording);
    const movie = join(folder, basename(source));
    const transcript = source.replace(/\.[a-z0-9]+$/i, ".transcript.json");
    copyFileSync(source, movie);

    if (existsSync(transcript)) {
        copyFileSync(transcript, join(folder, basename(transcript)));
    }

    const childEnv = appEnv(appHome, options.home ? resolve(options.home) : join(work, "home"));
    const raw = join(work, `${step.id}.png`);
    if (step.recorder.ops) {
        const refused = await applyEdit(movie, step.recorder.ops, childEnv);

        if (refused) {
            return { files: [], faults: [`the edit was refused: ${refused.slice(-200)}`] };
        }
    }

    const { made, faults } = await snapshot({
        binary,
        raw,
        env: childEnv,
        wrap: options.wrap,
        seconds: options.timeout,
        args: [
            "--recorder",
            "--edit",
            movie,
            "--width",
            String(WIDE.width),
            "--height",
            String(WIDE.height),
            "--at",
            "14",
            step.light || options.light ? "--light" : "--dark",
            "--tab",
            step.recorder.tool,
            ...(step.recorder.args ?? []),
        ],
    });

    if (!made) {
        return { files: [], faults };
    }

    await publish(raw, target);
    const empty = await blank(target);
    return { files: [target], faults: empty ? [empty, ...faults] : faults };
}

async function cut(file: string, filter: string): Promise<void> {
    const part = `${file}.part.png`;
    const { code, text } = await capture(["ffmpeg", "-v", "error", "-y", "-i", file, "-vf", filter, part]);

    if (code !== 0) {
        throw new Error(`no crop: ${text.trim().slice(0, 200)}`);
    }

    renameSync(part, file);
}

async function frame(step: FrameStep, target: string): Promise<Made> {
    if (!options.short) {
        throw new Skip("needs --short");
    }

    const { code, text } = await capture([
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-ss",
        String(step.frameAtSec),
        "-i",
        resolve(options.short),
        "-frames:v",
        "1",
        target,
    ]);

    if (code !== 0 || !existsSync(target)) {
        return { files: [], faults: [`no frame: ${text.trim().slice(0, 200)}`] };
    }

    const empty = await blank(target);
    return { files: [target], faults: empty ? [empty] : [] };
}

/** "run:<id>" is the picture that this run made of that step, so a pair can end on the app of today. */
function pairSource(name: string, folder: string): string {
    if (!name.startsWith("run:")) {
        return join(resolve(options.polish ?? ""), name);
    }

    const id = name.slice("run:".length);
    const index = STEPS.findIndex((other) => other.id === id);
    return join(folder, `${String(index + 1).padStart(2, "0")}-${id}.png`);
}

async function pair(step: PairStep, target: string, folder: string): Promise<Made> {
    if (!options.polish) {
        throw new Skip("needs --polish");
    }

    const files: string[] = [];

    for (const [side, name] of Object.entries(step.pair)) {
        const source = pairSource(name, folder);

        if (!existsSync(source)) {
            throw new Skip(`needs ${name} in the --polish folder`);
        }

        const file = target.replace(/\.png$/, `-${side}.png`);
        await publish(source, file);
        files.push(file);
    }

    return { files, faults: [] };
}

async function crop(step: CropStep, target: string, folder: string): Promise<Made> {
    const index = STEPS.findIndex((other) => other.id === step.crop.of);
    const source = join(folder, `${String(index + 1).padStart(2, "0")}-${step.crop.of}.png`);

    if (!existsSync(source)) {
        throw new Skip(`needs the picture of ${step.crop.of}`);
    }

    const { x, y, width, height } = step.crop;
    const filter = `crop=iw*${width}:ih*${height}:iw*${x}:ih*${y}`;
    const { code, text } = await capture(["ffmpeg", "-v", "error", "-y", "-i", source, "-vf", filter, target]);

    if (code !== 0 || !existsSync(target)) {
        return { files: [], faults: [`no crop: ${text.trim().slice(0, 200)}`] };
    }

    const empty = await blank(target);
    return { files: [target], faults: empty ? [empty] : [] };
}

async function main(): Promise<number> {
    return runJourney({
        usage: "usage: bun scripts/native/clips-screens.ts --out <folder> [options], see the top of the file",
        steps: STEPS,
        chapters: CHAPTERS,
        options,
        fileName: (step, number) => `${String(number).padStart(2, "0")}-${step.id}.png`,
        prepare: async () => {
            const work = mkdtempSync(join(tmpdir(), "clips-screens-"));
            const pages = join(work, "pages");
            writePages(pages);
            // After the folders of the caller, so that theirs win.
            options.drawing = [...(options.drawing ?? []), pages];
            const picks = picksOf(options);

            return {
                binary: appPaths(options.app, options.binary).binary,
                make: async (step, { target, work, folder }) => {
                    if ("pair" in step) {
                        return pair(step, target, folder);
                    }

                    if ("crop" in step) {
                        return crop(step, target, folder);
                    }

                    if ("frameAtSec" in step) {
                        return frame(step, target);
                    }

                    if ("recorder" in step) {
                        return record(step, target, work);
                    }

                    return shoot(step, launch(options, step, picks), target, work);
                },
            };
        },
    });
}

process.exitCode = await main();
