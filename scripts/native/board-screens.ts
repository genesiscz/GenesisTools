#!/usr/bin/env bun
/**
 * Takes the pictures of what is new or changed in the Clips window, the recording editor, the Voices window and the
 * settings pages, all on invented data, and writes them for a board: `shots/<step>.png` and `journey.json` with the
 * features, their pull requests and the marked parts. `steps.json` beside them says how each step went.
 *
 *   bun scripts/native/board-screens.ts --out <folder> [--meta <file.json>] [--only id,id] [--app <GenesisTools.app>]
 *       [--binary <copy of its program>] [--commit <sha of the app>] [--timeout <s>] [--questions <folder>] [--list]
 *
 * `--meta` holds the fields of the journey that this repository does not know (who made it, what is missing).
 * `--questions` is the folder of `board-screens.questions.ts`, with the windows that ask for an AI account.
 * The app draws each step off screen, so nothing comes to the front.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { writeBoardData, writeHome } from "./board-screens.data";
import { FEATURES, pullRequest } from "./board-screens.features";
import { BOARD_STEPS, type BoardStep } from "./board-screens.steps";
import { capture, publish } from "./clips-screens.pictures";
import { writeMovie } from "./screens-movie";
import { appEnv, applyEdit, appPaths, type Entry, faceShots, type Made, runJourney } from "./screens-runner";

const REPO = resolve(import.meta.dir, "..", "..");

const { values: options } = parseArgs({
    options: {
        out: { type: "string" },
        meta: { type: "string" },
        questions: { type: "string" },
        app: { type: "string" },
        binary: { type: "string" },
        only: { type: "string" },
        commit: { type: "string" },
        timeout: { type: "string" },
        list: { type: "boolean" },
    },
});

interface Data {
    files: Map<string, string>;
    movie: string;
    poster: string;
}

function fileOf(data: Data, name: string): string {
    const file = data.files.get(name);

    if (!file) {
        throw new Error(`no invented data with the name ${name}`);
    }

    return file;
}

/** A copy of the invented recording for one step, with the step's changes applied. */
async function recordingFor(step: BoardStep, data: Data, work: string, env: Record<string, string>): Promise<string> {
    const folder = join(work, step.id);
    mkdirSync(folder, { recursive: true });
    const movie = join(folder, basename(data.movie));
    copyFileSync(data.movie, movie);
    const transcript = data.movie.replace(/\.mp4$/, ".transcript.json");
    copyFileSync(transcript, join(folder, basename(transcript)));

    if (step.ops) {
        const refused = await applyEdit(movie, step.ops, env);

        if (refused) {
            throw new Error(`the edit was refused: ${refused.slice(-200)}`);
        }
    }

    return movie;
}

/** "text:t1" for the first text. The things of an edit get their ids when they are made, so a step names them by their place. */
function itemOf(movie: string, kind: string, index: number): string {
    const edit: { clips: { id: string }[]; texts?: { id: string }[] } = SafeJSON.parse(
        readFileSync(movie.replace(/\.mp4$/, ".edit.json"), "utf8"),
        { strict: true }
    );
    // A join has the id of the piece after it.
    const id = kind === "join" ? edit.clips[index + 1]?.id : edit.texts?.[index]?.id;

    if (!id) {
        throw new Error(`the edit has no ${kind} with the number ${index}`);
    }

    return `${kind}:${id}`;
}

/** A window that a test of the app drew already. */
async function questionShot(name: string, target: string): Promise<Made> {
    const drawn = options.questions ? join(resolve(options.questions), `ask-${name}.png`) : null;

    if (!drawn || !existsSync(drawn)) {
        return { files: [], faults: ["the picture is not drawn yet, see --questions"] };
    }

    await publish(drawn, target);
    return { files: [target], faults: [] };
}

async function make(step: BoardStep, data: Data, target: string, work: string, folder: string): Promise<Made> {
    const question = step.args[0]?.match(/^\{question:(.+)\}$/);

    if (question) {
        return questionShot(question[1], target);
    }

    const { binary, appHome } = appPaths(options.app, options.binary);
    let home = join(work, "home");
    let recording: string | null = null;
    const args: string[] = [];
    const homeArg = step.args.find((arg) => arg.startsWith("{home:"));

    if (homeArg) {
        const gpu = homeArg.slice("{home:".length, -1);

        if (gpu !== "none" && gpu !== "asleep" && gpu !== "limit") {
            throw new Error(`no home with the name ${gpu}`);
        }

        home = writeHome(join(work, `home-${gpu}`), gpu);
    }

    // HOME too, so that no reader falls back to what stands in the real home.
    const env = { ...appEnv(appHome, home), HOME: home };

    for (const arg of step.args) {
        const named = arg.match(/^\{(fixture|pages):(.+)\}$/);
        const item = arg.match(/^\{item:(text|join):(\d+)\}$/);

        if (arg === homeArg) {
        } else if (named) {
            args.push(fileOf(data, named[2]));
        } else if (item) {
            if (!recording) {
                throw new Error(`${arg} stands before {recording}`);
            }

            args.push(itemOf(recording, item[1], Number(item[2])));
        } else if (arg === "{window}") {
            args.push(fileOf(data, "window"));
        } else if (arg === "{movie}") {
            args.push(data.movie);
        } else if (arg === "{poster}") {
            args.push(data.poster);
        } else if (arg === "{recording}") {
            recording = await recordingFor(step, data, work, env);
            args.push(recording);
        } else {
            args.push(arg);
        }
    }

    const [face, ...rest] = args;
    const made = await faceShots({
        binary,
        face,
        args: rest,
        env,
        work,
        target,
        seconds: options.timeout,
        twice: step.twice,
        marks: step.marks,
        names: true,
    });
    const tree = join(work, `${step.id}.tree.json`);

    if (existsSync(tree)) {
        copyFileSync(tree, join(folder, "trees", `${step.id}.tree.json`));
    }

    return made;
}

/** The journey of the board, from how the steps went. */
async function writeBoard(folder: string): Promise<void> {
    const file = join(folder, "steps.json");
    const data: { commit: string; steps: Entry[] } = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });
    const meta: { missing?: { what: string; why: string }[] } & Record<string, unknown> = options.meta
        ? SafeJSON.parse(readFileSync(resolve(options.meta), "utf8"), { strict: true })
        : {};
    const entries = new Map(data.steps.map((entry) => [entry.id, entry]));
    const missing = [...(meta.missing ?? [])];
    const features = FEATURES.flatMap((feature) => {
        const shots = BOARD_STEPS.filter((step) => step.chapter === feature.id).flatMap((step) => {
            const entry = entries.get(step.id);

            if (!entry?.ok || !entry.file) {
                missing.push({ what: step.title, why: entry?.reason ?? "the step did not run" });
                return [];
            }

            return [
                {
                    file: `shots/${entry.file}`,
                    label: step.id.toUpperCase(),
                    title: step.title,
                    note: step.note,
                    scale: 2,
                    src: [step.src],
                    state: step.state,
                    marks: entry.marks,
                },
            ];
        });

        const { prs, ...rest } = feature;
        return shots.length > 0 ? [{ ...rest, prs: prs.map(pullRequest), commits: [], shots }] : [];
    });

    await Bun.write(
        join(folder, "journey.json"),
        `${SafeJSON.stringify({ ...meta, commit: data.commit, features, missing }, null, 2)}\n`
    );
}

async function main(): Promise<number> {
    const code = await runJourney<BoardStep>({
        usage: "usage: bun scripts/native/board-screens.ts --out <folder> [options], see the top of the file",
        steps: BOARD_STEPS,
        chapters: FEATURES,
        options,
        journey: "steps.json",
        fileName: (step) => join("shots", `${step.id}.png`),
        prepare: async (folder) => {
            mkdirSync(join(folder, "shots"), { recursive: true });
            mkdirSync(join(folder, "trees"), { recursive: true });
            const inputs = mkdtempSync(join(tmpdir(), "board-screens-"));
            const movie = await writeMovie(join(inputs, "movie"));
            const poster = join(inputs, "poster.png");
            await capture(["ffmpeg", "-v", "error", "-y", "-ss", "14.3", "-i", movie, "-frames:v", "1", poster]);
            // The same still as a clip for phones: the camera over the game.
            const upright = join(inputs, "upright.png");
            const halves =
                "split[a][b];[a]crop=350:258:896:436,scale=360:266[face];[b]crop=690:718:120:0,scale=360:374[game];[face][game]vstack";
            await capture(["ffmpeg", "-v", "error", "-y", "-i", poster, "-filter_complex", halves, upright]);
            const data: Data = { files: writeBoardData(inputs, movie, upright), movie, poster };
            out.println(`invented data of ${REPO} in ${inputs}`);

            return {
                binary: appPaths(options.app, options.binary).binary,
                make: (step, at) => make(step, data, at.target, at.work, at.folder),
            };
        },
    });

    if (!options.list && options.out && code !== 2) {
        await writeBoard(resolve(options.out));
    }

    return code;
}

process.exitCode = await main();
