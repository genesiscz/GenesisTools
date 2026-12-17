#!/usr/bin/env bun
/**
 * Meeting frames to WebP: the old halving search against the guided search (and cwebp's own -size search) on the
 * same frames, arms interleaved, same job count. Nothing is written: each WebP stays in memory.
 *
 *   bun scripts/benchmarks/meetings/webp-frames.ts --dir ~/.genesis-tools/meetings/<id> --limit 80 --rounds 2
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import {
    cwebpRunner,
    encodeWebp,
    WEBP_LOWEST_QUALITY,
    type WebpEncoded,
    type WebpRunner,
} from "@genesiscz/utils/image/webp";
import { SafeJSON } from "@genesiscz/utils/json";
import { Command } from "commander";
import pLimit from "p-limit";

interface Frame {
    path: string;
    display: number;
}

interface ArmRun {
    arm: string;
    jobs: number;
    ms: number;
    encodes: number;
    bytes: number;
    over: number;
    qualities: number[];
}

/** The search before the guided one, kept here as the baseline: the top quality, then the lowest, then halving. */
async function bisect(source: string, quality: number, maxBytes: number, run: WebpRunner): Promise<WebpEncoded> {
    const at = (q: number) => run({ source, quality: q });
    const top = await at(quality);
    if (top.length <= maxBytes) {
        return { data: top, quality, over: false, encodes: 1 };
    }

    let low = Math.min(WEBP_LOWEST_QUALITY, quality);
    let high = quality;
    let best = await at(low);
    let encodes = 2;
    if (best.length > maxBytes) {
        return { data: best, quality: low, over: true, encodes };
    }

    let chosen = low;
    while (high - low > 2) {
        const middle = (low + high) >> 1;
        const data = await at(middle);
        encodes++;
        if (data.length <= maxBytes) {
            best = data;
            chosen = middle;
            low = middle;
        } else {
            high = middle;
        }
    }

    return { data: best, quality: chosen, over: false, encodes };
}

/** cwebp's own target-size search in one run; refused when it lands over the ceiling. */
async function sizeSearch(source: string, quality: number, maxBytes: number): Promise<WebpEncoded | undefined> {
    const proc = Bun.spawn(
        [
            "cwebp",
            "-quiet",
            "-size",
            String(Math.floor(maxBytes * 0.97)),
            "-qrange",
            String(WEBP_LOWEST_QUALITY),
            String(quality),
            "-pass",
            "6",
            "-metadata",
            "icc",
            "-sharp_yuv",
            source,
            "-o",
            "-",
        ],
        { stdout: "pipe", stderr: "pipe", stdin: "ignore" }
    );
    const [data, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
    if (code !== 0 || data.byteLength > maxBytes) {
        return undefined;
    }

    return { data: new Uint8Array(data), quality: -1, over: false, encodes: 1 };
}

function framesOf(dir: string, limit: number): Frame[] {
    const index = join(dir, "frames.jsonl");
    const displays = new Map<string, number>();
    if (existsSync(index)) {
        for (const line of readFileSync(index, "utf8").split("\n")) {
            if (!line.trim()) {
                continue;
            }

            const row = SafeJSON.parse(line, { strict: true }) as { file?: string; displayId?: number };
            if (row.file && typeof row.displayId === "number") {
                displays.set(row.file.replace(/^frames\//, ""), row.displayId);
            }
        }
    }

    return readdirSync(join(dir, "frames"))
        .filter((name) => /\.(jpe?g|png)$/i.test(name))
        .sort()
        .slice(0, limit)
        .map((name) => ({
            path: join(dir, "frames", name),
            display: displays.get(name) ?? Number(/-d(\d+)\./.exec(name)?.[1] ?? 0),
        }));
}

async function runArm(input: {
    arm: string;
    frames: Frame[];
    jobs: number;
    quality: number;
    maxBytes: number;
}): Promise<ArmRun> {
    const { arm, frames, jobs, quality, maxBytes } = input;
    const run = cwebpRunner();
    const limit = pLimit(jobs);
    const last = new Map<number, number>();
    const result: ArmRun = { arm, jobs, ms: 0, encodes: 0, bytes: 0, over: 0, qualities: [] };
    const started = performance.now();
    const one = async (frame: Frame, index: number) => {
        let made: WebpEncoded;
        if (arm === "bisect") {
            made = await bisect(frame.path, quality, maxBytes, run);
        } else if (arm === "size") {
            made =
                (await sizeSearch(frame.path, quality, maxBytes)) ??
                (await encodeWebp({ source: frame.path, quality, maxBytes, run }));
        } else {
            const startQuality = last.get(frame.display);
            made = await encodeWebp({
                source: frame.path,
                quality,
                maxBytes,
                run,
                ...(startQuality !== undefined ? { startQuality } : {}),
            });
            last.set(frame.display, made.quality);
        }

        result.encodes += made.encodes;
        result.bytes += made.data.length;
        result.over += made.over ? 1 : 0;
        result.qualities[index] = made.quality;
    };
    await Promise.all(frames.map((frame, index) => limit(() => one(frame, index))));
    result.ms = Math.round(performance.now() - started);
    return result;
}

const program = new Command()
    .name("webp-frames")
    .requiredOption("--dir <dirs...>", "meeting folders (each with frames/)")
    .option("--limit <n>", "frames per folder", "80")
    .option("--arms <list>", "bisect,guided,size", "bisect,guided,size")
    .option("--jobs <list>", "job counts to run each arm with", "4")
    .option("--rounds <n>", "rounds; each round reverses the arm order of the one before", "2")
    .option("--quality <n>", "top quality", "80")
    .option("--max-kb <n>", "ceiling in KB (1,000 bytes)", "400")
    .option("--json", "print JSON")
    .action(
        async (opts: {
            dir: string[];
            limit: string;
            arms: string;
            jobs: string;
            rounds: string;
            quality: string;
            maxKb: string;
            json?: boolean;
        }) => {
            const frames = opts.dir.flatMap((dir) => framesOf(dir, Number(opts.limit)));
            const arms = opts.arms.split(",");
            const jobs = opts.jobs.split(",").map(Number);
            const runs: ArmRun[] = [];
            const notes = { frames: frames.length, loadBefore: loadavg()[0]!.toFixed(1), loadAfter: "" };
            for (let round = 0; round < Number(opts.rounds); round++) {
                const order = round % 2 === 0 ? arms : [...arms].reverse();
                for (const job of jobs) {
                    for (const arm of order) {
                        const r = await runArm({
                            arm,
                            frames,
                            jobs: job,
                            quality: Number(opts.quality),
                            maxBytes: Number(opts.maxKb) * 1000,
                        });
                        runs.push(r);
                        console.error(
                            `round ${round + 1} ${arm} x${job}: ${r.ms} ms, ${r.encodes} cwebp runs, ${(r.bytes / 1e6).toFixed(1)} MB, load ${loadavg()[0]!.toFixed(1)}`
                        );
                    }
                }
            }

            notes.loadAfter = loadavg()[0]!.toFixed(1);
            const base = runs.find((r) => r.arm === "bisect");
            const summary = runs.map((r) => {
                const diffs = base && r.arm !== "size" ? r.qualities.map((q, i) => q - base.qualities[i]!) : [];
                return {
                    arm: r.arm,
                    jobs: r.jobs,
                    ms: r.ms,
                    encodes: r.encodes,
                    perFrame: +(r.encodes / frames.length).toFixed(2),
                    mb: +(r.bytes / 1e6).toFixed(1),
                    over: r.over,
                    qualityVsBisect: diffs.length
                        ? {
                              lower: diffs.filter((d) => d < 0).length,
                              same: diffs.filter((d) => d === 0).length,
                              higher: diffs.filter((d) => d > 0).length,
                              minDiff: Math.min(...diffs),
                          }
                        : null,
                };
            });
            const out = { notes, summary };
            console.log(opts.json ? SafeJSON.stringify(out) : SafeJSON.stringify(out, null, 2));
        }
    );

await program.parseAsync();
