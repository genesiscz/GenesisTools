/**
 * The runner of a journey of screenshots: a table of steps, one picture or more for each, and `journey.json` beside
 * them. A step that gives no picture, a nearly black or one-colour picture or a control without a name fails the run,
 * and the other steps are still made. It also starts the app for a picture that the window draws of itself.
 *
 * A window that needs only its table of steps calls `tableCommand`:
 *
 *   process.exitCode = await tableCommand({ face: "--voices", chapters, steps });
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { failedNow, Skip } from "./clips-screens.data";
import { blank, capture, publish, sizeOf } from "./clips-screens.pictures";
import { type Mark, type MarkSpec, marksFrom, type NamedTree } from "./screens-marks";

const REPO = resolve(import.meta.dir, "..", "..");

export interface ScreenStep {
    id: string;
    chapter: string;
    title: string;
    sentence: string;
}

export interface Made {
    files: string[];
    faults: string[];
    marks?: Mark[];
    /** The light picture of a step that asks for both looks. */
    light?: string;
}

export interface Entry {
    step: number;
    id: string;
    chapter: string;
    title: string;
    sentence: string;
    file: string | null;
    after?: string;
    light?: string;
    size: { width: number; height: number } | null;
    marks?: Mark[];
    commit: string;
    seconds: number;
    ok: boolean;
    skipped?: boolean;
    reason: string | null;
}

export interface RunnerOptions {
    out?: string;
    only?: string;
    commit?: string;
    list?: boolean;
}

export function appPaths(app?: string, binary?: string): { binary: string; appHome: string | null } {
    const given = resolve(app ?? join(homedir(), "Applications", "GenesisTools.app"));
    const bundle = given.endsWith(".app") ? given : join(given, "Applications", "GenesisTools.app");
    // A copy of the app's program under another name draws by the window server while the real app runs.
    const program = binary ? resolve(binary) : join(bundle, "Contents", "MacOS", "GenesisTools");
    const parent = dirname(bundle);
    return { binary: program, appHome: basename(parent) === "Applications" ? dirname(parent) : null };
}

/** The environment of the app for one picture. */
export function appEnv(appHome: string | null, home: string): Record<string, string> {
    return {
        GENESIS_TOOLS_HOME: home,
        GENESIS_TOOLS_BIN: join(REPO, "tools"),
        ...(appHome ? { GENESIS_TOOLS_APP_HOME: appHome } : {}),
    };
}

export interface Snapshot {
    binary: string;
    /** The face and its arguments. `--snapshot <raw>` is added behind the first one. */
    args: string[];
    raw: string;
    env: Record<string, string>;
    wrap?: string[];
    seconds?: string;
    /** Start the app two times and keep the second picture. */
    twice?: boolean;
}

/** The controls without a name, from the lines of the voice check ("<face> voice: ..., 2 without"). */
function namelessOf(text: string): string[] {
    const lines = text.split("\n").map((line) => line.trim());
    const named = lines.filter((line) => line.startsWith("nameless:"));
    const count = lines.map((line) => line.match(/ voice: .*, (\d+) without$/)?.[1]).find(Boolean);

    if (named.length === 0 && Number(count ?? 0) > 0) {
        return [`${count} controls without a name`];
    }

    return named;
}

/** Runs the app once for one picture. Returns what is wrong; an empty list means that `raw` is there. */
export async function snapshot(shot: Snapshot): Promise<{ made: boolean; faults: string[] }> {
    const seconds = shot.seconds ?? "170";
    const [face, ...rest] = shot.args;
    const command = [
        ...(shot.wrap ?? []),
        // The alarm sits behind the wrapper, so that waiting for a turn does not count.
        "/usr/bin/perl",
        "-e",
        "alarm shift; exec @ARGV",
        seconds,
        shot.binary,
        face,
        "--snapshot",
        shot.raw,
        "--no-activate",
        ...rest,
    ];

    if (shot.twice) {
        await capture(command, shot.env);
        rmSync(shot.raw, { force: true });
    }

    const { code, text } = await capture(command, shot.env);
    const faults = namelessOf(text);

    if (code !== 0 || !existsSync(shot.raw)) {
        const last = text.trim().split("\n").at(-1) ?? "";
        const reason = code === 142 ? `no picture within ${seconds} s` : `no picture (exit ${code}): ${last}`;
        return { made: false, faults: [reason.slice(0, 300), ...faults] };
    }

    return { made: true, faults };
}

export interface Size {
    width: number;
    height: number;
}

export interface FaceShot {
    binary: string;
    /** The flag of the face: "--clips", "--voices", "--recorder". */
    face: string;
    args: string[];
    size?: Size;
    env: Record<string, string>;
    work: string;
    target: string;
    wrap?: string[];
    seconds?: string;
    twice?: boolean;
    /** True: a light picture. "both": the dark one and, beside it as `-light.png`, the light one. */
    light?: boolean | "both";
    marks?: readonly MarkSpec[];
    /** Write the names of the controls, also when nothing is marked. */
    names?: boolean;
    /** The widest published picture; absent: as wide as the app drew it. */
    maxWidth?: number;
}

/** The pictures of one step of one face: taken, checked and marked. */
export async function faceShots(shot: FaceShot): Promise<Made> {
    const looks = shot.light === "both" ? ["dark", "light"] : [shot.light ? "light" : "dark"];
    const size = shot.size ? ["--width", String(shot.size.width), "--height", String(shot.size.height)] : [];
    const names = shot.names || shot.marks ? ["--snapshot-names"] : [];
    const made: Made = { files: [], faults: [] };

    for (const [index, look] of looks.entries()) {
        const second = index > 0;
        const target = second ? shot.target.replace(/\.png$/, "-light.png") : shot.target;
        const raw = join(shot.work, basename(target));
        const args = look === "light" ? [...shot.args.filter((arg) => arg !== "--dark"), "--light"] : shot.args;
        const result = await snapshot({
            binary: shot.binary,
            raw,
            env: shot.env,
            wrap: shot.wrap,
            seconds: shot.seconds,
            twice: shot.twice,
            args: [shot.face, ...size, ...args, ...names],
        });
        made.faults.push(...result.faults);

        if (!result.made) {
            continue;
        }

        await publish(raw, target, shot.maxWidth ?? Number.MAX_SAFE_INTEGER);
        const empty = await blank(target);

        if (empty) {
            made.faults.push(empty);
        }

        if (second) {
            made.light = basename(target);
            continue;
        }

        made.files.push(target);

        if (shot.marks) {
            try {
                made.marks = marksFrom(namedTree(raw), shot.marks, await sizeOf(target));
            } catch (error) {
                made.faults.push(error instanceof Error ? error.message : String(error));
            }
        }
    }

    return made;
}

/** Applies changes of an edit to a recording. "{zoom}" is the id of the zoom that the ops before it drew. Returns what was refused. */
export async function applyEdit(
    movie: string,
    ops: Record<string, unknown>[],
    env: Record<string, string>
): Promise<string> {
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

/** The tree that `--snapshot-names` wrote beside `raw`. */
export function namedTree(raw: string): NamedTree {
    const file = raw.replace(/\.png$/, ".tree.json");

    if (!existsSync(file)) {
        throw new Error("the app wrote no names of the controls (an app without --snapshot-names, or no grant)");
    }

    const tree: NamedTree = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });
    return tree;
}

async function commitOfCheckout(): Promise<string> {
    const { text } = await capture(["git", "-C", REPO, "rev-parse", "--short=10", "HEAD"]);
    return text.trim();
}

/**
 * An `--only` run keeps the entries of the run before for the steps that it did not make. A list that changed moved
 * the numbers, so an entry gets the number of today, and it goes only when its picture would have another name now.
 */
export function earlier<S extends ScreenStep>(
    entries: readonly Entry[],
    steps: readonly S[],
    fileName: (step: S, number: number) => string
): Entry[] {
    return entries.flatMap((entry) => {
        const index = steps.findIndex((step) => step.id === entry.id);
        const step = steps[index];
        const stale = entry.file && step && basename(fileName(step, index + 1)) !== entry.file;
        return step && !stale ? [{ ...entry, step: index + 1, chapter: step.chapter, title: step.title }] : [];
    });
}

function entriesOf(file: string): Entry[] {
    if (!existsSync(file)) {
        return [];
    }

    const data: { steps?: Entry[] } = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });
    return data.steps ?? [];
}

export interface Journey<S extends ScreenStep> {
    usage: string;
    steps: readonly S[];
    chapters: readonly { id: string; title: string }[];
    options: RunnerOptions;
    /** The journey file in the folder of `--out`. */
    journey?: string;
    /** The name of the picture of a step. */
    fileName: (step: S, number: number) => string;
    /** Runs once, after the options are known to be good. */
    prepare: (folder: string) => Promise<{
        binary: string;
        make: (step: S, at: { target: string; work: string; folder: string }) => Promise<Made>;
    }>;
}

export async function runJourney<S extends ScreenStep>(run: Journey<S>): Promise<number> {
    const { steps, options } = run;

    if (options.list) {
        for (const [index, step] of steps.entries()) {
            out.println(`${String(index + 1).padStart(2, "0")} ${step.id} (${step.chapter}) ${step.title}`);
        }

        return 0;
    }

    if (!options.out) {
        out.printlnErr(run.usage);
        return 2;
    }

    const only = options.only?.split(",").map((id) => id.trim());
    const unknown = only?.filter((id) => !steps.some((step) => step.id === id)) ?? [];

    if (unknown.length > 0) {
        out.printlnErr(`no step has the id ${unknown.join(", ")} (--list shows them)`);
        return 2;
    }

    const folder = resolve(options.out);
    mkdirSync(folder, { recursive: true });
    const work = mkdtempSync(join(tmpdir(), "screens-"));
    const journey = join(folder, run.journey ?? "journey.json");
    const commit = options.commit ?? (await commitOfCheckout());
    const before = only ? earlier(entriesOf(journey), steps, run.fileName) : [];
    const entries = new Map(before.map((entry) => [entry.id, entry]));
    const { binary, make } = await run.prepare(folder);

    if (!existsSync(binary)) {
        out.printlnErr(`no app at ${binary} (--app)`);
        return 2;
    }

    const ran = new Set<string>();

    for (const [index, step] of steps.entries()) {
        if (only && !only.includes(step.id)) {
            continue;
        }

        const number = index + 1;
        const target = join(folder, run.fileName(step, number));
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
            const made = await make(step, { target, work, folder });
            const [first, second] = made.files;
            entry.file = first ? basename(first) : null;
            entry.after = second ? basename(second) : undefined;
            entry.light = made.light;
            entry.size = first ? await sizeOf(first) : null;
            entry.marks = made.marks;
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
            chapters: run.chapters,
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

export interface FaceStep extends ScreenStep {
    /** Arguments of this picture, after those of the table. */
    args?: string[];
    size?: Size;
    twice?: boolean;
    light?: boolean | "both";
    marks?: MarkSpec[];
}

export interface FaceTable {
    /** The flag of the face. */
    face: string;
    /** Arguments of every step. */
    args?: string[];
    size?: Size;
    chapters: readonly { id: string; title: string }[];
    steps: readonly FaceStep[];
}

/** The command of a window that has only its table of steps. Returns the exit code. */
export async function tableCommand(table: FaceTable, argv: string[] = Bun.argv.slice(2)): Promise<number> {
    const { values: options } = parseArgs({
        args: argv,
        options: {
            out: { type: "string" },
            app: { type: "string" },
            binary: { type: "string" },
            only: { type: "string" },
            commit: { type: "string" },
            timeout: { type: "string" },
            list: { type: "boolean" },
        },
    });

    return runJourney<FaceStep>({
        usage: "usage: --out <folder> [--only id,id] [--app <GenesisTools.app>] [--binary <program>] [--list]",
        steps: table.steps,
        chapters: table.chapters,
        options,
        fileName: (step) => `${step.id}.png`,
        prepare: async () => {
            const { binary, appHome } = appPaths(options.app, options.binary);

            return {
                binary,
                make: (step, { target, work }) =>
                    faceShots({
                        binary,
                        face: table.face,
                        args: [...(table.args ?? []), ...(step.args ?? [])],
                        size: step.size ?? table.size,
                        env: appEnv(appHome, join(work, "home")),
                        work,
                        target,
                        seconds: options.timeout,
                        twice: step.twice,
                        light: step.light,
                        marks: step.marks,
                    }),
            };
        },
    });
}
