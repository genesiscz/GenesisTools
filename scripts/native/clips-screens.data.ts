import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { AppStep, Run } from "./clips-screens.steps";

/** What the launch of the script was given to make pictures from. */
export interface Given {
    home?: string;
    drawing?: string[];
    movie?: string;
    pick?: string[];
}

export const FIXTURE = resolve(import.meta.dir, "..", "..", "src/clips/lib/service/__fixtures__/window.json");

/** A step that cannot be made from what was given; it is not a failure. */
export class Skip extends Error {}

function find(given: Given, name: string): string {
    const found = (given.drawing ?? []).map((folder) => join(resolve(folder), name)).find(existsSync);

    if (!found) {
        throw new Skip(`needs ${name} in a --drawing folder`);
    }

    return found;
}

function readJson(file: string): Record<string, unknown> {
    const data: unknown = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });

    if (typeof data !== "object" || data === null) {
        return {};
    }

    return Object.fromEntries(Object.entries(data));
}

function folders(path: string): string[] {
    if (!existsSync(path)) {
        return [];
    }

    return readdirSync(path)
        .filter((name) => statSync(join(path, name)).isDirectory())
        .sort();
}

/** The faults of this run alone: the results of steps that it did not take stay in the journey as they were. */
export function failedNow<T extends { id: string; ok: boolean; skipped?: boolean }>(
    entries: readonly T[],
    ran: ReadonlySet<string>
): T[] {
    return entries.filter((entry) => ran.has(entry.id) && !entry.ok && !entry.skipped);
}

/** What the home holds, chosen the same way at each run. `--pick` wins. */
export function picksOf(given: Given): Map<string, string> {
    const home = given.home;
    const picks = new Map<string, string>();
    const root = home ? join(resolve(home), ".genesis-tools", "clips") : null;

    if (root) {
        const finished = folders(join(root, "clips")).filter((id) => existsSync(join(root, "clips", id, "movie.mp4")));
        const transcribed = finished.filter((id) => existsSync(join(root, "clips", id, "movie.transcript.json")));
        const clips = transcribed.length > 0 ? transcribed : finished;

        if (clips[0]) {
            picks.set("clip", clips[0]);
            const file = join(root, "clips", clips[0], "movie.mp4.proposals.json");
            const proposals = existsSync(file) ? readJson(file).proposals : undefined;
            const first: unknown = Array.isArray(proposals) ? proposals[0] : undefined;

            if (typeof first === "object" && first !== null && "id" in first) {
                picks.set("proposal", String(first.id));
            }
        }

        const streamers = finished
            .map((id) => join(root, "clips", id, "clip.json"))
            .filter(existsSync)
            .map((file) => readJson(file).streamer)
            .filter((slug): slug is string => typeof slug === "string");
        const most = streamers.sort(
            (a, b) => streamers.filter((s) => s === b).length - streamers.filter((s) => s === a).length
        )[0];

        if (most) {
            picks.set("streamer", most);
        }

        const recording = folders(join(root, "vods")).find((id) =>
            existsSync(join(root, "vods", id, "candidates.json"))
        );

        if (recording) {
            picks.set("recording", recording);
        }
    }

    // A video that is still being made has a folder and no list yet.
    const video = root
        ? folders(join(root, "compilations")).find((id) =>
              existsSync(join(root, "compilations", id, "compilation.json"))
          )
        : undefined;

    if (root && video) {
        const entries = readJson(join(root, "compilations", video, "compilation.json")).entries;
        const third: unknown = Array.isArray(entries) ? (entries[2] ?? entries[0]) : undefined;
        picks.set("videoBoard", `open:${video}`);
        picks.set("videoCards", `open:${video}:card-intro`);

        if (typeof third === "object" && third !== null && "id" in third) {
            picks.set("videoClip", `open:${video}:${String(third.id)}`);
        }
    }

    for (const pair of given.pick ?? []) {
        const [name, ...rest] = pair.split("=");
        picks.set(name, rest.join("="));
    }

    // The streamer that a drawing was made for: its pages answer only for that name.
    const drawn = picks.get("drawn") ?? picks.get("streamer");

    if (drawn) {
        picks.set("drawn", drawn);
    }

    const recording = picks.get("recording");

    if (root && recording) {
        const file = join(root, "vods", recording, "candidates.json");
        const candidates = existsSync(file) ? readJson(file).candidates : undefined;
        const list: unknown[] = Array.isArray(candidates) ? candidates : [];
        const wanted = picks.get("moment");
        const moment = list.find(
            (c) => typeof c === "object" && c !== null && "id" in c && (!wanted || c.id === wanted)
        );

        if (
            typeof moment === "object" &&
            moment !== null &&
            "id" in moment &&
            "fromSec" in moment &&
            "toSec" in moment
        ) {
            picks.set("moment", String(moment.id));
            picks.set("range", `${picks.get("range") ?? `${moment.fromSec},${moment.toSec}`}`);
        }
    }

    return picks;
}

function fill(given: Given, args: string[], picks: Map<string, string>): string[] {
    return args.map((arg) => {
        if (arg === "{movie}") {
            if (!given.movie) {
                throw new Skip("needs --movie");
            }

            return resolve(given.movie);
        }

        const file = arg.match(/^\{file:(.+)\}$/);

        if (file) {
            return find(given, file[1]);
        }

        const name = arg.match(/^\{(\w+)\}$/);

        if (!name) {
            return arg;
        }

        const value = picks.get(name[1]);

        if (!value) {
            throw new Skip(`the data has no ${name[1]}`);
        }

        return value;
    });
}

/** The first way of the step whose data is there, with the arguments for the app. */
export function launch(given: Given, step: AppStep, picks: Map<string, string>): string[] {
    const reasons: string[] = [];

    for (const run of step.runs) {
        try {
            return argumentsOf(given, run, picks);
        } catch (error) {
            if (!(error instanceof Skip)) {
                throw error;
            }

            reasons.push(error.message);
        }
    }

    throw new Skip([...new Set(reasons)].join("; "));
}

function argumentsOf(given: Given, run: Run, picks: Map<string, string>): string[] {
    if (run.from === "home") {
        if (!given.home) {
            throw new Skip("needs real clips (--home)");
        }

        return fill(given, run.args, picks);
    }

    if (run.from === "drawing") {
        const pages = run.pages ? ["--pages", find(given, run.pages)] : [];
        return ["--fixture", FIXTURE, ...pages, ...fill(given, run.args, picks)];
    }

    if (run.from === "fixture") {
        return ["--fixture", FIXTURE, ...fill(given, run.args, picks)];
    }

    return ["--empty", ...fill(given, run.args, picks)];
}
