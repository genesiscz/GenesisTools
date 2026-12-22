/**
 * The diarization benchmark. Every number it writes names its scoring setup (collar, overlap rule, corpus, split,
 * commit).
 *
 *   bun scripts/benchmarks/meetings/diar/run.ts prepare --corpus ami-sdm|own --split test|dev [--limit n]
 *   bun scripts/benchmarks/meetings/diar/run.ts diarize --corpus ami-sdm|own --split test|dev --diarizer <id>
 *       [--limit n] [--jobs 2] [--resume] [--max-voices n --label <hypothesis name>]
 *   bun scripts/benchmarks/meetings/diar/run.ts score --corpus ami-sdm --split test --hypothesis <diarizer or tool>
 *       --out <report.json> [--collar 0] [--skip-overlap]
 *   bun scripts/benchmarks/meetings/diar/run.ts lines --hypothesis <diarizer or tool> --out <report.json>
 *       [--line-time segments|span]
 *
 * `--resume` keeps an item that ran at this commit, with this diarizer and under the same roster bound.
 *
 * `diarize` runs one child process per item (`diarize-one`), `--jobs` at a time, so each item's wall time and peak
 * memory are its own. A refusal or a failure is written as an item with `failed`, and `score` counts it as all
 * missed. `--bench <dir>` moves BENCH (needed when GENESIS_TOOLS_HOME is a scratch copy, as `prepare --corpus own`
 * requires). Without `--max-voices` an item gets the bound production would pass: an own meeting its room seats plus
 * one (written by `prepare`), AMI none. `--max-voices` gives every item that roster bound instead (only the `global`
 * diarizer reads it); `--label` names the hypothesis folder, so a bounded run does not replace the plain one.
 *
 * `lines` scores a line on the recorder's microphone segments inside it, and on its whole span when it has none; each
 * row says how many lines had them. `--line-time span` gives the numbers of reports written before 2026-12-22. A
 * `lines.json` without `said` was prepared before that: run `prepare --corpus own` again.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { EMBEDDING_MODEL, SEGMENTATION_MODEL } from "@genesiscz/utils/ai/local/runtimes/sherpa/models";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { detectTurns, diarizers } from "../../../../src/meetings/lib/engine/diarization/registry";
import { decodeTrack } from "../../../../src/meetings/lib/engine/input/RecordingInputs";
import { benchRoot, corpusOf, derCorpusOf, hypothesisDir, setBenchRoot } from "./corpus";
import { scoreDer } from "./der";
import { TRUTH_PARTS } from "./ledger";
import { LINE_TIMES, type LineTime, scoreLines } from "./lines";
import { runNumbers, sameSetup } from "./options";
import { ownCorpus, ownLinesByTruth, wavSeconds } from "./own";
import { formatRttm, parseRttm } from "./rttm";
import type {
    BenchReport,
    BenchRow,
    CorpusItem,
    CorpusSplit,
    DerOptions,
    Hypothesis,
    LineScore,
    SpeakerTurn,
} from "./types";

const MIN_FREE_BYTES = 6 * 2 ** 30;
/** The ceiling the native routes accept (`SherpaDiarizer`). */
const TIMEOUT_MS = 300_000;
const RATE = 16000;

const [command, ...rest] = process.argv.slice(2);
const { values: args } = parseArgs({
    args: rest,
    options: {
        corpus: { type: "string" },
        split: { type: "string", default: "test" },
        limit: { type: "string" },
        bench: { type: "string" },
        diarizer: { type: "string" },
        item: { type: "string" },
        jobs: { type: "string", default: "2" },
        resume: { type: "boolean", default: false },
        hypothesis: { type: "string" },
        out: { type: "string" },
        collar: { type: "string", default: "0" },
        "skip-overlap": { type: "boolean", default: false },
        "max-voices": { type: "string" },
        label: { type: "string" },
        "line-time": { type: "string", default: "segments" },
    },
});

const numbers = runNumbers(args);

if (args.bench) {
    setBenchRoot(args.bench);
}

/** The item record next to its RTTM: the hypothesis without its turns, plus what the scorer needs. */
interface ItemRun extends Omit<Hypothesis, "turns"> {
    readonly audioSec: number;
    readonly decodeMs: number;
    readonly detectMs: number;
    readonly commit: string;
    /** The roster bound this item ran under, when it had one. */
    readonly maxVoices?: number;
}

interface RunFile {
    readonly corpus: string;
    readonly split: CorpusSplit;
    readonly diarizer: string;
    readonly commit: string;
    readonly ranAt: string;
    readonly wallMs: number;
    readonly settings: Readonly<Record<string, unknown>>;
    readonly items: readonly ItemRun[];
}

function split(): CorpusSplit {
    if (args.split !== "dev" && args.split !== "test") {
        throw new Error("--split must be dev or test");
    }

    return args.split;
}

function required(name: "diarizer" | "hypothesis" | "out" | "item"): string {
    const value = args[name];
    if (!value) {
        throw new Error(`--${name} is required`);
    }

    return value;
}

function bounds(): { maxVoices: number } | undefined {
    return numbers.maxVoices === undefined ? undefined : { maxVoices: numbers.maxVoices };
}

function commit(): string {
    const git = (argv: string[]) =>
        Bun.spawnSync(["git", ...argv], { stderr: "pipe" })
            .stdout.toString()
            .trim();
    const head = git(["rev-parse", "--short=10", "HEAD"]);
    return git(["status", "--porcelain", "--untracked-files=no"]) ? `${head}+dirty` : head;
}

function writeJson(file: string, value: unknown): void {
    writeFileSync(file, SafeJSON.stringify(value, null, 1), { mode: 0o600 });
}

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8")) as T;
}

function diarizerId(): (typeof diarizers.ids)[number] {
    const id = required("diarizer");
    const known: readonly string[] = diarizers.ids;
    if (!known.includes(id)) {
        throw new Error(`--diarizer must be one of: ${known.join(", ")}`);
    }

    return id as (typeof diarizers.ids)[number];
}

async function prepare(): Promise<void> {
    const corpus = corpusOf(args.corpus);
    const result = await corpus.prepare({ split: split(), limit: numbers.limit, minFreeBytes: MIN_FREE_BYTES });
    out.log.info(
        `${corpus.id} ${split()}: ${result.items} items, ${(result.addedBytes / 2 ** 20).toFixed(1)} MiB added`
    );
}

/** One item in its own process: decode the file, run the engine's diarizer, write the RTTM and the item record. */
async function diarizeOne(): Promise<void> {
    const corpus = corpusOf(args.corpus);
    const id = diarizerId();
    const item = (await corpus.items(split())).find((one) => one.id === required("item"));
    if (!item) {
        throw new Error(`No prepared item ${args.item} in ${corpus.id} ${split()}`);
    }

    const dir = hypothesisDir({ tool: args.label ?? id, corpus: corpus.id, split: split() });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const started = performance.now();
    const sha256 = await sha256FileAsync(item.audio);
    const { pcm, sampleCount } = await decodeTrack({
        piece: { sha256, sourceMeetingId: item.id, path: item.audio, offsetMs: 0 },
        seat: "mic",
        channel: 0,
    });
    const decoded = performance.now();
    const models = { embedding: EMBEDDING_MODEL.file, segmentation: SEGMENTATION_MODEL.file };
    const applied = bounds() ?? item.bounds;
    const result = await detectTurns(id, { pcm, models, lines: [], bounds: applied, timeoutMs: TIMEOUT_MS });
    const detected = performance.now();
    const turns: SpeakerTurn[] =
        "turns" in result
            ? result.turns.map((turn) => ({
                  start: (turn.fromSample - pcm.address.fromSample) / RATE,
                  end: (turn.toSample - pcm.address.fromSample) / RATE,
                  speaker: `${id}_${turn.group}`,
              }))
            : [];
    const failed = "turns" in result ? undefined : `${result.kind}: ${String(result.reason)}`;
    const record: ItemRun = {
        item: item.id,
        diarizer: id,
        wallMs: Math.round(detected - started),
        audioSec: sampleCount / RATE,
        decodeMs: Math.round(decoded - started),
        detectMs: Math.round(detected - decoded),
        commit: commit(),
        ...(applied ? { maxVoices: applied.maxVoices } : {}),
        ...(failed ? { failed } : {}),
    };
    writeFileSync(join(dir, `${item.id}.rttm`), formatRttm(item.id, turns), { mode: 0o600 });
    writeJson(join(dir, `${item.id}.json`), record);
    out.log.info(
        `${item.id}: ${failed ?? `${turns.length} turns, ${new Set(turns.map((t) => t.speaker)).size} speakers`} in ${record.wallMs} ms`
    );
}

/** Every item through `diarize-one`, `--jobs` at a time. The parent adds each child's CPU time and peak memory. */
async function diarize(): Promise<void> {
    const corpus = corpusOf(args.corpus);
    const id = diarizerId();
    const dir = hypothesisDir({ tool: args.label ?? id, corpus: corpus.id, split: split() });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const items = (await corpus.items(split())).slice(0, numbers.limit);
    const head = commit();
    const setupOf = (item: CorpusItem) => ({ commit: head, diarizer: id, ...(bounds() ?? item.bounds) });
    const queue = items.filter((item) => {
        const file = join(dir, `${item.id}.json`);
        return !(args.resume && existsSync(file) && sameSetup(readJson<ItemRun>(file), setupOf(item)));
    });
    const started = performance.now();
    const jobs = numbers.jobs;
    const worker = async () => {
        for (let item = queue.shift(); item; item = queue.shift()) {
            const proc = Bun.spawn(
                [
                    process.execPath,
                    import.meta.path,
                    "diarize-one",
                    "--corpus",
                    corpus.id,
                    "--split",
                    split(),
                    "--diarizer",
                    id,
                    "--item",
                    item.id,
                    "--bench",
                    benchRoot(),
                    ...(args.label ? ["--label", args.label] : []),
                    ...(args["max-voices"] ? ["--max-voices", args["max-voices"]] : []),
                ],
                { stdout: "inherit", stderr: "inherit", signal: AbortSignal.timeout(TIMEOUT_MS + 300_000) }
            );
            const code = await proc.exited;
            const file = join(dir, `${item.id}.json`);
            // The kernel counts the child and the processes it waited for (the sandboxed native worker).
            const usage = proc.resourceUsage();
            if (code !== 0 || !existsSync(file)) {
                const record: ItemRun = {
                    ...setupOf(item),
                    item: item.id,
                    wallMs: 0,
                    audioSec: wavSeconds(item.audio),
                    decodeMs: 0,
                    detectMs: 0,
                    failed: `child exited ${code}`,
                };
                writeFileSync(join(dir, `${item.id}.rttm`), "", { mode: 0o600 });
                writeJson(file, record);
                continue;
            }

            if (usage) {
                writeJson(file, {
                    ...readJson<ItemRun>(file),
                    cpuMs: Math.round(Number(usage.cpuTime.total) / 1000),
                    peakRssMiB: Math.round(usage.maxRSS / 2 ** 20),
                });
            }
        }
    };
    await Promise.all(Array.from({ length: jobs }, worker));
    const run: RunFile = {
        corpus: corpus.id,
        split: split(),
        diarizer: id,
        commit: head,
        ranAt: new Date().toISOString(),
        wallMs: Math.round(performance.now() - started),
        settings: {
            diarizer: id,
            ...bounds(),
            timeoutMs: TIMEOUT_MS,
            jobs,
            segmentation: SEGMENTATION_MODEL.file.split("/").at(-1),
            embedding: EMBEDDING_MODEL.file.split("/").at(-1),
            bun: Bun.version,
        },
        items: items.map((item) => readJson<ItemRun>(join(dir, `${item.id}.json`))),
    };
    writeJson(join(dir, "run.json"), run);
    out.log.info(`${id} on ${corpus.id} ${split()}: ${items.length} items in ${(run.wallMs / 1000).toFixed(1)} s`);
}

async function score(): Promise<void> {
    const corpus = derCorpusOf(args.corpus);
    const tool = required("hypothesis");
    const dir = hypothesisDir({ tool, corpus: corpus.id, split: split() });
    const options: DerOptions = { collar: numbers.collar, skipOverlap: args["skip-overlap"] };
    const runFile = join(dir, "run.json");
    const run = existsSync(runFile) ? readJson<Partial<RunFile>>(runFile) : {};
    const items = await corpus.items(split());
    {
        const rows: BenchRow[] = items.map((item) => {
            const rttm = join(dir, `${item.id}.rttm`);
            const recordFile = join(dir, `${item.id}.json`);
            const record = existsSync(recordFile) ? readJson<Partial<ItemRun>>(recordFile) : undefined;
            const failed = !existsSync(rttm) ? "no hypothesis" : record?.failed;
            const turns = failed ? [] : (parseRttm(readFileSync(rttm, "utf8")).get(item.id) ?? []);
            const der = scoreDer(item.reference, turns, { ...options, scored: item.scored });
            return {
                item: item.id,
                audioSec: record?.audioSec ?? wavSeconds(item.audio),
                wallMs: record?.wallMs ?? 0,
                ...der,
                ...(failed ? { failed } : {}),
            };
        });
        const sum = (key: "total" | "missed" | "falseAlarm" | "confusion") =>
            rows.reduce((total, row) => total + row[key], 0);
        const pooled = {
            total: sum("total"),
            missed: sum("missed"),
            falseAlarm: sum("falseAlarm"),
            confusion: sum("confusion"),
            der: (sum("missed") + sum("falseAlarm") + sum("confusion")) / (sum("total") || 1),
        };
        const report: BenchReport = {
            corpus: corpus.id,
            split: split(),
            diarizer: tool,
            options,
            settings: { ...run.settings, hypothesisRanAt: run.ranAt, hypothesisWallMs: run.wallMs, scorer: commit() },
            commit: run.commit ?? "unknown",
            ranAt: new Date().toISOString(),
            rows,
            pooled,
            speakerCount: {
                exact: rows.filter((row) => row.hypothesisSpeakers === row.referenceSpeakers).length,
                meanAbsError:
                    rows.reduce((total, row) => total + Math.abs(row.hypothesisSpeakers - row.referenceSpeakers), 0) /
                    (rows.length || 1),
                items: rows.length,
            },
        };
        writeJson(required("out"), report);
        const pct = (value: number) => `${((100 * value) / (pooled.total || 1)).toFixed(2)}`;
        out.log.info(
            `${tool} on ${corpus.id} ${split()} (collar ${options.collar}, overlap ${options.skipOverlap ? "skipped" : "scored"}): DER ${(100 * pooled.der).toFixed(2)} % = missed ${pct(pooled.missed)} + false alarm ${pct(pooled.falseAlarm)} + confusion ${pct(pooled.confusion)}; speaker count exact on ${report.speakerCount.exact} of ${rows.length}`
        );
    }
}

function lineTime(): LineTime {
    const time = LINE_TIMES.find((one) => one === args["line-time"]);
    if (!time) {
        throw new Error(`--line-time must be one of: ${LINE_TIMES.join(", ")}`);
    }

    return time;
}

async function lines(): Promise<void> {
    const time = lineTime();
    const tool = required("hypothesis");
    const dir = hypothesisDir({ tool, corpus: ownCorpus.id, split: "test" });
    const runFile = join(dir, "run.json");
    const run = existsSync(runFile) ? readJson<Partial<RunFile>>(runFile) : {};
    const rows: LineScore[] = [];
    const missing: string[] = [];
    for (const item of await ownCorpus.items("test")) {
        const rttm = join(dir, `${item.id}.rttm`);
        const record = join(dir, `${item.id}.json`);
        if (!existsSync(rttm) || (existsSync(record) && readJson<ItemRun>(record).failed)) {
            missing.push(item.id);
        }

        const turns = existsSync(rttm) ? (parseRttm(readFileSync(rttm, "utf8")).get(item.id) ?? []) : [];
        const lines = ownLinesByTruth(item.id);
        for (const truth of TRUTH_PARTS) {
            if (lines[truth].length) {
                rows.push(scoreLines({ meeting: item.id, truth, diarizer: tool, lines: lines[truth], turns, time }));
            }
        }
    }

    writeJson(required("out"), {
        diarizer: tool,
        commit: run.commit ?? "unknown",
        scorer: commit(),
        ranAt: new Date().toISOString(),
        lineTime: time,
        rule: "a line belongs to the hypothesis speaker covering more than half of its time; pairs of room truth lines of one part of the truth (ear decides)",
        failedOrMissing: missing,
        rows,
    });
    if (missing.length) {
        out.log.warn(`no hypothesis, so every line below reads uncovered: ${missing.join(", ")}`);
    }

    for (const row of rows) {
        out.log.info(
            `${row.meeting}, ${row.truth}: ${row.lines} lines, ${row.people} people, ${row.groups} groups, pair F1 ${row.pairF1.toFixed(3)} (P ${row.pairPrecision.toFixed(3)}, R ${row.pairRecall.toFixed(3)}), uncovered ${row.uncovered}, timed by ${row.onSegments === row.lines ? "recorder segments" : row.onSegments ? `recorder segments on ${row.onSegments} lines, line span on ${row.lines - row.onSegments}` : "line span"}`
        );
    }
}

if (command === "prepare") {
    await prepare();
} else if (command === "diarize") {
    await diarize();
} else if (command === "diarize-one") {
    await diarizeOne();
} else if (command === "score") {
    await score();
} else if (command === "lines") {
    await lines();
} else {
    throw new Error("Usage: run.ts <prepare|diarize|score|lines> ...");
}
