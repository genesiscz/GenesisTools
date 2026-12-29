/**
 * Puts the pictures of a `clips-screens.ts` run onto a board that already shows them.
 *
 *   bun scripts/native/clips-screens.board.ts --run <out folder of the run> --set <vitrinka set folder> \
 *       [--keep id,id] [--hide <json>] [--no-push]
 *
 * The set names each file by the step id (`<id>`, `<id>-v2`, `<id>-before`). The new picture takes the place of
 * the old file, so the cards on the board stay where they are and no card is added. `--keep` leaves the old
 * picture of a step, `--hide` blurs regions (`{"<id>": [[x, y, width, height]]}`, shares of the picture) first.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { capture } from "./clips-screens.pictures";

const { values: options } = parseArgs({
    options: {
        run: { type: "string" },
        set: { type: "string" },
        keep: { type: "string" },
        hide: { type: "string" },
        "no-push": { type: "boolean" },
        /** Put also the pictures whose only fault is a control without a name: the picture itself is good. */
        faulty: { type: "boolean" },
    },
});

type Region = [x: number, y: number, width: number, height: number];

interface Shot {
    label: string;
    file: string;
    surface?: string;
    route?: string;
    note?: string;
    title?: string;
    tool?: string;
    ts?: string;
}

interface Made {
    id: string;
    reason?: string | null;
    chapter: string;
    title: string;
    sentence: string;
    ok: boolean;
    file: string | null;
    after?: string;
}

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }) as T;
}

async function must(command: string[]): Promise<string> {
    const { code, text } = await capture(command);

    if (code !== 0) {
        throw new Error(`${command[0]} failed (${code}): ${text.trim().slice(-300)}`);
    }

    return text;
}

async function blurred(source: string, regions: Region[], target: string): Promise<string> {
    let graph = "";
    let last = "0:v";

    for (const [index, [x, y, width, height]] of regions.entries()) {
        graph += `[${last}]split[a${index}][b${index}];`;
        graph += `[b${index}]crop=iw*${width}:ih*${height}:iw*${x}:ih*${y},gblur=sigma=6[c${index}];`;
        graph += `[a${index}][c${index}]overlay=main_w*${x}:main_h*${y}[o${index}];`;
        last = `o${index}`;
    }

    await must([
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-i",
        source,
        "-filter_complex",
        graph.slice(0, -1),
        "-map",
        `[${last}]`,
        "-frames:v",
        "1",
        target,
    ]);
    return target;
}

async function main(): Promise<number> {
    if (!options.run || !options.set) {
        out.printlnErr("usage: bun scripts/native/clips-screens.board.ts --run <folder> --set <folder>");
        return 2;
    }

    const run = resolve(options.run);
    const set = resolve(options.set);
    const journey = readJson<{ steps: Made[] }>(join(run, "journey.json"));
    const manifest = readJson<{ version: number; shots: Shot[] }>(join(set, "manifest.json"));
    const hide = options.hide ? readJson<Record<string, Region[]>>(resolve(options.hide)) : {};
    const keep = new Set(options.keep?.split(",").map((id) => id.trim()) ?? []);
    const work = mkdtempSync(join(tmpdir(), "clips-board-"));
    const usable = (step?: Made) =>
        Boolean(step?.ok || (options.faulty && step?.reason?.split("; ").every((one) => one.startsWith("nameless:"))));
    let renewed = 0;
    const stays: string[] = [];

    for (const shot of manifest.shots) {
        const [, id, variant] = shot.label.match(/^(.*?)(?:-(v2|before|after))?$/) ?? [];
        const step = journey.steps.find((entry) => entry.id === id);
        const name = variant === "after" ? step?.after : step?.file;

        if (!step || !usable(step) || !name || keep.has(step.id) || !existsSync(join(run, name))) {
            stays.push(shot.label);
            continue;
        }

        const regions = hide[step.id];
        const source = regions ? await blurred(join(run, name), regions, join(work, name)) : join(run, name);
        await must(["cwebp", "-quiet", "-q", "90", source, "-o", join(set, shot.file)]);
        renewed++;
    }

    // A step that the set does not hold yet gets the next number and a new file.
    let number = Math.max(0, ...manifest.shots.map((shot) => Number(shot.file.match(/(\d+)-macos-/)?.[1] ?? 0)));
    const labels = new Set(manifest.shots.map((shot) => shot.label.replace(/-(v2|before|after)$/, "")));
    const day = manifest.shots[0]?.file.split("/")[0] ?? "shots";

    for (const step of journey.steps) {
        if (
            !usable(step) ||
            !step.file ||
            labels.has(step.id) ||
            keep.has(step.id) ||
            !existsSync(join(run, step.file))
        ) {
            continue;
        }

        const regions = hide[step.id];
        const source = regions
            ? await blurred(join(run, step.file), regions, join(work, step.file))
            : join(run, step.file);
        const file = `${day}/${++number}-macos-${step.id}.webp`;
        await must(["cwebp", "-quiet", "-q", "90", source, "-o", join(set, file)]);
        manifest.shots.push({
            file,
            surface: "macos",
            route: `clips/${step.chapter}`,
            note: step.sentence,
            label: step.id,
            title: step.title,
            tool: "adopted",
            ts: new Date().toISOString(),
        });
        renewed++;
    }

    writeFileSync(join(set, "manifest.json"), `${SafeJSON.stringify(manifest, null, 2)}\n`);
    out.println(`${renewed} pictures renewed, ${stays.length} stay as they are: ${stays.join(" ")}`);

    if (!options["no-push"]) {
        out.println((await must(["vitrinka", "board", "push", "--root", set])).trim());
    }

    return 0;
}

process.exitCode = await main();
