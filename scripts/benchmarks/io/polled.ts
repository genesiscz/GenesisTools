#!/usr/bin/env bun
/**
 * What the commands that apps and mods ask again and again cost on one large session, in the four states that matter:
 *
 *   first     nothing is cached
 *   again     nothing changed
 *   touched   only the modification time is new (Claude Code sets one on every open transcript each hour)
 *   appended  one line was added, as in every live session
 *
 * "again" and "touched" must cost the same, and "appended" nearly the same. Each of the four pollers that read gigabytes
 * on 2026-12-30 failed one of these.
 *
 * It clones a transcript with its sub-agents (APFS, no copy) into an empty home and runs each command there, without the
 * hub server and the app, so it reads and writes nothing of the user. CPU is the metric: a clone has its own file cache,
 * so disk reads show only in "first".
 *
 * With `--before` the two checkouts take turns, one run each. A table cell shows CPU ms as min/median/max and the median
 * MB written.
 *
 *   bun scripts/benchmarks/io/polled.ts [--transcript <file>] [--only monitor,pivot] [--runs 5] [--before <checkout>]
 *       [--baseline [name]] [--compare [name]] [--record-run <change>]
 */
import {
    appendFileSync,
    constants,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    rmSync,
    statSync,
    utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
    type BaselineMetrics,
    compareToBaseline,
    formatComparison,
    measureCommand,
    recordBaseline,
    recordRun,
} from "@app/benchmark/lib";
import { runTool } from "@genesiscz/utils/cli";
import { out } from "@genesiscz/utils/logger";
import { defaultNativeHome, nativeHomePath } from "@genesiscz/utils/providers/session-paths";
import { createBoxTable } from "@genesiscz/utils/table";
import { Command, InvalidArgumentError } from "commander";

const NAME = "io-polled";
const REPO = resolve(import.meta.dir, "../../..");
/** The largest session is not the typical one, and a 3 GB clone makes every "first" run take minutes. */
const LARGEST_BYTES = 1_000_000_000;
/** A time needs this many samples before it says anything (scripts/benchmarks/README.md). */
const MIN_RUNS = 5;
/** Commands that an older checkout may lack: measuring them there needs this flag in its help. */
const NEEDS_FLAG: Partial<Record<string, string>> = { workers: "--workers" };
/** File caches treat a change of the last two seconds as unsettled. */
const SETTLE_MS = 2_200;

interface Session {
    id: string;
    file: string;
}

const COMMANDS: Record<string, (session: Session) => string[]> = {
    monitor: () => ["ai-spend", "monitor", "--json"],
    pivot: () => ["ai-spend", "pivot", "--since", "7d", "--by", "model", "--json"],
    sessions: () => ["ai", "usage", "sessions", "--json", "--hours", "48", "--min", "1"],
    sessionCosts: () => ["ai", "usage", "sessions", "--json", "--hours", "48", "--min", "1", "--cost"],
    agents: ({ id }) => ["hub", "agents", "--session", id, "--json"],
    workers: ({ id }) => ["hub", "agents", "--session", id, "--workers", "--json"],
    inbox: ({ id, file }) => ["question", "inbox", "--session", id, "--json", "--all-items", "--transcript", file],
    transcriptRows: ({ file }) => ["question", "transcript-rows", "--transcript", file, "--json"],
    tail: ({ id }) => ["ai", "sessions", "tail", id, "--json"],
    insights: ({ id }) => ["hub", "insights", id, "--json"],
};

function largestTranscript(): string {
    const root = nativeHomePath("claude", "projects");
    let best = { path: "", size: 0 };
    for (const project of readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
        for (const name of readdirSync(join(root, project.name)).filter((entry) => entry.endsWith(".jsonl"))) {
            const path = join(root, project.name, name);
            const { size } = statSync(path);
            if (size > best.size && size < LARGEST_BYTES) {
                best = { path, size };
            }
        }
    }

    if (!best.path) {
        throw new Error(`No Claude transcript under ${root}; pass --transcript <file>`);
    }

    return best.path;
}

function cloneTree(from: string, to: string): void {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            cloneTree(join(from, entry.name), join(to, entry.name));
        } else if (entry.isFile()) {
            copyFileSync(join(from, entry.name), join(to, entry.name), constants.COPYFILE_FICLONE);
        }
    }
}

/** An empty home that holds only this session. */
function homeWith(transcript: string): { home: string; session: Session } {
    const home = mkdtempSync(join(tmpdir(), "gt-polled-"));

    try {
        const project = join(defaultNativeHome("claude", home), "projects", "-bench-app");
        mkdirSync(project, { recursive: true });
        const id = basename(transcript, ".jsonl");
        const file = join(project, `${id}.jsonl`);
        copyFileSync(transcript, file, constants.COPYFILE_FICLONE);
        const agents = join(dirname(transcript), id, "subagents");
        if (existsSync(agents)) {
            cloneTree(agents, join(project, id, "subagents"));
        }

        return { home, session: { id, file } };
    } catch (err) {
        // The caller learns about this home only from the return value, so nobody else can remove it.
        rmSync(home, { recursive: true, force: true });
        throw err;
    }
}

function environment(home: string): Record<string, string | undefined> {
    return {
        ...process.env,
        HOME: home,
        GENESIS_TOOLS_HOME: join(home, "gt"),
        CLAUDE_CONFIG_DIR: defaultNativeHome("claude", home),
        CODEX_HOME: defaultNativeHome("codex", home),
        GROK_HOME: defaultNativeHome("grok", home),
        GENESIS_HUB_SERVER: "0",
        GENESIS_TOOLS_NO_APP: "1",
    };
}

function spreadOf(values: number[]): { min: number; median: number; max: number } {
    const sorted = [...values].sort((a, b) => a - b);
    return {
        min: sorted[0] ?? 0,
        median: sorted[Math.floor(sorted.length / 2)] ?? 0,
        max: sorted[sorted.length - 1] ?? 0,
    };
}

function runsOf(value: string): number {
    const runs = Number(value);
    if (!Number.isInteger(runs) || runs < MIN_RUNS) {
        throw new InvalidArgumentError(`a whole number of ${MIN_RUNS} or more`);
    }

    return runs;
}

interface Measured {
    metrics: BaselineMetrics;
    rows: string[][];
    /** CPU ms of the runs behind each `.cpuMs` metric. */
    spread: Record<string, { min: number; median: number; max: number }>;
}

const STATES = ["again", "touched", "appended"] as const;
type State = (typeof STATES)[number];

/** One checkout's own home for one command, and what its runs cost. */
interface Arm {
    checkout: string;
    home: string;
    session: Session;
    run: () => ReturnType<typeof measureCommand>;
    first: Awaited<ReturnType<typeof measureCommand>>;
    costs: Record<State, Array<{ cpuMs: number; writtenMb: number }>>;
    hours: number;
}

const CHANGES: Record<State, (arm: Arm) => void> = {
    again: () => {},
    touched: (arm) => {
        arm.hours += 1;
        const at = new Date(Date.now() + arm.hours * 3_600_000);
        utimesSync(arm.session.file, at, at);
    },
    appended: (arm) => {
        appendFileSync(arm.session.file, '{"type":"progress","timestamp":"2026-12-30T12:00:00.000Z"}\n');
    },
};

async function lacksFlag(checkout: string, name: string, home: string, session: Session): Promise<boolean> {
    const flag = NEEDS_FLAG[name];
    if (!flag) {
        return false;
    }

    const argv = [process.execPath, join(checkout, "tools"), ...COMMANDS[name](session).slice(0, 2), "--help"];
    const help = await measureCommand(argv, { cwd: checkout, env: environment(home) });

    return !help.stdout.includes(flag);
}

/** The arms of one command take turns, so a change of the load during the run falls on both alike. */
async function measureName(options: {
    name: string;
    checkouts: string[];
    transcript: string;
    runs: number;
    results: Map<string, Measured>;
}): Promise<void> {
    const { name, results } = options;
    const homes: string[] = [];

    try {
        const arms: Arm[] = [];
        for (const checkout of options.checkouts) {
            const { home, session } = homeWith(options.transcript);
            homes.push(home);

            if (await lacksFlag(checkout, name, home, session)) {
                results.get(checkout)?.rows.push([name, "unsupported here", "", "", "", ""]);
                continue;
            }

            const env = environment(home);
            const argv = [process.execPath, join(checkout, "tools"), ...COMMANDS[name](session)];
            const run = async () => {
                const cost = await measureCommand(argv, { cwd: checkout, env });
                if (cost.exitCode !== 0) {
                    throw new Error(`${name} ended with ${cost.exitCode} in ${checkout}`);
                }

                return cost;
            };
            const first = await run();
            // A second warm-up: a turn index of a large session is built over several calls.
            await run();
            await run();
            arms.push({
                checkout,
                home,
                session,
                run,
                first,
                costs: { again: [], touched: [], appended: [] },
                hours: 0,
            });
        }

        for (const state of STATES) {
            for (let i = 0; i < options.runs; i++) {
                for (const arm of i % 2 === 0 ? arms : [...arms].reverse()) {
                    CHANGES[state](arm);
                    await Bun.sleep(SETTLE_MS);
                    arm.costs[state].push(await arm.run());
                }
            }
        }

        for (const arm of arms) {
            const result = results.get(arm.checkout);
            if (!result) {
                continue;
            }

            const cells = STATES.map((state) => {
                const cpu = spreadOf(arm.costs[state].map((cost) => cost.cpuMs));
                const written = spreadOf(arm.costs[state].map((cost) => cost.writtenMb)).median;
                result.metrics[`${name}.${state}.cpuMs`] = Math.round(cpu.median);
                result.metrics[`${name}.${state}.writtenMb`] = Math.round(written * 10) / 10;
                result.spread[`${name}.${state}.cpuMs`] = {
                    min: Math.round(cpu.min),
                    median: Math.round(cpu.median),
                    max: Math.round(cpu.max),
                };

                return `${cpu.min.toFixed(0)}/${cpu.median.toFixed(0)}/${cpu.max.toFixed(0)} / ${written.toFixed(1)}`;
            });
            result.rows.push([
                name,
                `${arm.first.cpuMs.toFixed(0)} (${arm.first.readMb.toFixed(0)} MB)`,
                ...cells,
                arm.first.peakMb.toFixed(0),
            ]);
        }
    } finally {
        // Nothing is started from inside a home: every program runs from its checkout.
        for (const home of homes) {
            rmSync(home, { recursive: true, force: true });
        }
    }
}

interface Flags {
    transcript?: string;
    only?: string;
    runs: number;
    before?: string;
    baseline?: string | true;
    compare?: string | true;
    recordRun?: string;
}

const program = new Command()
    .name("polled")
    .option("--transcript <file>", "the session to clone (default: the largest Claude transcript under 1 GB)")
    .option("--only <names>", `some of: ${Object.keys(COMMANDS).join(", ")}`)
    .option("--runs <n>", `measured runs per state and checkout, ${MIN_RUNS} or more`, runsOf, MIN_RUNS)
    .option("--before <checkout>", "measure this checkout too, before the current one")
    .option("--baseline [name]", "record the result as a baseline")
    .option("--compare [name]", "compare the result with a baseline")
    .option("--record-run <change>", "append this run to the baseline's history, naming the change it measures")
    .action(async (flags: Flags) => {
        const names = flags.only?.split(",").map((name) => name.trim()) ?? Object.keys(COMMANDS);
        const unknown = names.filter((name) => !(name in COMMANDS));
        if (unknown.length > 0) {
            throw new Error(`Unknown: ${unknown.join(", ")}. Possible: ${Object.keys(COMMANDS).join(", ")}`);
        }

        const transcript = flags.transcript ?? largestTranscript();
        const size = `${(statSync(transcript).size / 1e6).toFixed(0)} MB`;
        const arms = [...(flags.before ? [resolve(flags.before)] : []), REPO];
        const results = new Map<string, Measured>(
            arms.map((checkout) => [checkout, { metrics: {}, rows: [], spread: {} }])
        );
        for (const name of names) {
            await measureName({ name, checkouts: arms, transcript, runs: flags.runs, results });
        }

        for (const [checkout, result] of results) {
            const table = createBoxTable([
                "COMMAND",
                "FIRST CPU MS",
                "AGAIN CPU MS / MB WRITTEN",
                "TOUCHED",
                "APPENDED",
                "PEAK MB",
            ]);
            for (const row of result.rows) {
                table.push(row);
            }

            out.println(`${checkout}: a transcript of ${size}, ${flags.runs} runs (Bun ${Bun.version})`);
            out.println(table.toString());
        }

        // The current checkout is the last arm.
        const { metrics, spread } = results.get(REPO) ?? { metrics: {}, spread: {} };
        out.result({ metrics, spread });
        const nameOf = (value: string | true | undefined) => (typeof value === "string" ? value : NAME);
        const notes = `transcript=${size} runs=${flags.runs} | Bun ${Bun.version}`;
        // Compare first: a baseline recorded under the same name would be the one compared with.
        if (flags.compare) {
            const comparison = await compareToBaseline({
                name: nameOf(flags.compare),
                metrics,
                tolerancePct: 50,
                lowerIsBetter: Object.keys(metrics),
            });
            out.log.info(formatComparison(comparison));
            if (!comparison.ok) {
                process.exitCode = 1;
            }
        }

        if (flags.baseline) {
            await recordBaseline({ name: nameOf(flags.baseline), metrics, notes });
        }

        if (flags.recordRun) {
            await recordRun({ name: nameOf(flags.compare ?? flags.baseline), metrics, change: flags.recordRun, notes });
        }
    });

await runTool(program, { tool: "benchmark" });
