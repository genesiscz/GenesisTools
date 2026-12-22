#!/usr/bin/env bun
/**
 * Meeting frames to WebP: the old halving search against the guided search (and cwebp's own -size search) on the
 * same frames, arms interleaved, same job count. Every arm encodes with the frame pass's default settings; `hinted` is
 * an experiment that also starts each search at the quality of the display's frame before. Nothing is written: each
 * WebP stays in memory.
 *
 *   bun scripts/benchmarks/meetings/webp-frames.ts --dir ~/.genesis-tools/meetings/<id> --limit 80 --rounds 2
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { frameCwebpOptions } from "@app/meetings/lib/frame-compress";
import {
    CWEBP_TIMEOUT_MS,
    type CwebpOptions,
    cwebpArgs,
    cwebpRunner,
    encodeWebp,
    WEBP_LOWEST_QUALITY,
    type WebpEncoded,
    type WebpRunner,
} from "@genesiscz/utils/image/webp";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { Command } from "commander";
import pLimit from "p-limit";

const { log, out } = logger.scoped("bench-webp-frames");

interface SearchOptions {
    source: string;
    quality: number;
    maxBytes: number;
}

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
async function bisect({ source, quality, maxBytes, run }: SearchOptions & { run: WebpRunner }): Promise<WebpEncoded> {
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

/** cwebp's own target-size search in one run; refused when it fails, hangs or lands over the ceiling. */
async function sizeSearch({
    source,
    quality,
    maxBytes,
    production,
}: SearchOptions & { production: CwebpOptions }): Promise<WebpEncoded | undefined> {
    const argv = cwebpArgs({ ...production, source, quality });
    argv.splice(
        argv.indexOf("-metadata"),
        0,
        "-size",
        String(Math.floor(maxBytes * 0.97)),
        "-qrange",
        String(WEBP_LOWEST_QUALITY),
        String(quality),
        "-pass",
        "6"
    );
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: CWEBP_TIMEOUT_MS });
    const [data, stderr, code] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    if (code !== 0) {
        log.warn({ source, code, stderr: stderr.trim() }, "cwebp -size failed; the arm falls back to the search");
        return undefined;
    }

    if (data.byteLength > maxBytes) {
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
    const production = frameCwebpOptions(meetingsConfigSchema.parse({}).global.capture.frameCompression);
    const run = cwebpRunner(production);
    const limit = pLimit(jobs);
    const last = new Map<number, number>();
    const result: ArmRun = { arm, jobs, ms: 0, encodes: 0, bytes: 0, over: 0, qualities: [] };
    const started = performance.now();
    const one = async (frame: Frame, index: number) => {
        let made: WebpEncoded;
        const source = frame.path;
        if (arm === "bisect") {
            made = await bisect({ source, quality, maxBytes, run });
        } else if (arm === "size") {
            const sized = await sizeSearch({ source, quality, maxBytes, production });
            if (sized) {
                made = sized;
            } else {
                const fallback = await encodeWebp({ source, quality, maxBytes, run });
                // The refused -size run was a cwebp run too.
                made = { ...fallback, encodes: fallback.encodes + 1 };
            }
        } else {
            const startQuality = arm === "hinted" ? last.get(frame.display) : undefined;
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
    .option("--arms <list>", "bisect,guided,hinted,size", "bisect,guided,hinted,size")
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
                        log.info(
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
            const report = { notes, summary };
            out.result(opts.json ? SafeJSON.stringify(report) : SafeJSON.stringify(report, null, 2));
        }
    );

await program.parseAsync();
