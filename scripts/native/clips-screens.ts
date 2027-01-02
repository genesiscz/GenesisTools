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
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { failedNow, launch, picksOf, Skip } from "./clips-screens.data";
import { writePages } from "./clips-screens.pages";
import { blank, capture, publish, sizeOf } from "./clips-screens.pictures";
import {
    type AppStep,
    CHAPTERS,
    type CropStep,
    type FrameStep,
    type PairStep,
    type RecorderStep,
    STEPS,
} from "./clips-screens.steps";

const REPO = resolve(import.meta.dir, "..", "..");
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

interface Entry {
    step: number;
    id: string;
    chapter: string;
    title: string;
    sentence: string;
    file: string | null;
    after?: string;
    size: { width: number; height: number } | null;
    commit: string;
    seconds: number;
    ok: boolean;
    skipped?: boolean;
    reason: string | null;
}

function appPaths(): { binary: string; appHome: string | null } {
    const given = resolve(options.app ?? join(homedir(), "Applications", "GenesisTools.app"));
    const bundle = given.endsWith(".app") ? given : join(given, "Applications", "GenesisTools.app");
    // A copy of the app's program under another name draws by the window server while the real app runs.
    const binary = options.binary ? resolve(options.binary) : join(bundle, "Contents", "MacOS", "GenesisTools");
    const parent = dirname(bundle);
    return { binary, appHome: basename(parent) === "Applications" ? dirname(parent) : null };
}

interface Made {
    files: string[];
    faults: string[];
}

async function shoot(step: AppStep, args: string[], target: string, work: string): Promise<Made> {
    const { binary, appHome } = appPaths();
    const raw = join(work, `${step.id}.png`);
    const size = step.small || options.small ? SMALL : step.wide ? WIDE : NORMAL;
    const light = step.light || options.light ? ["--light"] : [];
    const seconds = options.timeout ?? "170";
    const command = [
        ...(options.wrap ?? []),
        // The alarm sits behind the wrapper, so that waiting for a turn does not count.
        "/usr/bin/perl",
        "-e",
        "alarm shift; exec @ARGV",
        seconds,
        binary,
        "--clips",
        "--snapshot",
        raw,
        "--voice",
        "--width",
        String(size.width),
        "--height",
        String(size.height),
        ...light,
        ...args,
    ];
    const childEnv: Record<string, string> = {
        GENESIS_TOOLS_HOME: options.home ? resolve(options.home) : join(work, "home"),
        GENESIS_TOOLS_BIN: join(REPO, "tools"),
    };

    if (appHome) {
        childEnv.GENESIS_TOOLS_APP_HOME = appHome;
    }

    if (step.twice) {
        await capture(command, childEnv);
        rmSync(raw, { force: true });
    }

    const { code, text } = await capture(command, childEnv);
    const nameless = text.split("\n").filter((line) => line.trim().startsWith("nameless:"));
    const faults = nameless.map((line) => line.trim());

    if (code !== 0 || !existsSync(raw)) {
        const last = text.trim().split("\n").at(-1) ?? "";
        const reason = code === 142 ? `no picture within ${seconds} s` : `no picture (exit ${code}): ${last}`;
        return { files: [], faults: [reason.slice(0, 300), ...faults] };
    }

    await publish(raw, target);

    if (step.noStage) {
        await cut(target, "crop=iw*0.665:ih:0:0");
    }

    const empty = await blank(target);
    return { files: [target], faults: empty ? [empty, ...faults] : faults };
}

/** Applies the ops of a step. "{zoom}" is the id of the zoom that the ops before it drew. Returns what was refused. */
async function change(movie: string, ops: Record<string, unknown>[], env: Record<string, string>): Promise<string> {
    const apply = (list: Record<string, unknown>[]) =>
        capture([join(REPO, "tools"), "recorder", "apply", movie, SafeJSON.stringify(list), "--json"], env);
    const needs = (op: Record<string, unknown>) => op.id === "{zoom}";
    const first = await apply(ops.filter((op) => !needs(op)));
    const later = ops.filter(needs);

    if (first.code !== 0 || later.length === 0) {
        return first.code === 0 ? "" : first.text.trim();
    }

    const zoom = first.text.match(/"zooms":\[\{"id":"([^"]+)"/)?.[1];

    if (!zoom) {
        return "no zoom was drawn";
    }

    const second = await apply(later.map((op) => ({ ...op, id: zoom })));
    return second.code === 0 ? "" : second.text.trim();
}

async function record(step: RecorderStep, target: string, work: string): Promise<Made> {
    if (!options.recording) {
        throw new Skip("needs --recording");
    }

    const { binary, appHome } = appPaths();
    const folder = join(work, step.id);
    mkdirSync(folder);
    const source = resolve(options.recording);
    const movie = join(folder, basename(source));
    const transcript = source.replace(/\.[a-z0-9]+$/i, ".transcript.json");
    copyFileSync(source, movie);

    if (existsSync(transcript)) {
        copyFileSync(transcript, join(folder, basename(transcript)));
    }

    const childEnv: Record<string, string> = {
        GENESIS_TOOLS_HOME: options.home ? resolve(options.home) : join(work, "home"),
        GENESIS_TOOLS_BIN: join(REPO, "tools"),
    };

    if (appHome) {
        childEnv.GENESIS_TOOLS_APP_HOME = appHome;
    }

    const raw = join(work, `${step.id}.png`);
    const wrap = options.wrap ?? [];

    if (step.recorder.ops) {
        const refused = await change(movie, step.recorder.ops, childEnv);

        if (refused) {
            return { files: [], faults: [`the edit was refused: ${refused.slice(-200)}`] };
        }
    }

    const { code, text } = await capture(
        [
            ...wrap,
            "/usr/bin/perl",
            "-e",
            "alarm shift; exec @ARGV",
            options.timeout ?? "170",
            binary,
            "--recorder",
            "--edit",
            movie,
            "--snapshot",
            raw,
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
        childEnv
    );

    if (code !== 0 || !existsSync(raw)) {
        const last = text.trim().split("\n").at(-1) ?? "";
        return { files: [], faults: [`no picture (exit ${code}): ${last}`.slice(0, 300)] };
    }

    await publish(raw, target);
    const empty = await blank(target);
    return { files: [target], faults: empty ? [empty] : [] };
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

async function commitOfApp(): Promise<string> {
    if (options.commit) {
        return options.commit;
    }

    const { text } = await capture(["git", "-C", REPO, "rev-parse", "--short=10", "HEAD"]);
    return text.trim();
}

/** An `--only` run keeps the entries of the run before for the steps that it did not make. */
function earlier(file: string): Entry[] {
    if (!options.only || !existsSync(file)) {
        return [];
    }

    const data: { steps?: Entry[] } = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });
    // A list that changed moved the numbers: an entry whose step stands elsewhere now would name a stale file.
    return (data.steps ?? []).filter((entry) => STEPS[entry.step - 1]?.id === entry.id);
}

async function main(): Promise<number> {
    if (options.list) {
        for (const [index, step] of STEPS.entries()) {
            out.println(`${String(index + 1).padStart(2, "0")} ${step.id} (${step.chapter}) ${step.title}`);
        }

        return 0;
    }

    if (!options.out) {
        out.printlnErr("usage: bun scripts/native/clips-screens.ts --out <folder> [options], see the top of the file");
        return 2;
    }

    const only = options.only?.split(",").map((id) => id.trim());
    const unknown = only?.filter((id) => !STEPS.some((step) => step.id === id)) ?? [];

    if (unknown.length > 0) {
        out.printlnErr(`no step has the id ${unknown.join(", ")} (--list shows them)`);
        return 2;
    }

    const folder = resolve(options.out);
    mkdirSync(folder, { recursive: true });
    const work = mkdtempSync(join(tmpdir(), "clips-screens-"));
    const pages = join(work, "pages");
    writePages(pages);
    // After the folders of the caller, so that theirs win.
    options.drawing = [...(options.drawing ?? []), pages];
    const journey = join(folder, "journey.json");
    const picks = picksOf(options);
    const commit = await commitOfApp();
    const entries = new Map(earlier(journey).map((entry) => [entry.id, entry]));
    const { binary } = appPaths();

    if (!existsSync(binary)) {
        out.printlnErr(`no app at ${binary} (--app)`);
        return 2;
    }

    const ran = new Set<string>();

    for (const [index, step] of STEPS.entries()) {
        if (only && !only.includes(step.id)) {
            continue;
        }

        const number = index + 1;
        const target = join(folder, `${String(number).padStart(2, "0")}-${step.id}.png`);
        const started = Date.now();
        const entry: Entry = {
            step: number,
            id: step.id,
            chapter: step.chapter,
            title: step.title,
            sentence: step.sentence,
            file: null,
            size: null,
            commit,
            seconds: 0,
            ok: false,
            reason: null,
        };

        try {
            let made: Made;

            if ("pair" in step) {
                made = await pair(step, target, folder);
            } else if ("crop" in step) {
                made = await crop(step, target, folder);
            } else if ("frameAtSec" in step) {
                made = await frame(step, target);
            } else if ("recorder" in step) {
                made = await record(step, target, work);
            } else {
                made = await shoot(step, launch(options, step, picks), target, work);
            }

            const [first, second] = made.files;
            entry.file = first ? basename(first) : null;
            entry.after = second ? basename(second) : undefined;
            entry.size = first ? await sizeOf(first) : null;
            entry.ok = made.faults.length === 0;
            entry.reason = made.faults.join("; ") || null;
        } catch (error) {
            entry.skipped = error instanceof Skip;
            entry.reason = error instanceof Error ? error.message : String(error);
        }

        entry.seconds = Math.round((Date.now() - started) / 100) / 10;
        entries.set(step.id, entry);
        ran.add(step.id);
        const word = entry.ok ? "ok" : entry.skipped ? "skipped" : "FAILED";
        out.println(`${String(number).padStart(2, "0")} ${step.id}: ${word} ${entry.seconds}s ${entry.reason ?? ""}`);

        const data = {
            madeAt: new Date().toISOString(),
            commit,
            commitFrom: options.commit ? "given" : "checkout",
            app: binary,
            chapters: CHAPTERS,
            steps: [...entries.values()].sort((a, b) => a.step - b.step),
        };
        await Bun.write(journey, `${SafeJSON.stringify(data, null, 2)}\n`);
    }

    const made = [...entries.values()].filter((entry) => ran.has(entry.id));
    const failed = failedNow(made, ran);
    const skipped = made.filter((entry) => entry.skipped).length;
    out.println(`${made.filter((e) => e.ok).length} ok, ${failed.length} failed, ${skipped} skipped. ${journey}`);

    for (const entry of failed) {
        out.println(`  ${entry.id}: ${entry.reason}`);
    }

    return failed.length > 0 ? 1 : 0;
}

process.exitCode = await main();
